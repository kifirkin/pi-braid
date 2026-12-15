/**
 * Inbound owner-message delivery: the coalescing window, the durable hold
 * (write-through file plus rehydrate at session_start) and the steer handoff.
 */
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  loadInboundQueue,
  saveInboundQueue,
  type QueuedInboundMessage,
} from "../lib/inbound-queue.js";
import type { IncomingOwnerMessage } from "../lib/inbound-poller.js";
import type { LiveUpdateTracker } from "../lib/notify/live-update.js";
import { log } from "./env.js";
import { formatInboundBatch } from "./format.js";

export interface InboundDeliveryOptions {
  pi: ExtensionAPI;
  inboundQueueFile: string;
  coalesceWindowMs: number;
  liveUpdate: LiveUpdateTracker | undefined;
  getLiveCtx: () => ExtensionContext | undefined;
  setLiveCtx: (ctx: ExtensionContext) => void;
  /** Session the live context belongs to, or undefined when it cannot name one. */
  currentSessionId: () => string | undefined;
  /** First arrival captures the owner chat id and fires deferred control placement. */
  onOwnerMessageCaptured: (message: IncomingOwnerMessage) => void;
}

export function createInboundDelivery(opts: InboundDeliveryOptions): {
  deliverOwnerMessage: (message: IncomingOwnerMessage) => void | Promise<void>;
  clearCoalesceTimer: () => void;
} {
  const {
    pi,
    inboundQueueFile,
    coalesceWindowMs,
    liveUpdate,
    getLiveCtx,
    setLiveCtx,
    currentSessionId,
    onOwnerMessageCaptured,
  } = opts;
  // Inbound delivery: owner messages steer, coalesced
  // pi.sendUserMessage always forwards its deliverAs as prompt()'s
  // streamingBehavior (agent-session.js sendUserMessage). With
  // deliverAs "steer" ONE call shape is correct in both session states: while
  // a run is active pi-core queues the message into the CURRENT run at its
  // next step boundary, and while the session is idle the same call starts a
  // normal turn. This path lets the owner
  // message reach the running turn instead of waiting for the next idle
  // boundary (a busy session would otherwise hold delivery until idle).
  //
  // Batching: a burst is handed over as ONE user message, never one per
  // arrival. Every arrival joins a coalescing window (ENV_COALESCE_WINDOW_MS,
  // default 2000) anchored at the FIRST arrival: a lone message is delayed by
  // at most one window, and because the default window is longer than the
  // default poll interval, a burst split across two poll cycles still lands
  // as one delivery. Later arrivals inside the window join the open batch;
  // they never reset it (a debounce would let a long burst postpone delivery
  // unboundedly). When the window closes, EVERY current-session entry goes
  // out as one sendUserMessage carrying the parts in arrival order. One
  // sendUserMessage per flush starts at most one run, so no activeRun race
  // can form.
  //
  // The array/file below holds arrivals until a flush hands them over and is
  // therefore the fallback when a handoff fails: a steer can still throw (pi
  // refuses prompts while compaction is in progress), and a factory re-run
  // (reload, session replacement) mid-window would otherwise lose an entry
  // the poller's offset has already passed. A thrown handoff re-queues the
  // batch and re-arms the window; the agent_settled flush settles leftovers.
  // The fallback is a FILE, not only this array, because both lifecycle paths
  // take the array away — each re-runs the extension factory, so a fresh
  // closure starts with an empty array while the poller has already persisted
  // its offset past the update:
  //  - a reload re-runs the factory (resource-loader reload() clears the
  //    module cache);
  //  - a session replacement (new/resume/fork) builds a new resource loader
  //    whose reload() re-runs the factory too, so none of this closure
  //    survives into the replacement session.
  // Write-through on every mutation plus a rehydrate at session_start covers
  // both: the entry outlives the factory run, and the session key on the entry
  // is what keeps a rehydrated hold from being delivered into a session it was
  // not accepted for — an entry whose key is still unknown is adopted by the
  // first session that names itself. session_shutdown needs no queue action of
  // its own — the file already holds the entry.
  const pendingInbound: QueuedInboundMessage[] = [];
  // Coalescing window timer: armed when an arrival joins the batch (busy or
  // idle), and re-armed to retry a handoff pi refused. It is
  // unref()ed (a pending window must never keep the process alive) and
  // cleared at session_shutdown; the hold file is the durable half across
  // that boundary, and the next session_start rehydrates into a fresh window.
  let coalesceTimer: ReturnType<typeof setTimeout> | undefined;

  /** Arm the window unless one is already pending (later arrivals never reset it). */
  function armCoalesceTimer(): void {
    if (coalesceTimer) return;
    coalesceTimer = setTimeout(() => {
      coalesceTimer = undefined;
      flushPendingInbound();
    }, coalesceWindowMs);
    coalesceTimer.unref?.();
  }

  function clearCoalesceTimer(): void {
    if (!coalesceTimer) return;
    clearTimeout(coalesceTimer);
    coalesceTimer = undefined;
  }

  // `isIdle` is a member of the ExtensionContext (runner.createContext), not
  // of the ExtensionAPI, and a poller callback has no context of its own — so
  // the gate reads the reference cached by the lifecycle handlers. ctx.isIdle()
  // reads the live session state (no active run, no compaction), so a
  // boundary-old context still answers correctly for a later arrival.
  const isPiIdle = (): boolean => {
    try {
      return getLiveCtx()?.isIdle() ?? true;
    } catch {
      // Context from a replaced session: deliver immediately (the pre-fix
      // behavior, and always legal — see the delivery note above).
      return true;
    }
  };

  /**
   * Write the hold through to disk (best effort). A failed write is reported,
   * not swallowed: the in-memory entry still delivers at the next flush, but
   * it would not survive a reload.
   */
  function persistPendingInbound(): Promise<void> {
    return saveInboundQueue(inboundQueueFile, pendingInbound).catch(
      (error: unknown) => {
        log(
          "warn",
          `telegram inbound: could not persist the inbound hold: ${String(error)}`,
        );
      },
    );
  }

  /**
   * The never-silent half of the contract: an entry that cannot be handed to
   * the session it was accepted for is NAMED — count, update ids and a text
   * preview go to ctx.ui.notify through the log sink, and a durable
   * `telegram_inbound_dropped` session entry keeps the record after the toast
   * is gone.
   */
  function reportDroppedInbound(
    entries: QueuedInboundMessage[],
    currentId: string | undefined,
  ): void {
    if (entries.length === 0) return;
    const acceptedFor = entries[0]?.sessionId;
    const updateIds = entries.map((entry) => entry.message.updateId);
    const preview = entries
      .map((entry) =>
        entry.message.text.trim().replace(/\s+/g, " ").slice(0, 120),
      )
      .filter(Boolean)
      .join(" | ");
    log(
      "warn",
      `telegram inbound: dropped ${entries.length} queued owner message(s) accepted for session ${acceptedFor ?? "(unknown)"} — the current session is ${currentId ?? "(unknown)"} (update id(s) ${updateIds.join(", ")})${preview ? `: ${preview}` : ""}`,
    );
    try {
      pi.appendEntry("telegram_inbound_dropped", {
        count: entries.length,
        acceptedFor: acceptedFor ?? null,
        currentSessionId: currentId ?? null,
        updateIds,
        previews: entries.map((entry) => entry.message.text.slice(0, 400)),
      });
    } catch {
      // The durable half of the report is best effort; the notify above is the
      // visible one. Never let a transcript write break the delivery path.
    }
  }

  /**
   * The session-boundary rule, in one place: an entry accepted for a named
   * session is delivered only to THAT session; an entry accepted while no
   * session could name itself (sessionId undefined) is adopted by the first
   * session that names itself — the current one — and stays for delivery.
   * Adoption stamps the current id onto the entry; returns true when the
   * entry may stay.
   */
  function sessionAdmitsEntry(
    entry: QueuedInboundMessage,
    sessionId: string | undefined,
  ): boolean {
    if (entry.sessionId === undefined) {
      if (sessionId !== undefined) entry.sessionId = sessionId;
      return true;
    }
    return entry.sessionId === sessionId;
  }

  /**
   * Drop (and report) every held entry accepted for a different named
   * session; adopt any entry whose acceptance session is still unknown.
   * Runs at the delivery point, so the session-scope invariant is enforced
   * where the message is handed over, not only where the queue is
   * rehydrated.
   */
  function dropForeignInbound(): void {
    const sessionId = currentSessionId();
    const foreign: QueuedInboundMessage[] = [];
    for (let i = pendingInbound.length - 1; i >= 0; i--) {
      if (!sessionAdmitsEntry(pendingInbound[i], sessionId)) {
        foreign.unshift(...pendingInbound.splice(i, 1));
      }
    }
    if (foreign.length === 0) return;
    reportDroppedInbound(foreign, sessionId);
    void persistPendingInbound();
  }

  /**
   * Hand the whole held batch to the session as ONE user message (every
   * current-session entry, in arrival order). One call shape serves both
   * states: deliverAs "steer" reaches the running turn while busy and starts
   * a turn while idle, so there is no busy gate here. Runs when the
   * coalescing window closes, at the agent_settled boundary (retrying a
   * handoff pi refused), and after a rehydrating session_start found held
   * entries.
   */
  function flushPendingInbound(): void {
    dropForeignInbound(); // hand over only to the accepting session
    if (pendingInbound.length === 0) {
      clearCoalesceTimer();
      return;
    }
    const batch = pendingInbound.splice(0, pendingInbound.length);
    try {
      pi.sendUserMessage(formatInboundBatch(batch.map((e) => e.message)), {
        deliverAs: "steer",
      });
    } catch (error) {
      // The handoff threw before pi took the message: put the whole batch
      // back, in order, rather than lose it, and say so. The window re-arms
      // for a bounded retry; the next settle boundary retries too.
      pendingInbound.unshift(...batch);
      log(
        "warn",
        `telegram inbound: handoff of ${batch.length} message(s) (update id(s) ${batch.map((e) => e.message.updateId).join(", ")}) failed: ${String(error)}; batch kept queued`,
      );
      armCoalesceTimer();
      return;
    }
    clearCoalesceTimer();
    // One begin per DELIVERED batch: a batch is one sendUserMessage and one
    // run, so the live-update active-work refcount tracks runs, not arrivals.
    if (liveUpdate) {
      void liveUpdate.begin().then((outcome) => {
        if (!outcome.started && outcome.reason === "send-failed") {
          log(
            "warn",
            `live-update: failed to start tracked message: ${outcome.error ?? "unknown"}`,
          );
        }
      });
    }
    void persistPendingInbound();
  }

  /**
   * Rebuild the hold at every session start: the FILE is the durable half and
   * the in-memory array the live half, unioned by update id. Any factory
   * re-run — a reload or a session replacement alike — starts with an empty
   * array, so the file is the only carrier of the hold across it; the array
   * only contributes an entry whose persist failed in the current closure.
   * Entries accepted for a different named session are reported and dropped
   * here; an entry accepted before any session could name itself is adopted by
   * the named session that starts now. One entry is delivered when the session
   * is already idle — a reload lands idle, so without that flush a rehydrated
   * message would wait for a settle that nothing will produce.
   */
  async function rehydratePendingInbound(): Promise<void> {
    const stored = await loadInboundQueue(inboundQueueFile, (message) =>
      log("warn", `telegram inbound: ${message}`),
    );
    if (stored.length === 0 && pendingInbound.length === 0) return;
    const byUpdateId = new Map<number, QueuedInboundMessage>();
    for (const entry of stored) byUpdateId.set(entry.message.updateId, entry);
    for (const entry of pendingInbound) {
      byUpdateId.set(entry.message.updateId, entry);
    }
    const merged = [...byUpdateId.values()].sort(
      (a, b) => a.queuedAt - b.queuedAt,
    );
    const sessionId = currentSessionId();
    const foreign: QueuedInboundMessage[] = [];
    pendingInbound.length = 0;
    for (const entry of merged) {
      if (sessionAdmitsEntry(entry, sessionId)) pendingInbound.push(entry);
      else foreign.push(entry);
    }
    if (foreign.length > 0) reportDroppedInbound(foreign, sessionId);
    await persistPendingInbound();
    // Rehydrated entries are delivered through the SAME window as a live
    // arrival: a reload lands mid-burst, and the window lets the rest of the
    // burst (the poller restarts moments later) join the batch instead of
    // arriving as a second delivery. While the session is busy, the next
    // agent_settled boundary flushes the batch instead.
    if (pendingInbound.length > 0 && isPiIdle()) armCoalesceTimer();
  }

  pi.on("agent_settled", (_event, ctx) => {
    setLiveCtx(ctx);
    // NEVER-FREEZE safety-net: when the run fully settles, a
    // still-pinned "Working…" indicator whose active-work counter is stale or
    // absent (the turn_end completion mapping didn't fire for the last unit —
    // the agent ended its turn WITHOUT a clean finalize path) is FORCED to an
    // honest terminal state, so the indicator ALWAYS resolves. Skips while
    // queued inbound work is about to start (mayContinue) — that work
    // legitimately keeps the counter up. Runs BEFORE flushPendingInbound so it
    // sees the full queue before the first queued message is handed off.
    liveUpdate?.settle({ mayContinue: pendingInbound.length > 0 });
    flushPendingInbound();
  });

  // Session-scope + durability seam: a reload and a session replacement both
  // re-run the extension factory, so every session start re-derives the hold
  // from disk and from the current session. Registered
  // after the sink handler above (the drop report needs ctx.ui.notify bound)
  // and before the poller auto-restart at the bottom of this factory (the hold
  // is settled before new messages can arrive).
  pi.on("session_start", async (_event, ctx) => {
    setLiveCtx(ctx);
    try {
      await rehydratePendingInbound();
    } catch (error) {
      log(
        "warn",
        `telegram inbound: could not rehydrate the inbound hold: ${String(error)}`,
      );
    }
  });

  // Shared inbound escalation seam (both the background poller and agentic
  // paths deliver owner messages here): capture the owner chat id, kick off
  // the live-update tracked message (immediate, a no-op when disabled), then
  // join the arrival to the coalescing batch. The batch is handed over with
  // deliverAs "steer", so an owner message reaches the running turn instead
  // of waiting for the next idle boundary; the array/file below covers only a
  // handoff that fails or a factory re-run mid-window.
  function deliverOwnerMessage(
    message: IncomingOwnerMessage,
  ): void | Promise<void> {
    // First owner message captured the chat id — fire the deferred control-keyboard
    // placement (bootstrap path; one-shot). Runs before the batch so the control
    // arrives as early as possible.
    onOwnerMessageCaptured(message);
    // Every arrival, busy or idle, joins the coalescing window: when it
    // closes, ONE sendUserMessage with deliverAs "steer" carries every
    // message that arrived inside it into the current turn (or starts one).
    pendingInbound.push({
      message,
      sessionId: currentSessionId(),
      queuedAt: Date.now(),
    });
    armCoalesceTimer();
    return persistPendingInbound();
  }

  return { deliverOwnerMessage, clearCoalesceTimer };
}
