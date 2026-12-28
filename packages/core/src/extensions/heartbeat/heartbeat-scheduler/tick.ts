/**
 * Heartbeat Scheduler - tick engine.
 *
 * Runs one heartbeat tick: telemetry collection, degradation feed, RSS and
 * compaction advisories, policy evaluation, module activation, auto-checkpoint
 * and the final whisper flush.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../lib/core/logger.js";
import { getExtensionState } from "../../../lib/state/extension-state.js";
import { eventBus } from "../../../lib/events/event-bus.js";
import {
  getRssGrowthWhisperShown,
  markRssGrowthWhisperShown,
} from "../../../lib/state/global-state.js";
import { processConsolidationTick } from "../../../lib/events/consolidation-channel.js";
import { heartbeatCheckpointTick } from "../../../lib/state/state-checkpoint.js";
import { getSessionHealth } from "../../enforcement/session-health.js";
import {
  isDegraded,
  recordTurnMetrics,
  captureSystemMetrics,
} from "../../../lib/detection/degradation-detector.js";
import { collectAndEmitContextHeartbeat } from "../../../lib/telemetry/context-heartbeat.js";
import { getSessionIdSafe } from "../../../lib/state/extension-state.js";
import { getPolicyEngine, type PolicyContext } from "../../../lib/store/belief-store.js";
import {
  formatPendingCompactionsLine,
  maybeArmAutoCompaction,
} from "../../memory/context-manager/handlers/tools/context-compress.js";
import { RSS_RING_CAP } from "../../../lib/telemetry/rss-telemetry.js";
import type { CognitiveModule, ModuleContext } from "./types.js";
import { updateMetaLearning } from "./meta-learning.js";
import { bufferHeartbeatWhisper } from "./delayed-whisper.js";
import { buildSelfStateLine, flushWhisperBuffer } from "./whisper-batcher.js";
import { getSelfStateSample } from "../../../lib/telemetry/context-heartbeat.js";
import { getTurnStartPrompt, newestUserText } from "./turn-context.js";

const log = createLogger("heartbeat");

// Tick Engine

export function tick(
  pi: ExtensionAPI,
  state: import("./types.js").HeartbeatState,
  config: import("./types.js").HeartbeatConfig,
  ctx: ExtensionContext,
): void {
  state.stats.totalTicks++;

  // Real telemetry: collect live context/RSS/session metrics, append the
  // JSONL heartbeat line, and feed recordTurnMetrics real values (not
  // placeholder constants). Sink failures are non-fatal inside the
  // telemetry module; the degradation feed below tolerates unavailable
  // samples (zeros).
  const telemetry = collectAndEmitContextHeartbeat(ctx, {
    turnNumber: state.turnCount,
    healthMode: getSessionHealth(ctx).mode,
    source: "heartbeat",
  });

  // Degradation feed uses system errors (not expected shell exit codes) and
  // session-cumulative counters so window deltas stay exact after trajectory cap.
  const trajectory = state.metaLearning.toolTracking.trajectory ?? [];
  const isSysFail = (t: { systemFailure?: boolean; success: boolean }) =>
    typeof t.systemFailure === "boolean" ? t.systemFailure : !t.success;
  const trajectoryErrors = trajectory.reduce((n, t) => n + (isSysFail(t) ? 1 : 0), 0);
  let trailingErrors = 0;
  for (let i = trajectory.length - 1; i >= 0; i--) {
    if (!isSysFail(trajectory[i])) break;
    trailingErrors++;
  }
  const tracking = state.metaLearning.toolTracking;
  const useCumulative =
    typeof tracking.systemToolCalls === "number" && tracking.systemToolCalls > 0;
  const toolCalls = useCumulative ? (tracking.systemToolCalls as number) : tracking.totalToolsUsed;
  const errors = useCumulative ? (tracking.systemErrorCount ?? 0) : trajectoryErrors;

  recordTurnMetrics(ctx, {
    turnNumber: state.turnCount,
    avgTurnDurationMs: telemetry.lastAssistantDurationMs ?? 0,
    inputTokens: telemetry.inputTokens,
    outputTokens: telemetry.outputTokens,
    toolCalls,
    errors,
    errorRate: toolCalls > 0 ? errors / toolCalls : 0,
    toolSuccessRate: toolCalls > 0 ? ((toolCalls - errors) / toolCalls) * 100 : 100,
    consecutiveErrors: trailingErrors,
    tokenUsage: { input: telemetry.inputTokens, output: telemetry.outputTokens },
    memoryUsagePercent: captureSystemMetrics().memoryUsagePercent,
  });

  // sustained RSS growth advisory (ONE per boot, no spam)
  // The ring + baseline + verdict come from the telemetry module above. A
  // FULL 24-sample ring sitting entirely above 2x the boot baseline is the
  // accumulator-growth signature; the latch (process-global, global-state.ts)
  // guarantees at most one advisory per boot. Advisory: buffered heartbeat
  // message, never a wake.
  if (telemetry.rssSustainedGrowth && !getRssGrowthWhisperShown()) {
    markRssGrowthWhisperShown();
    const baseMb = ((telemetry.rssBaselineBytes ?? 0) / 1048576).toFixed(0);
    const curBytes = telemetry.rssRing[telemetry.rssRing.length - 1] ?? 0;
    const curMb = (curBytes / 1048576).toFixed(0);
    const sid0 = getSessionIdSafe(ctx) ?? "anonymous";
    bufferHeartbeatWhisper(
      sid0,
      `[memory] Sustained RSS growth: ${curMb}MB now vs ${baseMb}MB boot baseline ` +
        `(>2x across ${RSS_RING_CAP} heartbeat samples). Unbounded in-memory accumulator ` +
        `likely — investigate (context_inspect, /logs) before the next OOM. ` +
        `This advisory fires once per boot.`,
      "medium",
      "heartbeat/rss-growth",
    );
    log.warn(
      `[heartbeat] RSS sustained-growth advisory fired: ${(curBytes / 1048576).toFixed(0)}MB vs ${baseMb}MB baseline (${RSS_RING_CAP}-sample ring)`,
    );
  }

  // armed-compaction visibility + usage-driven auto-arm
  // A compaction armed by context_compress fires at the next turn boundary
  // (turn_end) or at run settle. While it sits armed, live usage reads
  // pre-compaction state — the pending state must stay visible in every
  // heartbeat summary until it lands (a once-per-tier advisory went quiet
  // exactly while nothing was landing), and usage sustained above the
  // configured threshold must arm relief on its own: same pending queue,
  // same boundary discipline (arming only queues; the compact still fires at
  // a safe boundary, never mid-run). Best-effort: neither surface may break
  // the tick.
  try {
    const pendingLine = formatPendingCompactionsLine(ctx);
    if (pendingLine) {
      bufferHeartbeatWhisper(
        getSessionIdSafe(ctx) ?? "anonymous",
        pendingLine,
        "high",
        "heartbeat/pending-compaction",
      );
    }
  } catch (err) {
    log.warn(`[heartbeat] pending-compaction advisory failed: ${err}`);
  }
  try {
    maybeArmAutoCompaction(pi, ctx);
  } catch (err) {
    log.warn(`[heartbeat] context auto-arm check failed: ${err}`);
  }

  try {
    eventBus.emit({
      type: "heartbeat_tick",
      turn: state.turnCount,
      tickCount: state.stats.totalTicks,
      timestamp: Date.now(),
    });
  } catch (err) {
    log.warn(`[heartbeat] Could not emit tick event: ${err}`);
  }

  state.policyTurnCount++;

  updateMetaLearning(state);

  // Evaluate policies on each tick
  if (state.policyEngineReady) {
    const sessionId = getSessionIdSafe(ctx) ?? ctx.cwd ?? String(process.pid);
    const engine = getPolicyEngine(sessionId);
    if (engine) {
      const policyCtx: PolicyContext = {
        sessionId,
        turnNumber: state.policyTurnCount,
        toolStats: new Map(),
        cwd: ctx.cwd ?? ".",
        getContextUsage: () => ctx.getContextUsage(),
      };
      engine
        .evaluate(policyCtx)
        .then((fired) => {
          if (fired.length > 0) {
            log.info(`Policies fired: ${fired.map((p) => p.id).join(", ")}`);
          }
        })
        .catch((err) => {
          log.error("Policy evaluation error:", err);
        });
    }
  }

  // Build module context from heartbeat state. Modules call context.whisper()
  // (not ctx.whisper?.()) to honor the flood cap: the whisperBuffer collects
  // all module whispers; the tick handler flushes them via sendTrackedMessage.
  const whisperBuffer: Array<{ message: string; priority: string }> = [];

  // Per-tick AbortController for ESC propagation
  // Create a fresh AbortController for this tick; modules receive it
  // as context.abortSignal for cancellation-aware calls. On
  // session_shutdown, the controller is aborted, cancelling any
  // in-flight call instead of letting it run for its full timeout
  // (10m default) after the session ends.
  const tickController = new AbortController();
  // The window is the calls this tick is the first to see. Modules read it
  // during the activation pass below, then the next tick starts empty.
  const callsSinceLastTick = (state.metaLearning.toolTracking.callsSinceLastTick ??= []);
  const toolCallsSinceLastTick = callsSinceLastTick.slice();
  callsSinceLastTick.length = 0;
  const recentUserText =
    state.recentUserText || getTurnStartPrompt(ctx).prompt || newestUserText(ctx);
  const abortState = getExtensionState<{ controller: AbortController | null }>(
    ctx,
    "heartbeat-abort",
    () => ({ controller: null }),
  );
  abortState.controller = tickController;

  const moduleContext: ModuleContext = {
    ctx,
    abortSignal: tickController.signal,
    turnCount: state.turnCount,
    lastActivation: state.lastActivation,
    sessionAge: state.turnCount,
    toolCallsSinceLastTick,
    recentUserText,
    totalToolCalls: state.metaLearning.toolTracking.totalToolsUsed,
    silentTurns:
      state.stats.totalTicks > 0
        ? Math.max(
            0,
            state.stats.totalTicks - (state.metaLearning.toolTracking.lastToolCallTurn || 0),
          )
        : 0,
    metadata: {
      toolFailures:
        state.metaLearning.toolTracking.totalToolsUsed > 10
          ? Math.max(0, Math.floor(state.metaLearning.toolTracking.totalToolsUsed * 0.15))
          : 0,
      decompositionDepth: 0,
    },
    whisper: (msg, opts) => {
      whisperBuffer.push({ message: msg, priority: opts?.priority ?? "low" });
    },
  };

  // Evaluate which modules should activate
  const candidates: Array<{ module: CognitiveModule; priority: number; reg: any }> = [];

  for (const [, reg] of state.modules) {
    if (!reg.enabled) continue;
    try {
      if (reg.module.shouldActivate(moduleContext)) {
        candidates.push({ module: reg.module, priority: reg.module.priority, reg });
      }
    } catch (err) {
      log.error(`Module "${reg.module.name}" shouldActivate error:`, err);
    }
  }

  // Whisper batching: moduleContext.whisper() is the API modules call; it
  // pushes to whisperBuffer (declared above) instead of mutating ctx.
  // Modules that still call ctx.whisper directly bypass the per-source flood
  // cap; future module migrations should adopt context.whisper().

  candidates
    .sort((a, b) => b.priority - a.priority)
    .slice(0, config.maxActivationsPerTick)
    .forEach(async ({ module, reg }) => {
      try {
        await module.activate(moduleContext);
        reg.activations++;
        reg.lastActivated = state.turnCount;
        state.lastActivation.set(module.name, state.turnCount);
        state.stats.totalActivations++;
        state.stats.activationsByModule[module.name] =
          (state.stats.activationsByModule[module.name] ?? 0) + 1;

        state.activationHistory.push({
          tick: state.stats.totalTicks,
          moduleName: module.name,
          timestamp: Date.now(),
          reason: "heartbeat",
        });

        if (state.activationHistory.length > 100) {
          state.activationHistory.shift();
        }

        state.metaLearning.pendingSignals.set(module.name, state.turnCount);
        state.metaLearning.activationSignalWindow.set(module.name, state.turnCount);

        log.info(`Activated module "${module.name}" (priority ${module.priority.toFixed(1)})`);
      } catch (err) {
        log.error(`Module "${module.name}" activate error:`, err);
      }
    });

  // Auto-checkpoint + auto-rollback
  const sessionId = getSessionIdSafe(ctx) ?? ctx.cwd ?? String(process.pid);

  // Consolidation Channel - fire-and-forget
  processConsolidationTick(ctx).catch((err) => {
    log.error("Consolidation tick error:", err);
  });

  heartbeatCheckpointTick(ctx, state.turnCount, sessionId, isDegraded(ctx))
    .then((result) => {
      if (result.checkpointCreated) {
        log.info(`Auto-checkpoint created at turn ${state.turnCount}`);
      }
      if (result.rollbackPerformed) {
        log.warn(`Auto-rollback performed: ${result.message}`);
        whisperBuffer.push({
          message: `Auto-rollback: ${result.message}`,
          priority: "high",
        });
      }
      if (result.rollbackSuppressed) {
        // Test-debug guard: destructive rollback withheld on a
        // test-runner-dominated error burst. Advice stays, action withheld —
        // the agent hears the degradation signal without a conversation rewind.
        log.warn(`Auto-rollback suppressed (test-debug loop): ${result.message}`);
        whisperBuffer.push({
          message:
            `Degradation detected but the recent error burst is test-runner dominated — ` +
            `auto-rollback withheld (failing tests are expected in TDD/gate triage). ` +
            `If this is NOT an intentional test loop, run health_maintenance(action="check").`,
          priority: "medium",
        });
      }
    })
    .catch((err) => {
      log.error("Checkpoint tick error:", err);
    })
    .finally(() => {
      // Flush via the proper tracked channel: the buffer is collected by
      // moduleContext.whisper(). Modules that still call ctx.whisper directly
      // (not yet migrated) go through the original sendTrackedMessage channel
      // so they still get batched + flood-capped.
      const sendFn = (msg: string, opts?: { category?: string; priority?: string }) => {
        const sid = getSessionIdSafe(ctx) ?? "anonymous";
        bufferHeartbeatWhisper(sid, msg, opts?.priority ?? "low", "heartbeat/whisper-batcher");
      };
      // Self-state (Refine-2): the tick summary carries the self-state
      // line (fresh telemetry was collected at the top of this tick).
      flushWhisperBuffer(whisperBuffer, sendFn, buildSelfStateLine(getSelfStateSample(ctx)));
    });
}
