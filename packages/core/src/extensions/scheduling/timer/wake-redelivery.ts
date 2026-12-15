/**
 * Wake redelivery - what happens after a wake fire was tracked but its turn
 * failed or timed out, or its send was held while the session was busy: the
 * bounded-backoff redelivery, the parked busy late delivery, and the final
 * notice when the retry bound is exhausted.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../lib/core/logger.js";
import { sendTrackedMessage } from "../../../lib/utils/injection-tracker.js";
import { BRAID_INJECTED, BRAID_SOURCE } from "../../../lib/constants/injection-details.js";
import type { ScheduledTimer } from "../../../lib/events/timer-types.js";
import type { StoredTimer } from "./timer-manager.js";
import { wakeRetryQueue, type WakeRetryCause } from "./wake-retry.js";
import {
  deliverDemotedFire,
  firePredicateAllows,
  logWithheldFire,
  terminalBreakerBlocksWake,
} from "./timer-fire.js";

const log = createLogger("timer");

// failed-wake redelivery

/**
 * Re-deliver a wake fire after its backoff elapsed: either its turn FAILED
 * (provider 401/413/5xx) or its send was DEFERRED while the session was busy
 * (cause "busy" — the redelivery text says held, not failed). Called from
 * the drain callback on poll ticks and the TOOL_EXECUTION_END / TURN_END
 * path — each call is deferred via setTimeout(0) so the redelivery keeps the
 * same macrotask discipline as the primary fireTimer path. The redelivery
 * re-tracks the wake so a second failure escalates the backoff tier; a
 * redelivery landing in a busy session is parked again (onBusy hook); after
 * the effective cap (default 3, braid.timers.maxWakeAttempts) the fire is
 * dropped with a visible notice + error log (never silently lost).
 */
export function redeliverWakeFire(
  pi: ExtensionAPI,
  timer: StoredTimer,
  attempt: number,
  cause: WakeRetryCause = "failed",
  ctx?: unknown,
): void {
  // Cancel retires the fire: a retry popped from the ladder but not yet sent
  // (drainDue -> setTimeout(0)) must not deliver for a cancelled timer. The
  // redelivery is not re-tracked, so no chain continues from it.
  if (wakeRetryQueue.isRetired(timer.id)) {
    log.info(
      `[timer] wake retry suppressed — timer cancelled since the retry was armed: ${timer.id}`,
    );
    return;
  }
  // A redelivery can land minutes after the first attempt, so the predicate is
  // asked again here: the fact that allowed the first delivery may have moved.
  // A withheld redelivery ends the chain for this fire; forgetParkedBusy drops
  // a parked entry and is a no-op for a ladder entry (already popped).
  if (!firePredicateAllows(timer, "redelivery")) {
    logWithheldFire(timer, "redelivery");
    wakeRetryQueue.forgetParkedBusy(timer.id);
    return;
  }
  const maxAttempts = wakeRetryQueue.getMaxAttempts();
  const heldNote =
    cause === "busy"
      ? "held while the session was busy; re-delivered"
      : cause === "timeout"
        ? "no turn outcome within the window; re-delivered"
        : "an earlier wake-fire turn failed; re-delivered";
  const text =
    `${timer.reason} — [wake retry ${attempt}/${maxAttempts}: ` + `${heldNote}]. Resume the task.`;
  // Terminal-error breaker open: the retry rides non-waking and is not
  // re-tracked, so the ladder stops here instead of spending another doomed
  // model call.
  if (terminalBreakerBlocksWake(ctx)) {
    log.info(`[timer] wake retry demoted to non-waking (turn-start blocked): ${timer.id}`);
    deliverDemotedFire(pi, {
      customType: "timer-fire",
      text,
      details: {
        [BRAID_INJECTED]: true,
        [BRAID_SOURCE]: "timer/fire-retry",
        timerId: timer.id,
        sessionId: timer.sessionId,
        wake: true,
        retryAttempt: attempt,
        breakerSuppressed: true,
      },
    });
    return;
  }
  wakeRetryQueue.trackWake(timer, attempt);
  try {
    sendTrackedMessage(
      pi,
      {
        customType: "timer-fire",
        content: [{ type: "text" as const, text }],
        display: true,
        details: {
          _braidInjected: true,
          _braidSource: "timer/fire-retry",
          timerId: timer.id,
          sessionId: timer.sessionId,
          wake: true,
          retryAttempt: attempt,
        },
      },
      { triggerTurn: true },
      { type: "heartbeat", source: "timer/fire-retry" },
      { bypassFloodCap: true },
      {
        // Cancel retires the fire: this retry spent its macrotask window
        // after the isRetired guard above, so the seam re-asks at send time.
        isWithdrawn: () => wakeRetryQueue.isRetired(timer.id),
        onBusy: () => wakeRetryQueue.deferBusyWake(timer, attempt),
      },
    );
  } catch (e) {
    log.warn(`[timer] wake retry delivery failed: ${(e as Error).message}`);
  }
}

/** Human duration for the busy-held note: `45s`, `3m`, `1h05m`. */
function formatHeldDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  return remMin === 0 ? `${hours}h` : `${hours}h${String(remMin).padStart(2, "0")}m`;
}

/**
 * Deliver a wake fire whose SEND was held while the session was busy for
 * longer than the bounded redelivery ladder. The ladder's budget is spent,
 * but nothing failed — the fire was parked (deferBusyWake), never dropped.
 * This is its one late delivery, with the honest held-while-busy cause and
 * the whole hold duration in the text. A send deferred AGAIN is held again
 * (onBusy): one fresh rung, and a re-park only once the cap is hit again.
 */
export function deliverParkedBusyFire(
  pi: ExtensionAPI,
  timer: StoredTimer,
  heldMs: number,
  ctx?: unknown,
): void {
  // Cancel withdraws the fire: retirement reaches a parked fire (the entry is
  // still in the queue's outstanding map) and this guard covers the in-flight
  // window between the drain tick and the deferred send.
  if (wakeRetryQueue.isRetired(timer.id)) {
    log.info(`[timer] parked wake fire suppressed — timer cancelled before delivery: ${timer.id}`);
    wakeRetryQueue.forgetParkedBusy(timer.id);
    return;
  }
  // The late delivery asks the predicate again: a fire parked for minutes is
  // exactly the case where the arm-time fact has moved. Withholding drops the
  // parked entry (nothing is left to deliver), and the timer itself is already
  // gone from the store.
  if (!firePredicateAllows(timer, "parked delivery")) {
    logWithheldFire(timer, "parked delivery");
    wakeRetryQueue.forgetParkedBusy(timer.id);
    return;
  }
  const held = formatHeldDuration(heldMs);
  const text =
    `${timer.reason} — [held while the session was busy for ${held}; delivered late]. ` +
    `Resume the task.`;
  // Terminal-error breaker open: show the content without starting a turn and
  // stop the chain here (a wake turn would only burn another doomed call).
  if (terminalBreakerBlocksWake(ctx)) {
    log.info(`[timer] parked wake demoted to non-waking (turn-start blocked): ${timer.id}`);
    wakeRetryQueue.forgetParkedBusy(timer.id);
    deliverDemotedFire(pi, {
      customType: "timer-fire",
      text,
      details: {
        [BRAID_INJECTED]: true,
        [BRAID_SOURCE]: "timer/fire-retry",
        timerId: timer.id,
        sessionId: timer.sessionId,
        wake: true,
        heldWhileBusyMs: heldMs,
        breakerSuppressed: true,
      },
    });
    return;
  }
  // Re-tracked at attempt 0: the busy ladder never delivered, so a turn that
  // fails now starts a fresh (still capped) failed-redelivery ladder instead
  // of inheriting the spent busy one. `continueHold` keeps this fire's hold
  // origin across the handoff, so the text and the log state the whole held
  // window rather than only the stretch since this handoff.
  wakeRetryQueue.trackWake(timer, 0, { continueHold: true });
  // The send defers to a macrotask and the busy check that decides send vs
  // hold runs THERE, so "delivered late" cannot be stated before that
  // decision: a handoff landing in a still-busy window is held again
  // (onBusy), never sent, and a line claiming a late delivery would describe
  // a delivery the hold withdrew. The same seam answers a cancel that landed
  // in that window (isWithdrawn), so the line stays silent for a withdrawn
  // fire too. The hooks record both withdrawals; the line rides a later
  // macrotask and fires only for a fire that was actually delivered (the
  // re-held handoff is logged by the queue as a park instead).
  let heldAgain = false;
  let cancelled = false;
  try {
    sendTrackedMessage(
      pi,
      {
        customType: "timer-fire",
        content: [{ type: "text" as const, text }],
        display: true,
        details: {
          _braidInjected: true,
          _braidSource: "timer/fire-retry",
          timerId: timer.id,
          sessionId: timer.sessionId,
          wake: true,
          heldWhileBusyMs: heldMs,
        },
      },
      { triggerTurn: true },
      { type: "heartbeat", source: "timer/fire-retry" },
      { bypassFloodCap: true },
      {
        // Cancel withdraws the fire in this window too: neither the send nor
        // a re-park (deferBusyWake would arm a fresh ladder for the retired
        // id) may happen, and the late-delivery line above must not claim it.
        isWithdrawn: () => {
          if (!wakeRetryQueue.isRetired(timer.id)) return false;
          cancelled = true;
          return true;
        },
        onBusy: () => {
          heldAgain = true;
          wakeRetryQueue.deferBusyWake(timer, 0);
        },
      },
    );
    setTimeout(() => {
      if (heldAgain || cancelled) return;
      log.info(
        `[timer] wake fire held while the session was busy for ${held} — delivered late: ${timer.id}`,
      );
    }, 0);
  } catch (e) {
    log.warn(`[timer] parked wake delivery failed: ${(e as Error).message}`);
  }
}

/** Final notice when a wake fire exhausts its retry bound (last resort —
 *  the fire is visible as lost instead of silently vanishing). */
export function notifyExhaustedWake(pi: ExtensionAPI, timer: ScheduledTimer): void {
  try {
    sendTrackedMessage(
      pi,
      {
        customType: "timer",
        content: [
          {
            type: "text" as const,
            text: `Wake fire permanently undelivered after ${wakeRetryQueue.getMaxAttempts()} retries: ${timer.reason}`,
          },
        ],
        display: true,
        details: {
          [BRAID_INJECTED]: true,
          [BRAID_SOURCE]: "timer/fire-retry",
          timerId: timer.id,
          exhausted: true,
        },
      },
      { delivery: "park", deliverAs: "steer" },
      { type: "heartbeat", source: "timer/fire-retry" },
    );
  } catch {
    /* notice only — the error log in WakeRetryQueue already recorded it */
  }
}
