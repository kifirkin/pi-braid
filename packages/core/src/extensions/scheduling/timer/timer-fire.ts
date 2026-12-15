/**
 * Timer fire delivery - delivering an expired timer: the store is updated
 * (one-shot removed, recurring re-armed), the fire-time predicate consulted,
 * and the timer whisper sent, waking (tracked for retry) or silent. Holds the
 * two fire-path gates shared with the redelivery paths: the terminal-error
 * breaker demotion and the predicate allow/withhold helpers.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../lib/core/logger.js";
import { sendTrackedMessage } from "../../../lib/utils/injection-tracker.js";
import { getTerminalBreakerConfig } from "../../../lib/config/braid-settings.js";
import { getTurnStartGate } from "../../../lib/state/global-state.js";
import { BRAID_INJECTED, BRAID_SOURCE } from "../../../lib/constants/injection-details.js";
import type { ScheduledTimer } from "../../../lib/events/timer-types.js";
import { timerManager, type StoredTimer } from "./timer-manager.js";
import { wakeRetryQueue } from "./wake-retry.js";
import { removeTimerFromDisk, rearmTimerOnDisk } from "./timer-store.js";
import { describeFireTiming } from "./fire-timing.js";

const log = createLogger("timer");

/**
 * Should this wake fire run without starting a turn?
 *
 * Consumer gate for the terminal-error breaker: the scheduling layer asks the
 * published turn-start gate one latch question and nothing else — why a turn
 * is blocked stays entirely on the publisher's side of the seam. The flag is
 * read once per fire. Fail-open on a missing ctx, a missing gate or a broken
 * reader — a wake must never be silently swallowed by a health lookup; the
 * reminder is still delivered, just non-waking, when the latch is open.
 */
export function terminalBreakerBlocksWake(ctx: unknown): boolean {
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

/** The non-waking delivery of a fire whose wake is suppressed. Same message,
 *  `{ delivery: "park", deliverAs: "steer" }`: visible in the TUI, no turn. */
export function deliverDemotedFire(
  pi: ExtensionAPI,
  params: { customType: string; text: string; details: Record<string, unknown> },
): void {
  try {
    sendTrackedMessage(
      pi,
      {
        customType: params.customType,
        content: [{ type: "text" as const, text: params.text }],
        display: true,
        details: params.details,
      },
      { delivery: "park", deliverAs: "steer" },
      { type: "heartbeat", source: "timer/fire" },
      { bypassFloodCap: true },
    );
  } catch (e) {
    log.warn(
      `[timer] demoted fire delivery failed (agent may be mid-turn): ${(e as Error).message}`,
    );
  }
}

/**
 * Whether the fire's opt-in predicate allows the whisper.
 *
 * A predicate that throws is a delivery, never a silence: the fire is the
 * timer's promise, and a predicate that cannot answer has not shown it false.
 * The throw is logged because a broken predicate is a defect, but it must not
 * withdraw a wake on its way out.
 */
export function firePredicateAllows(timer: StoredTimer, site: string): boolean {
  const predicate = timer.shouldFire;
  if (!predicate) return true;
  try {
    return predicate(timer) !== false;
  } catch (e) {
    log.warn(
      `[timer] fire predicate threw at ${site} - delivering anyway ` +
        `(a predicate may never silence a fire): ${timer.id}: ${(e as Error).message}`,
    );
    return true;
  }
}

/**
 * The one line a withheld delivery writes. The timer fired in the store's own
 * terms (its log line, its removal, its re-arm all happened); only the whisper
 * the predicate knows to be false did not follow. Same level as the fire's own
 * line: a suppression the log does not show is indistinguishable from a lost
 * wake.
 */
export function logWithheldFire(timer: ScheduledTimer, site: string): void {
  log.info(
    `[timer] fire withheld at ${site} (the fire-time predicate declined the wake): ` +
      `${timer.id} (session=${timer.sessionId}) - ${timer.reason}`,
  );
}

export function fireTimer(timer: StoredTimer, pi: ExtensionAPI, ctx?: unknown): void {
  // Cancel retires the fire: a timer cancelled in the deferred-fire window
  // (checkExpired returned it, the setTimeout(0) delivery not yet run) must
  // not deliver. The manager map entry is already gone (delete-on-
  // detection), so this mark is the only thing that can win the race.
  if (wakeRetryQueue.isRetired(timer.id)) {
    log.info(`[timer] fire suppressed — timer cancelled before delivery: ${timer.id}`);
    return;
  }
  log.info(`[timer] fired: ${timer.id} (session=${timer.sessionId}) - ${timer.reason}`);

  // Recurring timers (intervalMs set) are NOT removed from disk on fire —
  // they are re-armed instead, so the interval lives across a reload. The
  // next firesAt (and the post-fire fires counter) is read from the live map
  // entry, which checkExpired() already re-armed synchronously (in-place)
  // before this deferred fire ran.
  //
  // If the lookup misses, the live entry is gone: either the timer was
  // cancelled in the deferred-fire window (agent cancelled between expiry
  // detection and this callback), OR its count bound exhausted and
  // checkExpired removed it as completed. In BOTH cases the disk entry is
  // removed so cancel wins and a finished recurrence cannot resurrect on
  // the next reload.
  if (timer.intervalMs && timer.intervalMs > 0) {
    const live = timerManager.listTimers(timer.sessionId ?? "").find((t) => t.id === timer.id);
    if (live) {
      // Re-armed (unbounded, or bounded with fires remaining): persist the
      // new cadence so the recurrence lives across a reload. `live` carries
      // the post-fire fires counter; the count bound is preserved verbatim.
      rearmTimerOnDisk({
        id: timer.id,
        sessionId: timer.sessionId ?? "anonymous",
        firesAt: live.firesAt,
        reason: timer.reason,
        tag: timer.tag,
        createdAt: timer.createdAt,
        wake: timer.wake === true,
        intervalMs: timer.intervalMs,
        count: timer.count,
        fires: live.fires ?? 0,
      });
    } else {
      // The live entry is gone: either the timer was cancelled in the
      // deferred-fire window (cancel wins — don't resurrect it on reload)
      // OR its count bound exhausted and checkExpired removed it as
      // completed. In BOTH cases the disk entry must go: a finished or
      // cancelled recurrence must not fire again on the next restart.
      removeTimerFromDisk(timer.id);
    }
  } else {
    // One-shot: remove from disk persistence so it doesn't fire again on
    // next restart.
    removeTimerFromDisk(timer.id);
  }

  // The fire-time predicate gates the DELIVERY, not the store: the timer has
  // fired, been logged and been removed (or re-armed) above exactly as before.
  // Withholding here leaves the timer gone like any completed one-shot, so the
  // next settle re-derives whether the fleet still needs a cadence.
  if (!firePredicateAllows(timer, "fire")) {
    logWithheldFire(timer, "fire");
    return;
  }

  // Timer honesty:
  // Every fire renders scheduled vs actual fire time + drift in the owner
  // TZ (the ONE formatter). Timers can fire late (busy agent, mid-tool
  // deferral, process gap) — the agent needs the drift to reason about
  // what "5 minutes" actually meant. Example:
  //   set for 16:58 MSK (UTC+3), fired 17:05 MSK (UTC+3) — drift 7m
  // Recovered fires reuse the exact same marker (fire-timing.ts).
  const { fireTiming, elapsedSec } = describeFireTiming(timer.createdAt, timer.firesAt, Date.now());

  // Two delivery paths based on `wake`:
  //
  //   wake: true (DEFAULT for all timers — one-shot AND recurring — since
  //         silent requires an explicit wake:false)
  //     -> pi.sendMessage({ customType, content, display: true }, { triggerTurn: true })
  //     A CustomMessage (whisper-style in TUI, distinguishable from
  //     user input) that wakes the agent. Per SDK docs:
  //     'sendUserMessage ... sends an actual user message that appears
  //     as if typed by the user. Always triggers a turn.' That is the
  //     WRONG behavior for an automatic timer: no human is typing, and
  //     filling the input box with "[TIMER FIRED]" looks nonsensical
  //     in the TUI. sendMessage + triggerTurn:true is the correct path
  //     for automatic wake-ups.
  //
  //     Why not deliverAs:'steer'? The 'steer' mode defers delivery
  //     until the current tool call finishes, which means if the agent
  //     is mid-tool when a resume timer fires, the wake is delayed. For
  //     'remind me in 5 min' that's acceptable. For post-compaction
  //     auto-resume it's bad: the agent may be idle, and we want the
  //     wake to land NOW. triggerTurn:true handles both: if the agent
  //     is idle it triggers immediately; if it's mid-stream, the busy
  //     guard (TOOL_EXECUTION_END fallback in the poller) defers to
  //     the next non-busy tick. We do NOT use deliverAs:'steer' here
  //     to avoid the SDK's own deferral that ignores mid-tool state.
  //
  //     HARDENING (busy-send deferral): sending { triggerTurn: true } with NO
  //     deliverAs is the residual exposure — a deferred wake landing while
  //     the session is busy (isStreaming=false: the prompt() pre-flight, the
  //     compaction boundary, or a compaction that outlived the wake-gate's
  //     fail-safe) would make pi-core start a COMPETING agent run and the
  //     outer prompt() throws pi-core's activeRun guard. Two layers cover
  //     this at send time (see lib/utils/wake-gate.ts): the state-based
  //     busy check defers the wake into the wake-retry queue (the onBusy
  //     hook below) whenever the session is busy at send time, and the
  //     run-region gate in injection-tracker additionally rewrites such a
  //     wake to a queued steer while a run region is active.
  //
  //   wake: false (silent reminder, used for background heartbeats etc.)
  //     -> sendTrackedMessage (custom-message whisper, per-source cap applies)
  //     Whisper is visible in TUI and survives compaction (via
  //     _braidInjected) but does NOT force a new turn.
  //
  // Both paths are wrapped by the [braid-whisper - timer] envelope via
  // sendTrackedMessage, so the agent can recognize them in the conversation
  // stream. wake: true includes the elapsed time for context.
  if (timer.wake === true) {
    const wakeText = `${timer.reason} - ${fireTiming}. ${elapsedSec}s elapsed since scheduled. Resume the task.`;
    // Terminal-error breaker open: deliver the reminder without starting a
    // turn, and do NOT track it — there is no turn whose outcome could retry.
    if (terminalBreakerBlocksWake(ctx)) {
      log.info(`[timer] wake demoted to non-waking (turn-start blocked): ${timer.id}`);
      deliverDemotedFire(pi, {
        customType: "timer-fire",
        text: wakeText,
        details: {
          [BRAID_INJECTED]: true,
          [BRAID_SOURCE]: "timer/fire",
          timerId: timer.id,
          sessionId: timer.sessionId,
          wake: true,
          elapsedSec,
          breakerSuppressed: true,
        },
      });
      return;
    }
    // Track the wake BEFORE delivery so its turn outcome is resolved
    // at agent_end/agent_settled — a provider 401/413/5xx on the wake turn
    // re-arms this fire for a bounded-backoff redelivery instead of leaving
    // the content stuck in history until an unrelated turn.
    wakeRetryQueue.trackWake(timer);
    const text = wakeText;
    // sendTrackedMessage (unified delivery path). bypassFloodCap ensures
    // the timer fire reaches the agent even when 2+ timer fires already
    // happened in this turn (per-source cap would otherwise drop this one).
    // trackInjection records the wake for observability.
    try {
      sendTrackedMessage(
        pi,
        {
          customType: "timer-fire",
          content: [{ type: "text" as const, text }],
          display: true,
          details: {
            _braidInjected: true,
            _braidSource: "timer/fire",
            timerId: timer.id,
            sessionId: timer.sessionId,
            wake: true,
            elapsedSec,
          },
        },
        { triggerTurn: true },
        { type: "heartbeat", source: "timer/fire" },
        { bypassFloodCap: true },
        {
          // Cancel retires the wake while this send waits for its macrotask
          // (the isRetired guard at fireTimer's entry ran before that
          // window): the seam asks again at send time and drops it.
          isWithdrawn: () => wakeRetryQueue.isRetired(timer.id),
          // Session busy at send time (compaction / pre-flight window):
          // park the fire for redelivery on a later tick instead of
          // sending a raw triggerTurn into a busy session.
          onBusy: () => wakeRetryQueue.deferBusyWake(timer, 0),
        },
      );
    } catch (e) {
      log.warn(`[timer] whisper-wake delivery failed: ${(e as Error).message}`);
    }
  } else {
    const text = `${timer.reason} (${fireTiming})`;
    // sendTrackedMessage (unified delivery path). bypassFloodCap ensures
    // the silent reminder reaches the agent even when 2+ timer fires
    // already happened in this turn. See wake:true branch above for the
    // rationale.
    try {
      sendTrackedMessage(
        pi,
        {
          customType: "timer",
          content: [{ type: "text" as const, text }],
          display: true,
          details: {
            [BRAID_INJECTED]: true,
            [BRAID_SOURCE]: "timer/fire",
            timerId: timer.id,
            sessionId: timer.sessionId,
            wake: false,
          },
        },
        { delivery: "park", deliverAs: "steer" },
        { type: "heartbeat", source: "timer/fire" },
        { bypassFloodCap: true },
      );
    } catch (e) {
      log.warn(`[timer] steer delivery failed (agent may be mid-turn): ${(e as Error).message}`);
    }
  }
}
