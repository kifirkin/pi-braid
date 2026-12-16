/**
 * The supervisor's maintenance and scheduling half: the ask deadline drain
 * and its store-deferral record, fencing a dead turn's process group, the
 * tick and its maintenance pass, the idle exit, the ready-node predicate and
 * the undeliverable-message sweep.
 *
 * `SupervisorMaintenance` extends SupervisorCore; supervisor-drive.mjs and
 * supervisor.mjs complete the class.
 */

import { randomBytes } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { groupIsAlive } from "./procs.mjs";
import { DEFERRED_FILE, deferralFromDisk, isBusyError, sleepSync, undeliverableReason } from "./supervisor-store.mjs";
import { SupervisorCore } from "./supervisor-core.mjs";

export class SupervisorMaintenance extends SupervisorCore {
  // ── the ask deadline ─────────────────────────────────────────────────────

  /**
   * The one drain of expired asks. Resolving an ask to its default is only half
   * the job: nothing tells the node to move unless the default is also queued
   * as an ordinary message. Both callers - the tick, and the restart that finds
   * a deadline passed while no supervisor was running - come through here, so
   * the two paths cannot drift into one of them doing half the work.
   *
   * Only what `expireAsks()` claimed is queued. It returns the rows this call
   * actually transitioned, not the rows it read, so a second drainer of the same
   * ask claims nothing and queues nothing: the queue decision rests on the
   * conditional update, not on a shared read.
   *
   * Contention is waited out, not thrown. A drain that meets the store's write
   * lock waits out the journal's busy timeout, retries with a backoff, and
   * reports a drain it could not finish as a fact (`store_deferred`) instead of
   * as an exception from a tick. The earlier shape was measured: two drainers on
   * one store, a full-suite run, one of them `database is locked` and gone, and
   * the asks it was there to drain stayed held. A supervisor whose drain throws
   * does not drain that ask, and its caller is a tick handler, so the failure
   * was a log line and a skipped maintenance pass.
   */
  drainExpiredAsks() {
    const started = Date.now();
    const attempts = Math.max(1, Math.floor(this.options.drainAttempts));
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const { expired, notes } = this.journal.transaction(() => this._claimExpiredAsks(), {
          busyTimeoutMs: this.options.drainBusyTimeoutMs,
        });
        // After the commit, so a retried attempt cannot log the same claim
        // twice, and so the log line describes a decision that survived.
        for (const note of notes) this.log(note);
        this._recordDrainContention({ attempt, waitedMs: Date.now() - started });
        return expired;
      } catch (error) {
        // A locked store is the one error this drain answers itself. Anything
        // else is a defect in the body, and swallowing it would hide a real
        // failure behind a maintenance pass nobody reads.
        if (!isBusyError(error)) throw error;
        const why = error.errstr ?? error.message;
        if (attempt >= attempts) {
          this._recordStoreDeferral({ what: "drain", attempts: attempt, waitedMs: Date.now() - started, error: why });
          return [];
        }
        const backoffMs = this.options.drainBackoffMs * attempt;
        this.log(
          `fleet: drain met ${why} on attempt ${attempt}/${attempts}; waiting ${backoffMs} ms and retrying`,
        );
        sleepSync(backoffMs);
      }
    }
    return [];
  }

  /**
   * The drain's body: claim the overdue asks and queue one message per claimed
   * row. It runs inside the transaction, so it must stay synchronous and free
   * of side effects that a rollback cannot undo - the log lines are returned to
   * the caller rather than printed here.
   */
  _claimExpiredAsks() {
    // Claim and queue as one transaction. A supervisor killed between the two
    // leaves an ask answered with no message queued for it, and a node parked
    // on that ask then has no open ask, no pending message and no ready kind,
    // so nothing ever drives it again: the parked-forever shape this drain
    // exists to prevent, reached through the drain itself. BEGIN IMMEDIATE also
    // serializes two drainers, so the read that decides a claim cannot land
    // inside the other process's claims.
    const expired = this.journal.expireAsks();
    const notes = [];
    for (const ask of expired) {
      // The ask is claimed and answered by now; what is left is whether the
      // node should be woken. A done node must not be resurrected: the fence
      // loop guards this, and the drain queued for it anyway, so an overdue
      // ask on a finished node flipped it back to `settled` and the default
      // then drove it a second time.
      const node = this.journal.getNode(ask.node_id);
      if (!node || node.state === "done") {
        notes.push(
          `fleet: ask ${ask.token} expired for node ${ask.node_id}, which is ${node ? "done" : "missing"}; default not queued`,
        );
        continue;
      }
      this.journal.addMessage({
        msgId: `m-${randomBytes(6).toString("hex")}`,
        nodeId: ask.node_id,
        kind: "answer",
        body: ask.default_answer,
        token: ask.token,
      });
      this.journal.setNodeState(ask.node_id, "settled");
      notes.push(`fleet: ask ${ask.token} hit its deadline; default answer queued`);
    }
    return { expired, notes };
  }

  /**
   * Record that a drain waited for the lock, and flush a deferral a previous
   * drain could not write.
   *
   * Neither write is allowed to throw: this runs after a successful drain, and
   * losing the note because another writer holds the lock again is not a reason
   * to report the drain itself as failed. The deferral stays pending until a
   * write lands, which is the earliest point the store can hold the fact at all.
   */
  _recordDrainContention({ attempt, waitedMs }) {
    this._flushStoreDeferral(Date.now());
    if (attempt <= 1 && waitedMs < this.options.drainWaitReportMs) return;
    try {
      this.journal.transaction(
        () =>
          this.journal.setMeta("drain_contention", JSON.stringify({ at: Date.now(), attempts: attempt, waitedMs })),
        { busyTimeoutMs: Math.max(100, this.options.drainBackoffMs) },
      );
    } catch (error) {
      // Best effort: the drain's decision is already committed and correct.
      this.log(`fleet: the drain could not record its wait (${error.message}); the next drain retries the note`);
    }
  }

  /** The path a fact goes to when the store will not take it. */
  deferredPath() {
    return join(this.root, DEFERRED_FILE);
  }

  /**
   * The deferral as it stands: this process's, or one an earlier process left
   * beside the store. Reading the file is what makes the fact survive a death,
   * and it is also what lets the next supervisor finish the job.
   */
  _pendingDeferral() {
    if (this.pendingStoreDeferral) return this.pendingStoreDeferral;
    const onDisk = deferralFromDisk(this.root);
    if (onDisk) this.pendingStoreDeferral = onDisk;
    return this.pendingStoreDeferral;
  }

  /**
   * Put the fact where it can be read with no lock: a file beside the journal.
   *
   * There is no second try if this fails - the store is unwritable and so is the
   * root - so the log line is the last surface left, and it says so.
   */
  _writeDeferralFile(fact) {
    const path = this.deferredPath();
    try {
      writeFileSync(`${path}.tmp`, `${JSON.stringify(fact, null, 2)}\n`);
      renameSync(`${path}.tmp`, path);
    } catch (error) {
      this.log(`fleet: the deferral could not be written to ${path} (${error.code ?? error.message})`);
    }
  }

  /**
   * Copy a pending deferral into the journal, if one is pending. `recoveredAt`
   * says whether a later pass got the work done anyway, which is what tells a
   * reader whether the store was merely busy or the work is still waiting.
   *
   * The file is removed only after the journal has the fact, so a crash between
   * the two leaves it readable rather than losing it; the next pass writes it
   * again.
   */
  _flushStoreDeferral(recoveredAt) {
    const pending = this._pendingDeferral();
    if (!pending) return false;
    const fact = recoveredAt == null ? pending : { ...pending, recoveredAt };
    try {
      this.journal.transaction(() => this.journal.setMeta("store_deferred", JSON.stringify(fact)), {
        busyTimeoutMs: Math.max(100, this.options.drainBackoffMs),
      });
    } catch (error) {
      this.log(`fleet: the deferral could not be journalled yet (${error.message}); the next pass retries it`);
      return false;
    }
    this.pendingStoreDeferral = null;
    rmSync(this.deferredPath(), { force: true });
    if (recoveredAt != null) this.log("fleet: the earlier deferral was journalled; a later pass completed the work");
    return true;
  }

  /**
   * A maintenance pass that gave up on a locked store. The store cannot hold
   * this fact - that is the fact - so it goes to the file first, then into the
   * journal at the first moment the store accepts a write. It is not an
   * exception: the tick keeps ticking, and the pass is retried.
   */
  _recordStoreDeferral({ what, attempts, waitedMs, error }) {
    const fact = { at: Date.now(), what, attempts, waitedMs, error };
    this.pendingStoreDeferral = fact;
    this._writeDeferralFile(fact);
    this.log(
      `fleet: ${what} could not write after ${attempts} attempt(s) in ${waitedMs} ms (${error}); recorded in ${DEFERRED_FILE} until the store takes it`,
    );
    this._flushStoreDeferral(null);
  }

  /**
   * Kill the process group a dead turn left behind, and wait until the group is
   * gone before reading its effects. A signal that was sent is not a fence that
   * held, so the record carries what was observed after the wait.
   */
  async fenceGroup(turn) {
    const pgid = turn.child_pgid;
    const record = {
      turnId: turn.turn_id,
      nodeId: turn.node_id,
      pgid,
      killed: false,
      reason: "",
      at: Date.now(),
      waitedMs: 0,
    };
    if (!pgid) {
      record.reason = "no child recorded";
    } else if (!groupIsAlive(pgid)) {
      record.reason = "group already gone";
    } else {
      try {
        process.kill(-pgid, "SIGKILL");
        record.killed = true;
        record.reason = "SIGKILL to process group";
      } catch (error) {
        record.reason = `kill failed: ${error.code ?? error.message}`;
      }
      const started = Date.now();
      while (groupIsAlive(pgid) && Date.now() - started < 500) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 10));
      }
      record.waitedMs = Date.now() - started;
    }
    record.aliveAfter = groupIsAlive(pgid);
    this.fences.push(record);
    return record;
  }

  // ── scheduling ───────────────────────────────────────────────────────────

  _schedule() {
    if (this.stopping) return;
    this.timer = setTimeout(() => {
      this.tick()
        .catch((error) => this.log(`fleet: tick failed: ${error.message}`))
        .finally(() => this._schedule());
    }, this.options.tickMs);
  }

  /**
   * The tick's maintenance pass: the expired asks, then the queued messages no
   * turn will ever carry.
   *
   * One named pass because it is the part of a tick another process's write lock
   * can stall, and because both halves are retried by the next tick rather than
   * failed for good - which is only true if the failure is recorded. Returns what
   * the drain claimed, so a caller can say what the pass did.
   */
  maintenance() {
    const expired = this.drainExpiredAsks();
    this._maintenanceWrite("undeliverable sweep", () => this.retireUndeliverableMessages());
    return expired;
  }

  /**
   * One maintenance write, with a busy store recorded instead of thrown.
   *
   * The drain answers its own contention; the pass after it meets the same lock
   * and has no policy of its own, and it used to throw into the tick's catch: one
   * log line, no fact, and the rest of the tick skipped. A store that will not
   * take the write is a fact an operator can read, and the next tick retries the
   * pass. Anything that is not contention is a defect and stays an exception.
   */
  _maintenanceWrite(what, body) {
    const started = Date.now();
    try {
      this.journal.withBusyTimeout(Math.max(100, this.options.drainBusyTimeoutMs), body);
    } catch (error) {
      if (!isBusyError(error)) throw error;
      this._recordStoreDeferral({
        what,
        attempts: 1,
        waitedMs: Date.now() - started,
        error: error.errstr ?? error.message,
      });
    }
  }

  async tick() {
    this.journal.heartbeatSupervisor(process.pid);
    for (const [nodeId, ctx] of this.active) {
      const renewed = this.journal.acquireLease({
        nodeId,
        ownerPid: process.pid,
        epoch: this.epoch,
      });
      if (!renewed) this.log(`fleet: lease for ${nodeId} could not be renewed (ctx ${ctx.turnId})`);
    }
    this.maintenance();
    if (this.active.size < this.options.cap) {
      for (const node of this.journal.listNodes()) {
        if (this.stopping || this.active.size >= this.options.cap) break;
        if (this.active.has(node.node_id)) continue;
        const kind = this.readyKind(node);
        if (!kind) continue;
        this.driveNode(node, kind).catch((error) => {
          this.log(`fleet: drive ${node.node_id} threw: ${error.message}`);
        });
      }
    }
    await this.idleCheck();
  }

  // ── stopping when there is nothing to do ────────────────────────────────

  /**
   * Whether the fleet has anything left to do. Three things are work at any
   * capacity: a turn this process is running, an open ask (a cap-0 supervisor
   * still drains an expired one, because the drain runs before the cap gate),
   * and a lease this epoch has not let go of.
   *
   * A runnable node is work only when this process could drive it. At cap 0 the
   * drive loop never runs, so a node the scheduler would name is a node this
   * supervisor is structurally unable to start; counting it as work is how a
   * cap-0 supervisor outlives its usefulness holding a journal full of nodes it
   * will never drive.
   */
  hasWork() {
    if (this.active.size > 0) return true;
    if (this.journal.openAsks().length > 0) return true;
    if (this.journal.liveLeases().some((lease) => lease.epoch === this.epoch)) return true;
    if (this.options.cap <= 0) return false;
    return this.journal.listNodes().some((node) => this.readyKind(node) !== null);
  }

  /**
   * The idle exit: nothing to do for a sustained window means stop and let the
   * process end. A single empty sample is not that window - a node is
   * registered before the supervisor that drives it is started, so a fresh
   * supervisor's first tick legitimately finds nothing ready - so the window is
   * re-sampled on every tick and any work resets it. `idleExitMs: 0` disables
   * the exit for a supervisor meant to wait.
   */
  async idleCheck() {
    const windowMs = this.options.idleExitMs;
    if (!windowMs || this.stopping) return;
    if (this.hasWork()) {
      this.idleSince = null;
      return;
    }
    if (this.idleSince == null) {
      this.idleSince = Date.now();
      return;
    }
    const idleMs = Date.now() - this.idleSince;
    if (idleMs < windowMs) return;
    // One last look in the same synchronous stretch as the stop, so a node that
    // arrived while the window elapsed is not exited from.
    if (this.hasWork()) {
      this.idleSince = null;
      return;
    }
    this.log(`fleet: no work left for ${idleMs} ms; stopping`);
    try {
      await this.stop();
    } catch (error) {
      this.log(`fleet: stop during the idle exit failed: ${error.message}`);
      this.doneResolve(false);
    }
  }

  /**
   * Why a node is ready to be driven right now, or null. The five states are
   * the design's; `waiting_on_child` is repaired here rather than trusted,
   * because a killed supervisor leaves it behind.
   *
   * Order matters: an interrupted turn outranks a queued message, because the
   * recovery prompt carries the queued messages with it; a node that has never
   * been driven takes its charter before anything else.
   */
  readyKind(node) {
    if (this.journal.openAsks(node.node_id).length > 0) return null;
    if (undeliverableReason(node, this.options.maxAttempts)) return null;
    const turns = this.journal.turnsFor(node.node_id);
    const last = turns.at(-1) ?? null;
    if (last && last.state === "in_progress") return null;
    if (turns.length === 0) return "charter";
    if (last && last.state === "interrupted") return this.options.naive ? "naive" : "recovery";
    if (this.journal.pendingMessages(node.node_id).length > 0) return "message";
    return null;
  }

  /**
   * Queued messages on a node that will never run again take a terminal state
   * of their own.
   *
   * `recorded` is a promise that some turn will carry the message. When the node
   * it was routed to is done, or failed at its attempt bound, no turn will ever
   * do that, and leaving the row in `recorded` is the same silent lie as
   * retiring a message that never reached a prompt. The sweep runs on every
   * tick, so a message is stamped as soon as a supervisor can see that it cannot
   * be delivered - including one that was queued while the node was still
   * running and whose later turn ended the node instead of carrying it.
   */
  retireUndeliverableMessages() {
    for (const node of this.journal.listNodes()) {
      if (this.active.has(node.node_id)) continue;
      const why = undeliverableReason(node, this.options.maxAttempts);
      if (!why) continue;
      const retired = this.journal.markMessagesUndeliverable(node.node_id);
      if (retired.length > 0) {
        this.log(
          `fleet: ${why}; ${retired.length} queued message(s) for node ${node.node_id} can never be delivered: ${retired
            .map((message) => message.msg_id)
            .join(", ")}`,
        );
      }
    }
  }
}
