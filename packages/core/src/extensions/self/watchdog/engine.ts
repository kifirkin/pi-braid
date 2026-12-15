/**
 * Watchdog Engine — pure liveness/stall state machine.
 *
 * monitor → detect → escalate:
 *   - MONITOR: turn progress (session-start / message_end / agent_start /
 *     agent_end / tool_call hooks → observeX), the keyring LLM feedback feed
 *     (reportFailure/reportSuccess → recordLlmX), and tunnel liveness
 *     transitions (telegram → core hub → subscribeTunnel).
 *   - DETECT: a small matrix, all local and zero-LLM:
 *       1. turn-stall: an active turn with no tool-call AND no turn-complete
 *                        for > stallMult × baseMs since last activity
 *                        (activity = last tool-call or last progress, NOT wall
 *                        clock — quiet by construction while tool-calling).
 *       2. quota-loop: ≥ quotaErrors consecutive quota-class LLM failures
 *                        (rate-limit/balance/auth/key-ring exhaustion) with no
 *                        success. Failures are classified via
 *                        classifyLlmError (lib/errors/llm-error); transient,
 *                        abort, and unknown failures never count — they get a
 *                        separate log-only streak (no escalation from it).
 *       3. tunnel-down: ≥ tunnelFailures consecutive getUpdates failures
 *                        (telegram emits the transition; this engine hosts the
 *                        confirmation gate + escalation).
 *   - ESCALATE: waking whisper (wakeWhisper) + optional 1-line tg signal,
 *     or the quiet whisper when the session's route latch is open
 *     (tgSignal). The FIRST escalation of an open condition always fires
 *     (threshold crossing). Repeats while the condition stays continuously
 *     open are milestone-throttled so one long outage cannot flood the owner
 *     with duplicate barks (outage: dozens of near-identical
 *     barks from concurrent pi processes): quota/tunnel re-warn only when
 *     their failure count crosses one of REWARN_MILESTONES (the ladder
 *     resets on close, so each outage gets its own milestone set), and
 *     turn-stall (no natural counter) falls back to a LONG cooldown
 *     (STALL_REWARN_COOLDOWN_MULT × cooldownMs). The normal cooldown
 *     remains as a second gate — strictly-fewer barks, never more. Tunnel
 *     recovery emits a quiet recovery whisper.
 *
 * Soft backoff: base cadence (baseMs) while clean, hot cadence (hotMs) while at
 * least one issue is open, back to base when all clear.
 *
 * Bounded stall ladder (the actuation half of turn-stall): the predicate keeps
 * its first bark; an episode classifies before it actuates.
 * The classification is a conjunction — the session is streaming, no provider
 * stream activity for streamSilenceMs (wire heartbeat, tracked separately
 * from tool-call silence), the transcript's last event is a tool result or a
 * provider error with no continuation, and no timer/wake is due. The first
 * fire of an episode stays advisory; a later confirmed-dead fire persists a
 * resume marker (pending tool call + partial output) to a durable seat,
 * aborts the dead turn once, pages the owner, and stops the ladder. Without a
 * durable seat the turn is marked unready and surfaced, never killed and
 * forgotten. Counter-less re-warns keep their long cooldown while the episode
 * has not reached a terminal hand-back.
 *
 * Pure + fully injectable (fake timers/now/whispers, no network) so fixture
 * tests drive the whole matrix deterministically. State lives in the factory
 * closure (never a module-level let — src/lib/state/AGENTS.md contract).
 *
 * Owns liveness/stall/escalation only. The heartbeat-scheduler owns cognitive
 * interventions (silence/context/error-accumulation triggers, meta-learning,
 * whisper-batcher) — this engine does NOT re-emit those events.
 */

import { WATCHDOG_ESCALATION_BUDGET_PER_SESSION } from "../../../lib/detection/context-thresholds.js";
import { createQuotaTracker } from "./engine-quota.js";
import { createStallTracker } from "./engine-stall.js";
import {
  DEFAULT_WATCHDOG_CONFIG,
  FINAL_REWARN_MILESTONE,
  REWARN_MILESTONES,
  WATCHDOG_COOLDOWN_MULT,
  type ConditionSink,
  type WatchdogConditionId,
  type WatchdogConfig,
  type WatchdogEngine,
  type WatchdogEngineDeps,
  type WatchdogSnapshot,
} from "./engine-types.js";
import { createTunnelTracker } from "./engine-tunnel.js";
import { createWakeDeliveryTracker } from "./engine-wake-delivery.js";

export type {
  StallClassificationKind,
  StallEpisodeSnapshot,
  StallResumeMarker,
  TunnelStatusSnapshot,
  TunnelTransitionEvent,
  UnknownLlmFailure,
  WatchdogConditionId,
  WatchdogConfig,
  WatchdogEngine,
  WatchdogEngineDeps,
  WatchdogMode,
  WatchdogSnapshot,
  WatchdogTelemetryEntry,
} from "./engine-types.js";
export {
  DEFAULT_WATCHDOG_CONFIG,
  STALL_SERVICE_FIRE,
  WATCHDOG_COOLDOWN_MULT,
  formatWatchdogDuration,
} from "./engine-types.js";

export function createWatchdogEngine(
  config: WatchdogConfig,
  deps: WatchdogEngineDeps,
): WatchdogEngine {
  const {
    now,
    schedule,
    wakeWhisper,
    quietWhisper,
    tgSignal,
    subscribeTunnel,
    getTunnelStatus,
    log = () => {},
  } = deps;

  const cooldownMs = WATCHDOG_COOLDOWN_MULT * config.hotMs;
  // Raw fixture configs may predate the field; resolve once against the default.
  const streamSilenceMs =
    config.streamSilenceMs > 0 ? config.streamSilenceMs : DEFAULT_WATCHDOG_CONFIG.streamSilenceMs;

  let started = false;
  let stopped = false;
  let timerCancel: (() => void) | undefined;
  let disposeTunnel: (() => void) | undefined;
  let nextCheckAt = 0;

  function isEnabled(): boolean {
    return config.mode === "on" && started && !stopped;
  }

  function openConditions(): WatchdogConditionId[] {
    const out: WatchdogConditionId[] = [];
    if (quota.open) out.push("quota-loop");
    if (tunnel.open) out.push("tunnel-down");
    if (wakeDelivery.open) out.push("wake-delivery");
    if (terminalStop.open) out.push("terminal-stop");
    for (const s of stalls.values()) if (s.open) out.push("turn-stall");
    return out;
  }

  function anyOpen(): boolean {
    return openConditions().length > 0;
  }

  /**
   * Fail-open read of the turn-start latch. A broken reader costs the gate,
   * never the escalation: the bark still fires, it just wakes.
   */
  function turnStartBlocked(): boolean {
    try {
      return deps.isTurnStartBlocked?.() === true;
    } catch {
      return false;
    }
  }

  function fireEscalation(text: string, tg: string): void {
    // While the route latch is open a waking bark would spend the very call
    // the gate exists to save. The escalation is not dropped: the same text
    // rides the quiet channel into the session, and the tg line — which costs
    // no provider call — still fires, so the owner keeps the out-of-band
    // signal.
    if (turnStartBlocked()) {
      quietWhisper(text);
    } else {
      wakeWhisper(text);
    }
    try {
      tgSignal?.(tg);
    } catch {
      // optional — never fatal
    }
  }

  /**
   * Milestone edge-detector for repeat re-warns: the highest milestone that
   * `n` has reached (n >= milestone, i.e. crossed from below) but that is
   * still above `lastMilestone` (the highest already fired this episode), or
   * undefined when no new milestone was crossed. The fired high-water mark
   * resets only when the episode latch re-arms (success streak), so a
   * flapping condition keeps its ladder while a genuinely recovered provider
   * gets a fresh one for the next outage.
   */
  function crossedRewarnMilestone(n: number, lastMilestone: number): number | undefined {
    let crossed: number | undefined;
    for (const m of REWARN_MILESTONES) {
      if (n >= m && m > lastMilestone) crossed = m;
    }
    return crossed;
  }

  /**
   * / injection budget gate: past the per-session budget for this
   * condition, only the final milestone (500) still escalates.
   */
  function budgetAllows(sink: ConditionSink, milestone: number): boolean {
    return (
      sink.escalations < WATCHDOG_ESCALATION_BUDGET_PER_SESSION ||
      milestone === FINAL_REWARN_MILESTONE
    );
  }

  const {
    stalls,
    classifyStall,
    streamSilentForMs,
    evaluateStalls,
    observeSessionStart,
    observeProgress,
    observeToolCall,
    observeStreamActivity,
    observeToolResult,
    observeTranscriptError,
    observeTurnStart,
    observeTurnComplete,
  } = createStallTracker(config, deps, { fireEscalation, cooldownMs, streamSilenceMs });

  const {
    quota,
    terminalStop,
    evaluateQuota,
    recordLlmFailure,
    recordLlmSuccess,
    getQuotaConsecutive,
    getTerminalConsecutive,
    unknownFailures,
  } = createQuotaTracker(config, deps, {
    isEnabled,
    fireEscalation,
    budgetAllows,
    crossedRewarnMilestone,
    cooldownMs,
  });

  const { wakeDelivery, recordWakeOutcomeTimeout, recordWakeUndelivered, recordWakeDelivered } =
    createWakeDeliveryTracker(deps, { isEnabled, fireEscalation });

  const { tunnel, evaluateTunnel, handleTunnelEvent } = createTunnelTracker(config, deps, {
    fireEscalation,
    budgetAllows,
    crossedRewarnMilestone,
    cooldownMs,
    scheduleNextCheck: () => scheduleNextCheck(),
  });

  // Detect pass

  // Standalone closure (no `this`) so both the object's check() method and
  // the scheduled timer call it, and any code path (check, tunnel push) can
  // re-cadence immediately after a condition opens.
  const performCheck = (): void => {
    if (!isEnabled()) return;
    evaluateQuota();
    evaluateTunnel();
    evaluateStalls();
    scheduleNextCheck();
    emitTelemetryLine();
  };

  /**
   * Hook 2: one cheap scalar telemetry line per detect pass so idle
   * processes are covered on the watchdog's wall-clock cadence (the OOM
   * overnight window had idle processes too). No ctx here — the wired
   * emitter (watchdog/index.ts) enriches with sessionId/session size/
   * health mode. Optional dep keeps fixture tests hermetic.
   */
  function emitTelemetryLine(): void {
    if (!deps.telemetryEmit) return;
    try {
      const mem = process.memoryUsage();
      deps.telemetryEmit({
        ts: now(),
        source: "watchdog",
        rssBytes: mem.rss,
        heapUsed: mem.heapUsed,
        cadence: anyOpen() ? "hot" : "base",
        openConditions: openConditions().join(",").slice(0, 120),
        quotaConsecutive: getQuotaConsecutive(),
        tunnelStatus: tunnel.status,
        tunnelFailures: tunnel.failures,
        stalledCount: [...stalls.values()].filter((s) => s.open).length,
        nextCheckInMs: Math.max(0, nextCheckAt - now()),
      });
    } catch {
      // telemetry never fatal
    }
  }

  /** Soft backoff: hot while ≥1 issue is open, base when clean. */
  const scheduleNextCheck = (): void => {
    const cadence = anyOpen() ? "hot" : "base";
    const intervalMs = cadence === "hot" ? config.hotMs : config.baseMs;
    nextCheckAt = now() + intervalMs;
    if (timerCancel) timerCancel();
    timerCancel = schedule(() => performCheck(), intervalMs);
  };

  // Public surface

  return {
    start() {
      if (started) return;
      if (config.mode !== "on") {
        log("info", "watchdog engine disabled (broker.watchdog.mode != on)");
        return;
      }
      started = true;
      stopped = false;
      // Prime the tunnel state from the shared hub so a down event emitted
      // before subscription is not lost.
      const snap = getTunnelStatus?.();
      if (snap) {
        tunnel.status = snap.status;
        tunnel.failures = snap.failures;
      }
      if (subscribeTunnel) {
        disposeTunnel = subscribeTunnel(handleTunnelEvent);
      }
      scheduleNextCheck();
      log(
        "info",
        `watchdog engine started (${config.mode}, base ${config.baseMs}ms, hot ${config.hotMs}ms)`,
      );
    },

    stop() {
      stopped = true;
      if (timerCancel) timerCancel();
      timerCancel = undefined;
      if (disposeTunnel) disposeTunnel();
      disposeTunnel = undefined;
      log("info", "watchdog engine stopped");
    },

    observeSessionStart,
    observeProgress,
    observeToolCall,
    observeStreamActivity,
    observeToolResult,
    observeTranscriptError,
    observeTurnStart,
    observeTurnComplete,

    check() {
      performCheck();
    },

    recordLlmFailure,
    recordLlmSuccess,

    recordWakeOutcomeTimeout,
    recordWakeUndelivered,
    recordWakeDelivered,

    getSnapshot(): WatchdogSnapshot {
      return {
        enabled: isEnabled(),
        cadence: anyOpen() ? "hot" : "base",
        openConditions: openConditions(),
        quotaConsecutive: getQuotaConsecutive(),
        tunnel: { status: tunnel.status, failures: tunnel.failures },
        stalledSessions: [...stalls.values()].filter((s) => s.open).map((s) => s.key),
        stallEpisodes: [...stalls.values()]
          .filter((s) => s.open || s.episodeEnded)
          .map((s) => ({
            key: s.key,
            open: s.open,
            classification: classifyStall(s),
            streamSilentForMs: streamSilentForMs(s),
            transcriptTerminal: s.transcriptTerminal,
            fires: s.fires,
            remediated: s.remediated,
            ended: s.episodeEnded,
          })),
        nextCheckAt,
        unknownFailures: unknownFailures.map((r) => ({ ...r })),
        terminalConsecutive: getTerminalConsecutive(),
      };
    },
  };
}
