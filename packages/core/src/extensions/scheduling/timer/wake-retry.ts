/**
 * Wake-retry queue — timer wake reliability.
 *
 * Four related guarantees live here:
 *
 * 1. FAILED-WAKE RETRY: a wake fire (triggerTurn:true) whose turn
 *    FAILS with a provider/auth error (assistant stopReason "error") must not
 *    sit in history until an unrelated turn processes it, surfacing hours
 *    later. The queue tracks every delivered wake fire as "outstanding"; a
 *    failed run (onAgentEnd(true) + onAgentSettled()) re-arms it for
 *    redelivery with bounded exponential backoff (5s/15s/45s/2m/5m, capped —
 *    default 3 redeliveries, braid.timers.maxWakeAttempts). A wake whose turn
 *    never produced an outcome (pi-core pre-flight abort emits NO extension
 *    event) times out after WAKE_OUTCOME_TIMEOUT_MS and retries anyway. A
 *    wake fire is therefore never silently lost.
 *
 * 1b. BUSY-SEND DEFERRAL: a wake whose SEND was held back because the
 *    session was busy at send time (isAgentBusy() — compaction or run
 *    bookkeeping; a raw triggerTurn there would start a competing agent
 *    run) re-enters this queue via deferBusyWake() and redelivers on the
 *    same bounded ladder, with an honest "held while busy" cause so the
 *    redelivery text does not claim a failed turn. The outstanding entry is
 *    marked busy-deferred until a redelivery actually sends: a settle of an
 *    unrelated run that merely overlaps the deferral window must not
 *    resolve the wake as delivered. When the bounded ladder is spent and
 *    nothing FAILED, the fire is PARKED (parkedBusy) rather than dropped:
 *    drainParkedBusy() hands it to one late delivery at the next idle tick
 *    (the settle's own drain), with the hold duration in the text. The cap
 *    bounds the retries, not the delivery — a session busy longer than the
 *    ladder still receives the fire exactly once, and a busy-held fire
 *    never enters the exhausted set (the watchdog's "permanently
 *    undelivered" page stays reserved for genuinely unsalvageable cases).
 *
 * 2. RECOVERED-FIRE DEFERRAL: recoverPersistedTimers
 *    (scheduling/timer/recovery.ts) must not deliver expired persisted fires
 *    INLINE inside before_agent_start — a turn is already starting, so a
 *    triggerTurn there races the pre-flight (pi-core activeRun guard) and a
 *    steer dies with the run if the pre-flight aborts. Recovery parks fires
 *    via deferRecoveredFire(); the timer extension's agent_settled handler
 *    calls flushRecoveredFires(), which delivers AFTER the run has fully
 *    settled — where a wake:true fire safely starts its own turn — and feeds
 *    failed deliveries into the retry machinery above.
 *
 * 3. DRAIN LIVENESS: the retry queue is drained by the SAME ticks
 *    that fire expired timers (TimerPoller poll tick and the
 *    TOOL_EXECUTION_END / TURN_END fireExpired path) — retries never wait
 *    for a user turn.
 *
 * 4. HONEST ATTRIBUTION, CANCEL RETIREMENT, LONG-RUN GRACE: a redelivery
 *    carries a WakeRetryCause rendered verbatim in its text — "failed"
 *    (the turn's settle was a provider/auth error), "busy" (the send was
 *    deferred), or "timeout" (the outcome window elapsed with no settle and
 *    no run in flight). The outcome timeout must not claim a failed turn.
 *    LONG-RUN GRACE: drainDue does not arm (or count) an outcome timeout
 *    while an agent run is active for a wake whose send was not busy-
 *    deferred — the run is plausibly the wake's own turn and a merely-long
 *    run is not a lost send; the 240s window keeps its job for the send
 *    that never started a turn (pre-flight abort). The active-run predicate
 *    is wired by timer/index.ts from the captured session ctx; absent or
 *    throwing it degrades to the pre-grace arming (never suppress retries
 *    on a broken reader). CANCEL RETIREMENT: cancelTimer/cancelTimersByTag
 *    (and the session-shutdown clear) withdraw the fire with the timer —
 *    retireTimer/retireTimersWhere drop the outstanding wake, the armed
 *    ladder, parked recovered fires, and the timeout-count bookkeeping, and
 *    mark the id retired so an in-flight deferred send (fireTimer or a
 *    popped redelivery) is suppressed at send time. Retirement is a
 *    WITHDRAWAL, not a delivery: stats.succeeded stays untouched.
 *
 * Mitigations (wake-retry flood):
 *
 *   a. Outcome window: legitimate wake turns run 2-4min; a shorter window
 *      arms spurious "false timeout" retries mid-turn (the 5s backoff usually
 *      drains before the settle's success-clear can cancel).
 *
 *   b. Retryable-failure hold: pi-core auto-retries a RETRYABLE provider
 *      failure (transport/timeout/5xx — RETRYABLE_PROVIDER_ERROR_PATTERN
 *      classes) inside the SAME run, and those auto_retry_start/end events
 *      are NOT surfaceable to extensions (absent from ExtensionAPI's
 *      ExtensionEvent union), so the queue instead mirrors pi-core's
 *      retryable classes (isRetryableWakeError) and HOLDS the outcome
 *      timeout for a bounded window matching pi-core's retry budget
 *      (baseDelayMs * 2^maxRetries, read from settings.json `retry` —
 *      getWakeRetryHoldMs). While the hold is active, drainDue cannot arm a
 *      mid-cycle redelivery; the settle (which fires only after pi-core's
 *      retry loop is done) is the sole arming authority for retryable
 *      failures — final failure arms exactly one ladder, success clears
 *      everything. A hold expires harmlessly: the next drainDue tick
 *      after expiry re-checks the (still missing) outcome and arms.
 *
 *   c. Redelivery cap (WAKE_RETRY_MAX_ATTEMPTS), owner-tunable via
 *      braid.timers.maxWakeAttempts (braid-settings.ts) — a deep ladder on a
 *      flaky provider out-floods the session.
 *
 * Failure detection: agent_end carries the run's messages; the LAST assistant
 * message's stopReason === "error" marks the run failed (provider 401/413/5xx
 * path). "aborted" is deliberate user action — the content is already in
 * history, so it resolves as delivered, not retried.
 *
 * All pi event wiring lives in timer/index.ts; these modules hold no event
 * listeners and no module-level mutable state beyond the exported singleton
 * (class instance — same pattern as timerManager; it lives in
 * ./wake-retry-queue.ts and is re-exported here).
 *
 * Entry point: importers keep this path; the queue is split across siblings:
 *   ./wake-retry-types.ts       types, constants, retryable-error classification
 *   ./wake-retry-queue-core.ts  queue state, wake tracking, outcome resolution, retry arming
 *   ./wake-retry-queue.ts       drain, queries, cancel retirement, wakeRetryQueue singleton
 * This file keeps the recovered-fire flush and the redelivery-in-flight accessor.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../lib/core/logger.js";
import { sendTrackedMessage } from "../../../lib/utils/injection-tracker.js";
import { BRAID_INJECTED, BRAID_SOURCE } from "../../../lib/constants/injection-details.js";
import { describeFireTiming } from "./fire-timing.js";
import { getTerminalBreakerConfig } from "../../../lib/config/braid-settings.js";
import { getTurnStartGate } from "../../../lib/state/global-state.js";
import { wakeRetryQueue, WakeRetryQueue } from "./wake-retry-queue.js";

export type {
  OutstandingWake,
  WakeRetryCause,
  RecoveredFire,
  WakeRetryObserver,
  WakeRetryStats,
  DueRetry,
  ParkedBusyDelivery,
} from "./wake-retry-types.js";
export {
  WAKE_OUTCOME_TIMEOUT_MS,
  WAKE_RETRY_BACKOFF_MS,
  WAKE_RETRY_MAX_ATTEMPTS,
  isRetryableWakeError,
} from "./wake-retry-types.js";
export { wakeRetryQueue, WakeRetryQueue };

const log = createLogger("timer-wake-retry");

/**
 * Consumer gate shared by the wake sends: is the terminal-error breaker open,
 * so this fire must ride non-waking? Asks the published turn-start gate one
 * latch question and nothing else. Flag read once per fire; a missing ctx, a
 * missing gate or a broken reader fails open (never silently drop a wake).
 * Mirrors the helper in index.ts — kept here so the recovered-fire flush can
 * use it without importing back from the module that imports this one.
 */
function terminalBreakerBlocksWake(ctx: unknown): boolean {
  try {
    if (!ctx) return false;
    const cfg = getTerminalBreakerConfig();
    if (!cfg.enabled) return false;
    const gate = getTurnStartGate();
    if (!gate) return false;
    return gate.isBlocked(ctx, cfg.threshold);
  } catch {
    return false;
  }
}

/**
 * Read accessor: is a wake-retry redelivery (attempt >= 1)
 * currently in flight (tracked, outcome not settled)? The enforcement
 * verification judge uses this to SKIP auditing the redelivered tail turn —
 * a fragment the judge would otherwise treat as the whole task. Read-only;
 * no redelivery behavior change.
 */
export function isWakeRedeliveryInFlight(): boolean {
  return wakeRetryQueue.hasOutstandingRedelivery();
}

/**
 * Deliver parked recovered fires post-settle. Called from
 * agent_settled handlers (timer extension primary + prompt-builder fallback —
 * takeRecoveredFires() drains, so double registration cannot double-deliver;
 * onAgentSettled() is idempotent, so outcome resolution is order-safe).
 *
 * wake:true fires start their own turn (safe here: the run has fully settled
 * and pi-core released activeRun; the triggerTurn deferral in
 * sendTrackedMessage keeps the macrotask boundary). If the session is busy
 * at flush time anyway (an overlapping compaction, say), the busy hook
 * re-parks the fire — the next settle flushes it; never silently lost.
 * wake:false fires ride as advisory steers, as before. Every delivered wake
 * is tracked so a failed delivery retries with backoff.
 *
 * OWNING-SESSION SCOPING: when the caller names the current session, a parked
 * fire whose `sessionId` differs is not delivered here - it goes back on the
 * parked list. Recovery parks only the current session's records, so a
 * mismatch means the fire belongs to another session sharing this project
 * store, and the owning session is the one that may deliver its own cadence.
 * Called WITHOUT a session id, or with the unknown-session sentinel `?` (the
 * direct test surface and an unresolvable caller), every parked fire flushes
 * as before: an unknown identity is not evidence of a foreign owner.
 */
export function flushRecoveredFires(
  pi: ExtensionAPI,
  ctx?: unknown,
  currentSessionId?: string,
): void {
  const taken = wakeRetryQueue.takeRecoveredFires();
  // Resolve any outstanding wake outcomes FIRST so the freshly-flushed fires
  // are never mis-attributed to the previous run's failure.
  wakeRetryQueue.onAgentSettled();
  if (taken.length === 0) return;
  const scope = currentSessionId && currentSessionId !== "?" ? currentSessionId : undefined;
  const fires =
    scope === undefined
      ? taken
      : taken.filter((t) => {
          if (t.sessionId === scope) return true;
          wakeRetryQueue.deferRecoveredFire(t);
          log.info(
            `[timer] recovered fire ${t.id} left parked: its record belongs to ` +
              `session ${t.sessionId ?? "none"}, not ${scope}`,
          );
          return false;
        });
  if (fires.length === 0) return;
  log.info(`[timer] flushing ${fires.length} recovered persisted fire(s) post-settle`);
  for (const t of fires) {
    // Every recovered fire carries the SAME timing marker as a live fire
    // (fire-timing.ts): a fire recovered after a restart can be very late,
    // and a bare reason line reads as on-time — the agent needs the drift
    // to reason about what it is resuming.
    const { fireTiming, elapsedSec, driftLabel } = describeFireTiming(
      t.createdAt,
      t.firesAt,
      Date.now(),
    );
    if (driftLabel !== "0m") {
      log.info(`[timer] recovered fire ${t.id} delivered late by ${driftLabel}`);
    }
    const text =
      t.wake === true
        ? `${t.reason} - ${fireTiming}. ${elapsedSec}s elapsed since scheduled. Resume the task.`
        : `${t.reason} (${fireTiming}) (recovered after restart)`;
    try {
      if (t.wake === true && terminalBreakerBlocksWake(ctx)) {
        // Terminal-error breaker open: the recovered reminder is still shown,
        // but rides non-waking and is not tracked (no turn to resolve).
        log.info(`[timer] recovered fire ${t.id} demoted to non-waking (turn-start blocked)`);
        sendTrackedMessage(
          pi,
          {
            customType: "timer-fire",
            content: [{ type: "text" as const, text }],
            display: true,
            details: {
              [BRAID_INJECTED]: true,
              [BRAID_SOURCE]: "timer/persisted-fire",
              timerId: t.id,
              sessionId: t.sessionId,
              recovered: true,
              wake: true,
              breakerSuppressed: true,
            },
          },
          { delivery: "park", deliverAs: "steer" },
          { type: "heartbeat", source: "timer/persisted-fire" },
          { bypassFloodCap: true },
        );
        continue;
      }
      if (t.wake === true) {
        wakeRetryQueue.trackWake({
          id: t.id,
          sessionId: t.sessionId,
          firesAt: t.firesAt ?? Date.now(),
          reason: t.reason,
          tag: t.tag,
          createdAt: t.createdAt ?? Date.now(),
          wake: true,
        });
        sendTrackedMessage(
          pi,
          {
            customType: "timer-fire",
            content: [{ type: "text" as const, text }],
            display: true,
            details: {
              [BRAID_INJECTED]: true,
              [BRAID_SOURCE]: "timer/persisted-fire",
              timerId: t.id,
              sessionId: t.sessionId,
              recovered: true,
              wake: true,
            },
          },
          { triggerTurn: true },
          { type: "heartbeat", source: "timer/persisted-fire" },
          { bypassFloodCap: true },
          {
            onBusy: () => {
              // Session busy at send time: re-park; the next settle flushes.
              wakeRetryQueue.deferRecoveredFire(t);
            },
          },
        );
      } else {
        sendTrackedMessage(
          pi,
          {
            customType: "timer",
            content: [{ type: "text" as const, text }],
            display: true,
            details: {
              [BRAID_INJECTED]: true,
              [BRAID_SOURCE]: "timer/persisted-fire",
              timerId: t.id,
              recovered: true,
              wake: false,
            },
          },
          { delivery: "park", deliverAs: "steer" },
          { type: "heartbeat", source: "timer/persisted-fire" },
          { bypassFloodCap: true },
        );
      }
    } catch (e) {
      // Send failed: park it again — the next settle retries. Never
      // silently lose a recovered fire.
      log.warn(`[timer] recovered fire delivery failed, re-deferred: ${(e as Error).message}`);
      wakeRetryQueue.deferRecoveredFire(t);
    }
  }
}
