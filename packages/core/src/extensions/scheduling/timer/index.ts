/**
 * Timer Extension - Non-blocking Pomodoro-style reminders
 *
 * Agent sets a timer, continues working, gets a reminder when it fires.
 * This replaces bash `sleep` which blocks the tool call.
 *
 * Session scoping:
 * Timers are stored per-session (keyed by ctx.sessionManager.getSessionId()).
 * Each pi session has its own poller that only fires its own timers.
 * This prevents cross-session leaks: when session A's context_compress
 * cancels its resume timers, session B's resume timers are untouched.
 *
 * The sessionId is required for cancelTimersByTag() (fail fast) and is
 * stamped on each ScheduledTimer for traceability.
 *
 * Single-process-per-session assumption:────────
 * The `poller` below is a closure-captured `let` inside the extension
 * factory. Each call to `timerExtension(pi)` creates a fresh closure
 * with its own `poller` variable, which is correct for the standard
 * pi lifecycle (one process per session, one extension registration
 * per session, one poller per session).
 *
 * The assumption breaks if a single Node process ever runs MORE THAN
 * ONE pi session concurrently, because the `poller`, `sessionState`,
 * and `sessionIdResolved` closures would conflict. The `TimerManager`
 * class (above) is already keyed by sessionId and is safe across
 * concurrent sessions; only the extension-factory state is not.
 *
 * If multi-session-per-process ever becomes a real requirement, the
 * fix is to migrate `poller` and `sessionState` to
 * `getExtensionState(ctx, "timer", ...)` keyed by the ctx's session
 * id. The factory pattern of getExtensionState doesn't accept ctx in
 * the factory closure, so this requires either (a) adding a
 * `setExtensionState` setter or (b) a custom WeakMap. Documented
 * here so future contributors know the assumption is load-bearing.
 *
 * A debug-mode counter (`_extensionFactoryCallCount`) at the bottom
 * of this file logs a warning if `timerExtension(pi)` is called more
 * than once in the same process. In dev/CI this catches the
 * accidental double-registration early.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../lib/core/logger.js";
import {
  getTimerExtensionFactoryState,
  getTurnStartGate,
} from "../../../lib/state/global-state.js";
import { getWakeDeliveryAlertConfig } from "../../../lib/config/braid-settings.js";
import {
  getWatchdogWakeDeliveryFeed,
  setWatchdogWakeDueProvider,
} from "../../../lib/state/global-state.js";
import {
  TURN_END,
  TOOL_CALL,
  TOOL_EXECUTION_END,
  SESSION_SHUTDOWN,
  SESSION_START,
  AGENT_SETTLED,
  AGENT_END,
} from "../../../lib/core/event-names.js";
import { BRAID_INJECTED, BRAID_SOURCE } from "../../../lib/constants/injection-details.js";
import type { ScheduledTimer } from "../../../lib/events/timer-types.js";
import { TimerPoller } from "./poller.js";
import { wakeRetryQueue, flushRecoveredFires } from "./wake-retry.js";
import { recoverPersistedTimers, sweepProjectStoresRetention } from "./recovery.js";
import {
  TimerManager,
  timerManager,
  type FireTimePredicate,
  type StoredTimer,
} from "./timer-manager.js";
import { getSessionId } from "./timer-api.js";
import { fireTimer } from "./timer-fire.js";
import {
  deliverParkedBusyFire,
  notifyExhaustedWake,
  redeliverWakeFire,
} from "./wake-redelivery.js";
import { createTimerTool } from "./timer-tool.js";

const log = createLogger("timer");

// Timer Manager

export type { ScheduledTimer };
export { TimerManager, timerManager };
export type { FireTimePredicate, StoredTimer };
export {
  scheduleTimer,
  cancelTimer,
  restoreTimer,
  listTimers,
  cancelTimersByTag,
  clearSessionTimers,
} from "./timer-api.js";

/**
 * Whether wake-delivery alerting is on (`braid.timers.wakeAlert`, read fresh
 * on every event like every braid-settings reader). "off" forwards nothing —
 * the detection feed is the only thing it disables; delivery itself (retry
 * budgets, backoff, caps) is untouched either way.
 */
function wakeAlertOn(): boolean {
  try {
    return getWakeDeliveryAlertConfig().mode === "on";
  } catch {
    return false; // a settings failure must not enable alerting
  }
}

/** True only when the ctx positively reports an idle session. Undetermined
 *  (missing isIdle reader, stale ctx whose getters throw) counts as NOT idle:
 *  the post-settle flush stays the fallback, never a race. */
function sessionIsIdle(ctx: unknown): boolean {
  try {
    const isIdle = (ctx as { isIdle?: () => boolean } | null)?.isIdle;
    return typeof isIdle === "function" && isIdle.call(ctx) === true;
  } catch {
    return false;
  }
}

/** True only when the ctx POSITIVELY reports a busy session: a run, its
 *  pre-flight/bookkeeping, or a compaction is in flight (isIdle() live-reads
 *  current runtime state — a ctx captured at any earlier event still answers
 *  truthfully minutes later; see wake-gate.ts). Undetermined ctx (missing
 *  reader, stale getters) counts as NOT busy: the wake-retry queue's outcome
 *  timeout then arms as before — a broken reader must never suppress retries
 *  (a wake is never silently lost), it only costs a spurious-retry risk.
 *  Wired into the queue as the long-run grace predicate. */
function sessionBusy(ctx: unknown): boolean {
  try {
    const isIdle = (ctx as { isIdle?: () => boolean } | null)?.isIdle;
    return typeof isIdle === "function" && isIdle.call(ctx) === false;
  } catch {
    return false;
  }
}

export default function timerExtension(pi: ExtensionAPI): void {
  // Runtime check on that assumption: count factory invocations and warn if the
  // single-process-per-session assumption is violated. The counter lives
  // in global-state.ts (not as a module-level let here) so the
  // no-module-level-let contract is satisfied. See the top-of-file
  // comment block (lines 16-41) for the full assumption + migration path.
  const factoryState = getTimerExtensionFactoryState();
  factoryState.callCount += 1;
  if (factoryState.callCount > 1) {
    log.warn(
      `[timer] timerExtension(pi) called ${factoryState.callCount} times in this process. ` +
        `The single-process-per-session assumption is violated; ` +
        `poller/sessionState closures may conflict across sessions. ` +
        `See src/extensions/scheduling/timer/index.ts:16-41 for the migration path.`,
    );
  }

  // Long-run grace wiring
  // The wake-retry queue's outcome timeout (240s with no settle) must not
  // arm a redelivery while the session is actively running the turn the
  // fire landed in: a multi-minute run is not a lost send, and an arming
  // mid-run both redelivers mid-turn and (via the watchdog feed) pages a
  // "wedged loop" for a healthy run. The queue takes a read-only predicate;
  // this extension owns the wiring. The ctx getters are LIVE (each call
  // reads current runtime state — wake-gate.ts), so the last-seen ctx
  // answers truthfully whenever a drain tick consults it, however long ago
  // it was captured. No ctx captured yet (before session_start) or a broken
  // reader: the predicate answers false — the pre-grace arming applies
  // (a wake is never silently lost), never the grace.
  let lastSeenCtx: unknown = null;
  const captureCtx = (ctx: unknown): void => {
    if (ctx) lastSeenCtx = ctx;
  };
  wakeRetryQueue.setActiveRunCheck(() => sessionBusy(lastSeenCtx));

  // Wake-delivery liveness feed (watchdog seam)
  // The retry queue is where dead wake delivery is KNOWN first (repeated
  // outcome timeouts for one fire, exhausted redelivery chains); the
  // watchdog engine owns the episode latch + out-of-band escalation. This
  // observer is the thread between them: threshold-crossing facts only,
  // delivery untouched, disabled entirely by braid.timers.wakeAlert.mode
  // = "off". The threshold (outcomeTimeouts, default 2) is applied here so
  // one 240s outcome window — a normal long turn — never forwards. A
  // timeout fact can only exist when NO agent run was active at arming
  // time (drainDue's long-run grace), so what reaches the watchdog is a
  // dead delivery, not a busy loop; a wedged ACTIVE run pages via the
  // turn-stall condition instead.
  wakeRetryQueue.setWakeObserver({
    onOutcomeTimeout: (timer, timeouts) => {
      if (!wakeAlertOn()) return;
      try {
        const cfg = getWakeDeliveryAlertConfig();
        if (timeouts < cfg.outcomeTimeouts) return;
        getWatchdogWakeDeliveryFeed()?.recordWakeOutcomeTimeout(timer.id, timer.reason, timeouts);
      } catch {
        // alerting never breaks retry arming
      }
    },
    onWakeDelivered: (timer) => {
      if (!wakeAlertOn()) return;
      try {
        getWatchdogWakeDeliveryFeed()?.recordWakeDelivered(timer.id);
      } catch {
        // alerting never breaks outcome resolution
      }
    },
    onCleanTurn: () => {
      // A wake turn settled without a failure outcome: a real clean turn.
      // The breaker resets its counter only here (not on internal LLM calls),
      // so a session whose wakes are working closes the latch naturally.
      if (lastSeenCtx) {
        try {
          getTurnStartGate()?.noteCleanTurn(lastSeenCtx);
        } catch {
          // a throwing gate must never break settlement
        }
      }
    },
  });

  // sessionId is determined lazily on first tool call. We register a
  // session_start handler to capture it eagerly.
  // Wrapped in a state object so the createTimerTool() factory can
  // mutate it (objects pass by reference; primitives don't).
  const sessionState = { id: "anonymous", resolved: false };

  // Consolidated timer tool with 3 actions (set/list/cancel)
  pi.registerTool(createTimerTool(sessionState));

  // Per-pi poller: one per session
  // The poller is created LAZILY on first session-aware event, because we
  // need the sessionId. Once captured, it lives until SESSION_SHUTDOWN.
  let poller: TimerPoller | null = null;
  // Busy-held fires whose bounded ladder is spent are parked, not dropped;
  // deliver each one late, once the session is idle (the send's own onBusy
  // hook re-parks a delivery that still lands in a busy window). Called from
  // the same ticks as the retry drain AND at the settle, so the held fire
  // lands at the next settle rather than at the next ladder rung.
  const flushParkedBusyFires = (): void => {
    for (const { timer, heldMs } of wakeRetryQueue.drainParkedBusy()) {
      setTimeout(() => deliverParkedBusyFire(pi, timer, heldMs, lastSeenCtx), 0);
    }
  };
  // Drain due failed-wake retries on the same ticks that fire expired
  // timers. Each due retry is redelivered via setTimeout(0) (same macrotask
  // discipline as the fire path); exhausted fires get a final silent notice.
  const drainWakeRetries = (): void => {
    for (const { timer, attempt, cause } of wakeRetryQueue.drainDue()) {
      setTimeout(() => redeliverWakeFire(pi, timer, attempt, cause, lastSeenCtx), 0);
    }
    flushParkedBusyFires();
    for (const timer of wakeRetryQueue.takeExhausted()) {
      notifyExhaustedWake(pi, timer);
      // Drop = dead-delivery episode signal (first event or absorbed by the
      // watchdog's episode latch — one bark per episode either way).
      if (wakeAlertOn()) {
        try {
          getWatchdogWakeDeliveryFeed()?.recordWakeUndelivered(
            timer.id,
            timer.reason,
            wakeRetryQueue.getMaxAttempts(),
          );
        } catch {
          // alerting never breaks the exhausted notice
        }
      }
    }
  };
  const ensurePoller = (ctx: unknown): TimerPoller => {
    if (!poller) {
      const sid = getSessionId(ctx);
      sessionState.id = sid;
      sessionState.resolved = true;
      poller = new TimerPoller(
        sid,
        (sessionId, now) => timerManager.checkExpired(sessionId, now),
        (timer) => fireTimer(timer, pi, lastSeenCtx),
        log,
        drainWakeRetries,
      );
    }
    return poller;
  };

  // Start polling on session_start so we have a sessionId available
  pi.on(SESSION_START, (_event: any, ctx: unknown) => {
    captureCtx(ctx);
    const p = ensurePoller(ctx);
    p.setPiRef(pi);
    p.start();
    // Publish the wake-due question for the watchdog's stall classifier: a
    // due timer/wake is a legitimate reason for a session to look quiet.
    // Answered live from the manager (not captured) so a re-arm or cancel is
    // visible immediately; cleared at shutdown below.
    setWatchdogWakeDueProvider(() => {
      try {
        if (!sessionState.resolved) return false;
        return timerManager.listTimers(sessionState.id).some((t) => t.firesAt <= Date.now());
      } catch {
        return false;
      }
    });
    // A restart converts active timers into passive ones: recovery parks
    // overdue fires in before_agent_start and only an agent_settled flush
    // delivered them, so a recovered wake waited for an unrelated turn to
    // settle (observed: a wake fire recovered after a restart sat 23 minutes
    // until a turn started for entirely different reasons). At session_start
    // the sweep can run itself: recover now, and when the session is idle
    // with parked fires, flush on the next macrotask — no turn, no settle
    // needed. The post-settle flush stays the fallback when the session is
    // busy here, and the send-time onBusy hook re-parks a flush whose
    // macrotask lands in a busy window, so this path is safe by the same
    // machinery, not by luck.
    recoverPersistedTimers(pi, sessionState.id);
    sweepProjectStoresRetention(sessionState.id);
    if (!sessionIsIdle(ctx)) return;
    if (wakeRetryQueue.deferredRecoveredCount() === 0) return;
    setTimeout(() => flushRecoveredFires(pi, lastSeenCtx, sessionState.id), 0);
  });

  // Busy guard: set true on tool_call, false on tool_execution_end.
  //
  // Earlier this guard used TURN_END to reset busy, but that had a bug:
  // a long-running tool followed by a long LLM thinking phase would keep
  // busy=true for the entire turn, even though the actual tool was long
  // done. A 30s timer set just before a slow tool would be stuck waiting
  // for turn_end (which might be minutes away if the LLM is thinking).
  //
  // The correct guard is per-tool-execution:
  // - tool_call (before tool runs) -> busy=true
  // - tool_execution_end (after tool returns) -> busy=false
  // - turn_end -> busy=false (safety net for turns with no tool calls)
  //
  // This is still safe against the post-compaction stack overflow because
  // it blocks whisper injection only during actual tool execution, not
  // during LLM thinking (which can't chain into synchronous re-entry).
  pi.on(TOOL_CALL, (_event: unknown, ctx: unknown) => {
    captureCtx(ctx);
    const p = ensurePoller(ctx);
    p.setBusy(true);
  });
  pi.on(TOOL_EXECUTION_END, (_event: unknown, ctx: unknown) => {
    captureCtx(ctx);
    const p = ensurePoller(ctx);
    p.setBusy(false);
    // Opportunistically fire any expired timers that piled up during the
    // tool execution. This is the primary fire path for timers that
    // expired mid-tool - they don't have to wait for turn_end.
    p.fireExpired();
  });
  pi.on(TURN_END, (_event: unknown, ctx: unknown) => {
    captureCtx(ctx);
    const p = ensurePoller(ctx);
    p.setBusy(false);
    // Backup fire path: catch any expired timers the per-tool path missed
    // (e.g., turns with no tool calls, or edge cases where TOOL_EXECUTION_END
    // didn't fire).
    p.fireExpired();
  });

  // failed-wake retry wiring
  // agent_end carries the run's messages: the LAST assistant message's
  // stopReason === "error" marks a provider/auth failure (401/413/5xx).
  // "aborted" is a deliberate user stop — content is already in history,
  // so it resolves as delivered, not retried.
  pi.on(AGENT_END, (event: unknown, ctx: unknown) => {
    captureCtx(ctx);
    // The errorMessage rides along — a retryable class
    // (transport/timeout/5xx) starts the wake-retry hold so the outcome
    // timeout cannot arm a redelivery while pi-core is still auto-retrying
    // the run.
    const messages =
      (
        event as {
          messages?: Array<{
            role?: string;
            stopReason?: string;
            errorMessage?: string;
            details?: Record<string, unknown>;
          }>;
        }
      )?.messages ?? [];
    // Delivery confirmation (delivered-once invariant): a wake fire whose
    // injected CustomMessage is among the run's messages LANDED, even when
    // the run later failed — the failure belongs to the agent's own work,
    // not to the delivery. Collected for the queue so the failed settle
    // re-arms only fires whose message is absent here.
    const landedTimerIds = new Set<string>();
    for (const m of messages) {
      const details = m?.details;
      if (!details || m.role !== "custom") continue;
      if (details[BRAID_INJECTED] !== true) continue;
      const source = details[BRAID_SOURCE];
      if (typeof source !== "string" || !source.startsWith("timer/")) continue;
      if (typeof details.timerId === "string") landedTimerIds.add(details.timerId);
    }
    let failed = false;
    let errorMessage: string | undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === "assistant") {
        failed = messages[i].stopReason === "error";
        errorMessage = messages[i].errorMessage;
        break;
      }
    }
    wakeRetryQueue.onAgentEnd(failed, errorMessage, landedTimerIds);
  });
  // agent_settled fires in the prompt() finally — AFTER auto-retries,
  // compaction, and queued continuations are done, even for failed runs —
  // so resolving here cannot race a pi-core retry. Idempotent (empty
  // outstanding → no-op), so the prompt-builder fallback listener cannot
  // double-resolve. flushRecoveredFires delivers the recovered persisted
  // fires deferred by recoverPersistedTimers post-settle, where a
  // wake:true fire safely starts its own turn.
  pi.on(AGENT_SETTLED, (_event: unknown, ctx: unknown) => {
    captureCtx(ctx);
    wakeRetryQueue.onAgentSettled();
    flushRecoveredFires(pi, lastSeenCtx, sessionState.id);
    // The session just went idle: a busy-held fire parked during the run gets
    // its one late delivery now, at the settle — not at the next ladder rung.
    flushParkedBusyFires();
  });

  // Clean up polling + clear session timers on shutdown to prevent leaks
  pi.on(SESSION_SHUTDOWN, (_event: unknown, ctx: unknown) => {
    setWatchdogWakeDueProvider(null);
    if (poller) {
      poller.stop();
      poller = null;
    }
    const sid = getSessionId(ctx);
    const cleared = timerManager.clearSession(sid);
    if (cleared > 0) {
      log.info(`[timer] session ${sid} shutdown: cleared ${cleared} timer(s)`);
    }
  });

  log.info("[timer] loaded: timer (set/list/cancel actions)");
}
