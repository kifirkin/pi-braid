/**
 * The fleet supervisor's core: construction and option defaults, start, the
 * reconciliation of what a dead predecessor left, and the owner-liveness
 * predicate the repair loops share.
 *
 * `SupervisorCore` is the base of the class assembled across
 * supervisor-maintenance.mjs, supervisor-drive.mjs and supervisor.mjs.
 */

import { execFileSync } from "node:child_process";

import { BUSY_TIMEOUT_MS, openJournal } from "./journal.mjs";
import { pidIsAlive } from "./procs.mjs";

export class SupervisorCore {
  constructor(options) {
    const defaults = {
      cap: 3,
      tickMs: 250,
      askTtlMs: 600_000,
      turnTimeoutMs: 300_000,
      maxAttempts: 3,
      idleExitMs: 5_000,
      // The maintenance budget: how long a pass may spend meeting another
      // process's write lock before it is recorded as deferred and left to a
      // later tick. Two windows at ten seconds plus one backoff is the most a
      // tick's maintenance can spend waiting. Nothing here bounds a lease: a
      // lease is exclusive for as long as its owner answers (journal.mjs).
      drainAttempts: 2,
      drainBusyTimeoutMs: BUSY_TIMEOUT_MS,
      drainBackoffMs: 250,
      // How long a single drain may block before the fact is journalled, even
      // though it completed: one attempt that waited 7s for the lock is a fact
      // an operator wants, not a silent success.
      drainWaitReportMs: 1_000,
      driver: "rpc",
      model: "opencode-go/deepseek-v4.1-flash",
      piBin: "pi",
      naive: false,
      control: true,
      // What a prompt appends for the messages it carries. The only caller that
      // turns it off is the queue arm, which needs a prompt whose body appears
      // somewhere else in the text; no flag maps to it, and it can only make a
      // turn carry less.
      queueSection: true,
      extensions: [],
      extraArgs: [],
    };
    // An explicit `undefined` option means "not given", never "override with
    // nothing": the command line produces undefined for every flag it omits.
    this.options = { ...defaults };
    for (const [key, value] of Object.entries(options ?? {})) {
      if (value !== undefined) this.options[key] = value;
    }
    this.journal = openJournal(this.options.root, {
      projectRoot: this.options.projectRoot ?? this.options.root,
      driver: this.options.driver,
      childArgs: this.options.extraArgs ?? [],
      piVersion: this.options.piVersion ?? "unset",
    });
    this.root = this.journal.root;
    this.epoch = null;
    this.active = new Map();
    this.timer = null;
    this.server = null;
    // The file this process bound, as the filesystem names it. A name is not an
    // identity: another process can rebind the same path, so the stop below
    // compares this against the path rather than trusting the name.
    this.boundSocket = null;
    this.stopping = false;
    this.fences = [];
    this.idleSince = null;
    // A maintenance pass that could not write: the store was locked when the
    // fact was made. It is written beside the store at once and journalled at
    // the first pass that gets through, so it outlives this process - the
    // measured case is a tick that threw `database is locked` and left an
    // overdue ask open with nothing saying why.
    this.pendingStoreDeferral = null;
    // Resolved when this process has stopped itself because the fleet had
    // nothing left to do; the entry point exits on it rather than on a guess.
    this.done = new Promise((resolveDone) => {
      this.doneResolve = resolveDone;
    });
    this.log = this.options.log ?? ((line) => console.log(line));
  }

  async start() {
    // The journal records the driver and the version it ran under, so the
    // choice between an RPC child and an in-process SDK stays reversible.
    if (!this.options.piVersion && this.options.driver !== "scripted") {
      try {
        this.options.piVersion = execFileSync(this.options.piBin, ["--version"], { encoding: "utf8" }).trim();
      } catch (error) {
        this.options.piVersion = `unavailable: ${error.code ?? error.message}`;
      }
      this.journal.setMeta("pi_version", this.options.piVersion);
    }
    this.epoch = this.journal.registerSupervisor({
      pid: process.pid,
      driver: this.options.driver,
      childArgs: this.options.extraArgs ?? [],
      piVersion: this.options.piVersion,
    });
    this.log(`fleet: supervisor pid ${process.pid} epoch ${this.epoch} store ${this.journal.path}`);
    await this.reconcile();
    if (this.options.control) await this._listen();
    this._schedule();
    return this;
  }

  // ── reconciliation ───────────────────────────────────────────────────────

  /**
   * Repair what a dead predecessor left: dead epoch rows, expired leases, and
   * every turn still marked in-progress. The turn's process group is fenced
   * before its effects are read, so the next drive cannot race a writer that
   * is still alive.
   *
   * A lease and a turn left behind by the same owner are the same owner's, so
   * both loops ask `ownerLiveness` whether that owner is still there. Fencing a
   * live owner's turn kills a child that is still working and records a
   * recovery that never happened.
   */
  async reconcile() {
    const supervisors = this.journal.supervisors();
    for (const supervisor of supervisors) {
      if (supervisor.pid === process.pid) continue;
      if (supervisor.state === "live" && !pidIsAlive(supervisor.pid)) {
        this.journal.setSupervisorState(supervisor.pid, "dead");
      }
    }
    const owners = this.ownerLiveness();
    for (const lease of this.journal.liveLeases()) {
      if (lease.epoch === this.epoch) continue;
      if (owners.get(lease.epoch)) continue;
      this.journal.expireLease(lease.lease_id);
    }
    let skippedTurns = 0;
    const openTurns = this.journal.allOpenTurns();
    for (const turn of openTurns) {
      if (turn.supervisor_epoch === this.epoch) continue;
      if (owners.get(turn.supervisor_epoch)) {
        skippedTurns += 1;
        continue;
      }
      const fence = await this.fenceGroup(turn);
      const unknown = this.journal.markUnknownEffects(turn.turn_id);
      this.journal.endTurn(turn.turn_id, { state: "interrupted" });
      // Messages the interrupted turn had already recorded as carried go back to
      // the queue: the prompt went out and the turn did not finish, so the
      // recovery turn below is the first place they can be acted on.
      const abandoned = this.journal
        .messages(turn.node_id)
        .filter((message) => message.state === "delivered" && message.delivered_turn_id === turn.turn_id)
        .map((message) => message.msg_id);
      const requeued = this.journal.releaseMessages(abandoned);
      this.journal.bumpAttempt(turn.node_id);
      const node = this.journal.getNode(turn.node_id);
      if (node && node.state !== "done") {
        // The bound closes the crash loop: without it a node that kills its
        // supervisor every time is interrupted, settled, resumed, and
        // interrupted again, for ever.
        if (node.attempts >= this.options.maxAttempts) {
          this.journal.setNodeState(turn.node_id, "failed", {
            done_reason: `attempt bound: ${node.attempts} failed or interrupted attempts reached maxAttempts ${this.options.maxAttempts}`,
          });
          this.log(
            `fleet: node ${turn.node_id} reached the attempt bound (${node.attempts}/${this.options.maxAttempts}); not resuming it`,
          );
        } else {
          this.journal.setNodeState(turn.node_id, "settled");
        }
      }
      this.journal.setMeta("fences", JSON.stringify(this.fences));
      this.log(
        `fleet: reconciled turn ${turn.turn_id} (node ${turn.node_id}) fence=${fence.killed ? "killed" : fence.reason} unknown_effects=${unknown.length} requeued_messages=${requeued}`,
      );
    }
    this.journal.setMeta("reconcile_skipped_turns", String(skippedTurns));
    this.drainExpiredAsks();
  }

  /**
   * Which supervisor epochs are still alive, by the one predicate both repair
   * loops need: a row that says `live` whose pid answers. The repair pass above
   * has already demoted a live row whose pid is gone, so a `live` row here is a
   * process the box still holds.
   */
  ownerLiveness() {
    const owners = new Map();
    for (const row of this.journal.supervisors()) {
      owners.set(row.epoch, row.state === "live" && pidIsAlive(row.pid));
    }
    return owners;
  }
}
