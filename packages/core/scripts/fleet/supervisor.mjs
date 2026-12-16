/**
 * The fleet supervisor: one process, no model, holding a cap of node sessions.
 *
 * Its whole job is to keep one statement true across a crash: no completed
 * effect is repeated and no node is silently lost. Everything else here is
 * scheduling taste.
 *
 * How that statement stays true:
 *
 *   - A turn's prompt is journalled before the child is spawned
 *     (`turns.prompt_text`), and the child's process group is journalled with
 *     it. A restart therefore knows what was sent and what to fence.
 *   - Effects are journalled from the driver's own tool events: the attempt
 *     before the tool runs, the result after it. An attempt without a result
 *     is the crash residue, and reconciliation turns it into `unknown` rather
 *     than into a repeat.
 *   - A node resumes by reopening its recorded session id. Its recovery turn
 *     carries the journal's account of the interrupted turn: which effects
 *     completed, which are unknown. The supervisor never re-sends a prompt it
 *     already recorded as sent - that single rule is the difference between
 *     resuming and restarting.
 *   - The supervisor's epoch is journalled. A restart fences the process
 *     groups of every turn its predecessor left open, so a stale drive cannot
 *     keep writing while the new one resumes the same session.
 *
 * The naive replay path (`naive: true`) exists to be wrong on purpose: it is
 * the arm the crash drill measures duplication with.
 *
 * The class is assembled across parts: `supervisor-core.mjs` holds
 * construction, start and reconciliation; `supervisor-maintenance.mjs` the
 * ask drain, store deferral, fencing, scheduling and idle exit;
 * `supervisor-drive.mjs` driving one node; and this file the control channel,
 * stop and status. The prompt builders live in `supervisor-prompts.mjs`, the
 * control socket transport in `supervisor-control.mjs`, and the store and
 * deferral facts in `supervisor-store.mjs`.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { pathToFileURL } from "node:url";

import { SCHEMA_VERSION } from "./journal.mjs";
import { pidIsAlive, residentMb } from "./procs.mjs";
import { CONTROL_PROBE_MS, controlSocketPath, fileIdentity, requestOnControlSocket } from "./supervisor-control.mjs";
import { SupervisorDrive } from "./supervisor-drive.mjs";
import { deferralFromDisk, jsonMeta, undeliverableReason } from "./supervisor-store.mjs";

export { ASK_SENTINEL, DONE_SENTINEL } from "./driver-scripted.mjs";
export { CHILD_FLAGS } from "./supervisor-drive.mjs";
export {
  DEFAULT_ANSWER,
  DEFERRED_FILE,
  NODE_STATES,
  deferralFromDisk,
  isBusyError,
  undeliverableReason,
} from "./supervisor-store.mjs";
export { controlSocketPath, requestOnControlSocket } from "./supervisor-control.mjs";
export {
  assistantText,
  carriedBy,
  charterPrompt,
  childStderrReport,
  isDone,
  messagePrompt,
  parseAsk,
  queueSection,
  recoveryPrompt,
} from "./supervisor-prompts.mjs";

export class Supervisor extends SupervisorDrive {
  // ── control channel ──────────────────────────────────────────────────────

  socketPath() {
    return controlSocketPath(this.root);
  }

  /**
   * The live responder on `path`, or null when nothing answered: no file, no
   * listener behind the file, or a reply this process wrote itself.
   */
  async _responderOn(path) {
    if (!existsSync(path)) return null;
    const reply = await requestOnControlSocket(path, { op: "ping" }, { timeoutMs: CONTROL_PROBE_MS });
    const data = reply?.ok ? reply.data : null;
    if (!data || data.pid == null || data.pid === process.pid) return null;
    return data;
  }

  async _listen() {
    const path = this.socketPath();
    const incumbent = await this._responderOn(path);
    if (incumbent) {
      // A live responder with another pid is the owner of this root's channel.
      // Binding over it would leave a supervisor that runs and works while
      // nothing can reach it, and nothing would say so for the rest of its
      // life, so this process refuses instead of clobbering. The journal row
      // follows: `live` for a process that never served would be the same lie.
      this.journal.setSupervisorState(process.pid, "refused");
      throw new Error(
        `control channel ${path} is served by supervisor pid ${incumbent.pid} (epoch ${incumbent.epoch}); refusing to bind over it`,
      );
    }
    if (existsSync(path)) {
      // A socket file outlives the process that bound it, so a path nobody
      // answers is a departed binder's leavings. Reclaiming it is what lets the
      // channel come back after a crash; refusing to would leave a root that no
      // supervisor can ever serve again.
      this.log(`fleet: no answer on ${path}; reclaiming the path`);
      rmSync(path, { force: true });
    }
    this.server = createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (!line.trim()) continue;
          this._handleControl(line)
            .then((reply) => socket.write(JSON.stringify(reply) + "\n"))
            .catch((error) => socket.write(JSON.stringify({ ok: false, error: error.message }) + "\n"));
        }
      });
      socket.on("error", () => socket.destroy());
    });
    await new Promise((resolveListen, rejectListen) => {
      this.server.once("error", rejectListen);
      this.server.listen(path, () => {
        this.server.removeListener("error", rejectListen);
        chmodSync(path, 0o600);
        resolveListen();
      });
    });
    const identity = fileIdentity(path);
    this.boundSocket = identity ? { path, dev: identity.dev, ino: identity.ino } : null;
    this.journal.setMeta("control_socket", path);
    return path;
  }

  async _handleControl(line) {
    const request = JSON.parse(line);
    switch (request.op) {
      case "ping":
        return { ok: true, data: { pid: process.pid, epoch: this.epoch, active: [...this.active.keys()] } };
      case "status":
        return { ok: true, data: buildStatus(this.journal, this) };
      case "inject": {
        const node = this.journal.getNode(request.node);
        if (!node) return { ok: false, error: `no such node: ${request.node}` };
        // A message for a node no future turn will drive cannot be delivered,
        // and recording it would be the command claiming it can. Refusing here
        // is what turns that into an answer the operator sees now.
        const retired = undeliverableReason(node, this.options.maxAttempts);
        if (retired) return { ok: false, error: `cannot queue a message for ${node.node_id}: ${retired}; no turn will ever carry it` };
        const msgId = request.msgId ?? `m-${randomBytes(6).toString("hex")}`;
        let kind = "user";
        if (request.token) {
          const ask = this.journal.getAsk(request.token);
          if (!ask || ask.state !== "open") return { ok: false, error: `no open ask: ${request.token}` };
          this.journal.resolveAsk(request.token, { answerText: request.text, answerSource: "fleet-inject" });
          kind = "answer";
          if (node.state === "waiting_on_human") this.journal.setNodeState(node.node_id, "settled");
        }
        const message = this.journal.addMessage({
          msgId,
          nodeId: node.node_id,
          kind,
          body: request.text,
          token: request.token,
        });
        const ctx = this.active.get(node.node_id);
        if (ctx?.driver && !ctx.settled && ctx.turnId) {
          try {
            const ack = await ctx.driver.steer(request.text);
            const disposition = ack?.data?.disposition ?? ack?.disposition ?? "queued";
            // The ack is the child's queue talking, not a delivery. pi answers
            // `steer` once the text is queued and hands it to the model later,
            // or never, so the row stays `recorded` until a `steer_delivered`
            // event matches its body. That is what keeps a steer the turn never
            // ran: the next turn carries it, instead of the row being retired
            // as read by a model that never saw it.
            return {
              ok: true,
              data: { msgId, steered: true, disposition, turnId: ctx.turnId, effectSeq: ctx.toolEnds, message },
            };
          } catch (error) {
            this.log(`fleet: steer for ${node.node_id} refused: ${error.message}`);
            return { ok: true, data: { msgId, tier: "B", reason: `steer refused: ${error.message}`, message } };
          }
        }
        // Tier B is journalled and prepended to the next drive's prompt. It is
        // deliberately not pi's `nextTurn` delivery: that waits for the next
        // user prompt and can land after the topic has moved, which is drift.
        return { ok: true, data: { msgId, tier: "B", reason: "no turn in flight", message } };
      }
      case "stop":
        setTimeout(() => {
          this.stop().catch((error) => this.log(`fleet: stop failed: ${error.message}`));
        }, 10);
        return { ok: true, data: { stopping: true } };
      default:
        return { ok: false, error: `unknown op: ${request.op}` };
    }
  }

  /**
   * Whether the path still resolves to the file this process bound, and why
   * not when it does not. An unreadable path is not an ownership claim either:
   * a claim this process cannot check is a claim it does not have.
   */
  _socketPathState(path) {
    const mine = this.boundSocket;
    if (!mine || mine.path !== path || mine.ino == null) return { owned: false, why: "this process never bound it" };
    let current;
    try {
      current = fileIdentity(path);
    } catch (error) {
      return { owned: false, why: `it cannot be read (${error.code ?? error.message})` };
    }
    if (!current) return { owned: false, why: "the file is gone" };
    if (current.dev !== mine.dev || current.ino !== mine.ino) return { owned: false, why: "another process bound it" };
    return { owned: true, why: "this process bound it and nothing has replaced it" };
  }

  /**
   * Give up the control path, if it is still this process's to give up.
   *
   * Closing a unix-socket server removes the path it bound, whatever is there
   * now: `net.Server.close()` unlinks by name, so a server closed after another
   * process rebound the path deletes that process's socket and leaves a live
   * supervisor unreachable. The close is therefore the deletion that has to be
   * gated, not only the unlink after it. When the path is no longer this
   * process's, the listener is abandoned instead: it is unreachable either way,
   * and it keeps the event loop referenced, so the only way out of this process
   * is an explicit `process.exit()` - which does not run the close that would
   * delete the file that replaced ours.
   */
  async _releaseSocketPath() {
    const path = this.socketPath();
    const state = this._socketPathState(path);
    if (!state.owned) {
      this.log(`fleet: leaving control socket ${path} alone: ${state.why}`);
      return;
    }
    await new Promise((resolveClose) => this.server.close(resolveClose));
    this.server = null;
    // The close above removed the path on this platform; the unlink is for a
    // runtime whose close leaves it behind, and it is safe only because the
    // identity was confirmed first.
    rmSync(path, { force: true });
  }

  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.server) await this._releaseSocketPath();
    for (const [nodeId, ctx] of [...this.active]) {
      ctx.driver?.killGroup?.("SIGKILL");
      if (ctx.turnId) {
        this.journal.markUnknownEffects(ctx.turnId);
        this.journal.endTurn(ctx.turnId, { state: "interrupted", ...this._usage(ctx) });
        // The same rule as a failed turn: the prompt went out and the turn did
        // not settle, so its messages are queued for the next drive rather than
        // left in a `delivered` row nothing will read again.
        this.journal.releaseMessages([...ctx.carried, ...ctx.steeredIds]);
      }
      this.journal.setNodeState(nodeId, "settled");
      this.journal.releaseLease(nodeId, this.epoch);
      this.active.delete(nodeId);
    }
    this.journal.setSupervisorState(process.pid, "stopped");
    this.journal.setMeta("fences", JSON.stringify(this.fences));
    this.journal.close();
    // Every stop ends the process the entry point is waiting on: the idle exit,
    // the control channel's `stop`, and a signal all leave the same way. Stop
    // is the exit, so nothing has to guess whether the process should still be
    // up.
    this.doneResolve(true);
  }
}

/**
 * One readable snapshot of the fleet, assembled from the journal plus `ps`.
 * Shared by `fleet status` and the control channel so both print the same
 * numbers instead of two nearly-equal views.
 */
export function buildStatus(journal, supervisor = null) {
  const nodes = journal.listNodes().map((node) => {
    const turns = journal.turnsFor(node.node_id);
    const last = turns.at(-1) ?? null;
    const effects = last ? journal.effects(last.turn_id) : [];
    const counts = effects.reduce((acc, effect) => {
      acc[effect.state] = (acc[effect.state] ?? 0) + 1;
      return acc;
    }, {});
    return {
      nodeId: node.node_id,
      parentId: node.parent_id,
      state: node.state,
      attempts: node.attempts,
      turns: node.turn_count,
      sessionId: node.session_id,
      sessionFile: node.session_file,
      doneReason: node.done_reason,
      lastTurn: last ? { turnId: last.turn_id, kind: last.kind, state: last.state, effects: counts } : null,
      openAsks: journal.openAsks(node.node_id).map((ask) => ask.token),
      lease: journal.liveLease(node.node_id)?.epoch ?? null,
      pending: journal.pendingMessages(node.node_id).length,
      // Queued messages that no turn will ever carry: a count an operator can
      // read without opening SQLite.
      undeliverable: journal.messages(node.node_id).filter((message) => message.state === "undeliverable").length,
    };
  });
  const liveSupervisors = journal.supervisors().filter((row) => row.state === "live" && pidIsAlive(row.pid));
  const childPids = journal
    .allOpenTurns()
    .map((turn) => turn.child_pid)
    .filter(Boolean);
  const resident = residentMb([...liveSupervisors.map((row) => row.pid), ...childPids]);
  const meta = journal.meta();
  return {
    store: journal.path,
    schemaVersion: SCHEMA_VERSION,
    meta,
    epoch: supervisor?.epoch ?? null,
    cap: supervisor?.options.cap ?? null,
    active: supervisor ? [...supervisor.active.keys()] : [],
    nodes,
    leases: journal.liveLeases().map((lease) => ({ nodeId: lease.node_id, epoch: lease.epoch, pid: lease.owner_pid })),
    childPids,
    supervisors: journal.supervisors().map((row) => ({ pid: row.pid, epoch: row.epoch, state: row.state, driver: row.driver })),
    asks: journal.openAsks().map((ask) => ({
      token: ask.token,
      nodeId: ask.node_id,
      priority: ask.priority,
      question: ask.question,
      defaultAnswer: ask.default_answer,
      deadlineAt: ask.deadline_at,
    })),
    fences: JSON.parse(meta.fences ?? "[]"),
    // The store's own account of a pass it would not take: a maintenance pass
    // that could not finish, and one that had to wait for the lock. The journal
    // is the first place to look and the file beside it the second, because the
    // deferral is written while the journal cannot be - a reader that stops at
    // the journal would see nothing exactly when the store is wedged.
    drain: {
      deferred:
        jsonMeta(meta, "store_deferred") ?? jsonMeta(meta, "drain_deferred") ?? deferralFromDisk(journal.root),
      waited: jsonMeta(meta, "drain_contention"),
    },
    resident,
  };
}

// ── entry point ──────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      args._.push(token);
      continue;
    }
    const [key, inline] = token.slice(2).split("=");
    if (inline != null) {
      args[key] = inline;
      continue;
    }
    const next = argv[i + 1];
    if (next == null || next.startsWith("--")) {
      args[key] = true;
      continue;
    }
    args[key] = next;
    i += 1;
  }
  return args;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.root) {
    console.error(
      "usage: supervisor.mjs --root <fleet-root> [--cap N] [--driver rpc|scripted] [--naive] [--idle-exit-ms N]\n" +
        "\n" +
        "Each child loads the duplication guard. FLEET_GUARD=off in this process's environment disables it for every child it spawns.",
    );
    process.exit(2);
  }
  const supervisor = new Supervisor({
    root: String(args.root),
    cap: args.cap ? Number(args.cap) : undefined,
    driver: args.driver ? String(args.driver) : undefined,
    model: args.model ? String(args.model) : undefined,
    naive: Boolean(args.naive),
    turnTimeoutMs: args["turn-timeout-ms"] ? Number(args["turn-timeout-ms"]) : undefined,
    askTtlMs: args["ask-ttl-ms"] ? Number(args["ask-ttl-ms"]) : undefined,
    idleExitMs: args["idle-exit-ms"] ? Number(args["idle-exit-ms"]) : undefined,
    extensions: args.extension ? [].concat(args.extension) : [],
    fullDiscovery: Boolean(args["full-discovery"]),
    piVersion: args["pi-version"] ? String(args["pi-version"]) : undefined,
  });
  try {
    await supervisor.start();
  } catch (error) {
    // A start that cannot happen is an operator's answer, not a stack trace:
    // the loudest thing this process can do with a refusal is print it and go.
    console.error(`fleet: ${error.message}`);
    process.exit(1);
  }
  const shutdown = async (signal) => {
    console.log(`fleet: ${signal} received, stopping`);
    await supervisor.stop();
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  // The tick timer is what held the process up; it stops rescheduling itself
  // when the fleet has nothing left to do. `done` resolves after that stop has
  // finished, so this is an exit and not an intention to exit.
  const cleanExit = await supervisor.done;
  process.exit(cleanExit ? 0 : 1);
}
