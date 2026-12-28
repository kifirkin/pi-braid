/**
 * Heartbeat Scheduler - proactive cognitive scheduling based on paper 2604.14178.
 *
 * Triggers interventions before problems arise: silence, context overflow, error accumulation.
 * This file is the extension entry point: it registers the pi event handlers.
 * Logic is decomposed into sub-modules:
 *   - types.ts Type definitions
 *   - state.ts State management and configuration
 *   - policies.ts Default policies (verification, context monitor)
 *   - meta-learning.ts Adaptive tick interval adjustment
 *   - tick.ts Heartbeat tick engine
 *   - delayed-whisper.ts Delayed whisper buffer and SOP formatting
 *   - turn-context.ts Turn prompt and user-text capture helpers
 *   - outcome-episode.ts agent_end outcome episode handler
 *   - sop-suggestions.ts turn_start SOP suggestion injection
 *   - modules/ Individual cognitive modules (recaller, reflection-consolidator,
 *     context-hygiene, evolver, ...). `dreamerModule` is the test-facing alias
 *     re-exported below, not a module file.
 */

import { classifyToolOutcome, toolOutcomeText } from "../../../lib/detection/tool-outcome.js";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  createPolicyEngine,
  getBeliefStore,
  cleanupSession,
  type PolicyContext,
} from "../../../lib/store/belief-store.js";
import { createLogger } from "../../../lib/core/logger.js";
import {
  registerSessionStartHandler,
  SessionPhase,
} from "../../../lib/state/session-start-queue.js";
import { getExtensionState, getSessionIdSafe } from "../../../lib/state/extension-state.js";
import { sendTrackedMessage } from "../../../lib/utils/injection-tracker.js";
import { fenceMemoryContext } from "../../../lib/utils/memory-fence.js";
import { eventBus } from "../../../lib/events/event-bus.js";
import { trackSuggestionFeedback } from "../../../lib/utils/sop-suggestion.js";
import {
  noteAssistantMessageEnd,
  getSelfStateSample,
} from "../../../lib/telemetry/context-heartbeat.js";
import { retrieveEpisodes } from "../../memory/three-memory-stores/index.js";
import { pushBounded } from "../../../lib/utils/bounded.js";
import { getMemoryState, DEFAULT_CONFIG, getState } from "./state.js";
import { getAdaptiveInterval } from "./meta-learning.js";
import {
  createDefaultPolicies,
  isVerificationToolCall,
  WEB_TOOLS,
  CODE_TOOLS,
} from "./policies.js";
import type { CognitiveModule, PolicyEngine } from "./types.js";
import type { WhisperFamily } from "./whisper-batcher.js";
import { recallerModule } from "./modules/recaller.js";
import { reflectionConsolidatorModule } from "./modules/reflection-consolidator.js";
import { contextHygieneModule } from "./modules/context-hygiene.js";
import { measurementModule } from "./modules/measurement.js";
import { budgetModule } from "./modules/budget.js";
import { evolverModule } from "./modules/evolver.js";
import { behavioralDriftModule } from "./modules/behavioral-drift.js";
import {
  bufferHeartbeatWhisper,
  clearDelayedWhispers,
  flushDelayedWhispers,
  formatSOPForWhisper,
  sendSopCoachWhisper,
} from "./delayed-whisper.js";
import { getTurnStartPrompt, messageText } from "./turn-context.js";
import { tick } from "./tick.js";
import { handleAgentEnd } from "./outcome-episode.js";
import { injectRelevantSopSuggestions } from "./sop-suggestions.js";
import {
  TURN_END,
  TOOL_CALL,
  SESSION_SHUTDOWN,
  MESSAGE_END,
  AGENT_END,
} from "../../../lib/core/event-names.js";

export { reflectionConsolidatorModule as dreamerModule };
export {
  bufferHeartbeatWhisper,
  flushDelayedWhispers,
  formatSOPForWhisper,
  sendSopCoachWhisper,
} from "./delayed-whisper.js";

const log = createLogger("heartbeat");

/**
 * Tool names kept between ticks. A tick normally sees a handful; the cap is
 * a backstop for a run that issues hundreds of calls without a turn
 * boundary, and it drops the oldest so the window stays a window.
 */
const MAX_TOOL_CALLS_PER_TICK = 32;

export default function heartbeatExtension(pi: ExtensionAPI) {
  const config = { ...DEFAULT_CONFIG };

  // Register built-in modules. Timer reminders are not a module: the timer
  // extension's own wake/reminder delivery (timer/index.ts) is the
  // canonical path — one timer fire, one whisper.
  const builtInModules: CognitiveModule[] = [
    recallerModule,
    reflectionConsolidatorModule,
    contextHygieneModule,
    measurementModule,
    evolverModule,
    budgetModule,
    behavioralDriftModule,
  ];

  // Event: turn_end

  pi.on(TURN_END, async (event: any, ctx: ExtensionContext) => {
    const state = getState(ctx);
    if (!state.enabled || !config.enabled) return;

    state.turnCount++;

    eventBus.emit({
      type: "turn_complete",
      turn: state.turnCount,
      duration: Date.now(),
    });

    const interval = getAdaptiveInterval(state);
    if (state.turnCount % interval !== 0) return;

    // The tick arms the usage-driven auto compaction on its own cadence. The
    // arm only queues; the queue drains at settle (or the 0.90W backstop).
    tick(pi, state, config, ctx);
  });

  // Event: before_agent_start - flush delayed whispers
  // Deliver buffered heartbeat whispers as part of the turn context,
  // not as standalone messages between turns. This prevents the
  // conversational adjacency confusion where the agent treats a
  // between-turn whisper as user input.
  pi.on("before_agent_start", (event: unknown, ctx: ExtensionContext) => {
    const sid = getSessionIdSafe(ctx) ?? "anonymous";
    // turn_start carries no user text (TurnStartEvent = type/turnIndex/timestamp),
    // so capture the run's prompt here - the last point pi exposes it before
    // turn 0. A failed capture leaves the slot untouched: empty on the session's
    // first capture, so the branch fallback takes over; otherwise the previous
    // capture stands.
    const prompt = (event as { prompt?: unknown } | undefined)?.prompt;
    if (typeof prompt === "string" && prompt.length > 0) {
      getTurnStartPrompt(ctx).prompt = prompt;
      getState(ctx).recentUserText = prompt;
    }
    // The sample is taken here, at delivery: the self-state line and the
    // context family's arm are both rendered from it, so one delivery never
    // prints two ages of one fact. Sampling never throws; missing telemetry
    // renders "n/a".
    flushDelayedWhispers(sid, pi, getSelfStateSample(ctx));
  });

  // Event: tool_call

  pi.on(TOOL_CALL, async (event: any, ctx: ExtensionContext) => {
    const state = getState(ctx);

    try {
      const toolName = event?.toolName as string;
      if (toolName) trackSuggestionFeedback(ctx, toolName);
    } catch {
      // Suggestion telemetry is observational — a malformed event must not
      // break the tool-execution pipeline it observes.
    }

    // Meta-learning signal detection
    if (state.metaLearning.pendingSignals.size > 0) {
      state.metaLearning.postActivationToolCount++;
    }

    state.metaLearning.toolTracking.totalToolsUsed++;
    state.metaLearning.toolTracking.lastToolCallTurn = state.policyTurnCount;

    const toolName = event?.toolName as string;
    if (!toolName) return;

    pushBounded(
      (state.metaLearning.toolTracking.callsSinceLastTick ??= []),
      toolName,
      MAX_TOOL_CALLS_PER_TICK,
    );

    // Verification activity is a name set plus bash by its command shape:
    // a search or diff run through bash is the same activity the hint is
    // about, and counting every bash call (edits, builds) would silence it.
    if (isVerificationToolCall(toolName, event?.input)) {
      state.metaLearning.toolTracking.verificationCount++;
      state.metaLearning.toolTracking.lastVerificationTurn = state.policyTurnCount;
    }
    if (WEB_TOOLS.has(toolName)) {
      state.metaLearning.toolTracking.lastWebFetchTurn = state.policyTurnCount;
    }
    if (CODE_TOOLS.has(toolName)) {
      state.metaLearning.toolTracking.lastCodeExecutionTurn = state.policyTurnCount;
    }

    const sessionId = getSessionIdSafe(ctx) ?? ctx.cwd ?? String(process.pid);
    const store = getBeliefStore(sessionId);
    if (store) {
      store.add({
        id: `tool-${toolName}-${Date.now()}`,
        content: `Tool ${toolName} executed at turn ${state.policyTurnCount}`,
        source: "observation",
        confidence: 0.9,
        timestamp: Date.now(),
        tags: ["tool", toolName],
      });
    }
  });

  // Event: message_end - assistant tps telemetry feed
  // Duration = now - message.timestamp
  // (stream-start proxy), usage.input/output from the final assistant
  // message. Feeds tokensPerSec + the real token metrics in tick().
  // No LLM calls, no whispering — pure observation.
  pi.on(MESSAGE_END, (event: any, ctx: ExtensionContext) => {
    try {
      noteAssistantMessageEnd(ctx, event?.message);
    } catch {
      // telemetry never fatal
    }
    // A user message is the freshest task statement the scheduler can see.
    // Capture it here so the tick's module context carries the words the
    // agent was actually given, not a summary of the scheduler's counters.
    try {
      const message = event?.message;
      if (message?.role === "user") {
        const text = messageText(message.content);
        if (text.length > 0) getState(ctx).recentUserText = text;
      }
    } catch {
      // task capture never fatal
    }
  });

  // Event: tool_result - collect tool success/failure for trajectory enrichment
  pi.on("tool_result", (event: any, ctx: ExtensionContext) => {
    const state = getState(ctx);
    const toolName = event?.toolName as string;
    if (!toolName) return;

    const outcome = classifyToolOutcome({
      toolName,
      isError: Boolean(event?.isError),
      structuredContent: event?.structuredContent ?? event?.result?.structuredContent,
      details: event?.details ?? event?.result?.details,
      text: toolOutcomeText(event?.content ?? event?.result?.content),
    });
    // Track raw tool success for SOP/episode extraction, plus systemFailure
    // separately so degradation metrics never confuse grep exit 1 or a
    // failing test command with a runtime crash.
    const success = !event?.isError;
    const tt = state.metaLearning.toolTracking;
    tt.systemToolCalls = (tt.systemToolCalls ?? 0) + 1;
    if (outcome === "tool_system_error") tt.systemErrorCount = (tt.systemErrorCount ?? 0) + 1;
    const traj = tt.trajectory ?? [];
    tt.trajectory = traj;
    traj.push({
      toolName,
      success,
      systemFailure: outcome === "tool_system_error",
      turn: state.policyTurnCount,
    });

    // Cap trajectory length
    if (traj.length > 200) {
      tt.trajectory = traj.slice(-100);
    }
  });

  // Event: session_start
  registerSessionStartHandler(
    pi,
    SessionPhase.MemoryState,
    async (_event: any, ctx: ExtensionContext) => {
      const state = getState(ctx);

      for (const module of builtInModules) {
        if (!state.modules.has(module.name)) {
          state.modules.set(module.name, {
            module,
            enabled: true,
            activations: 0,
            lastActivated: 0,
            effectiveness: 0.5,
          });
          log.info(`Registered module "${module.name}"`);
        }
      }

      const sessionId = getSessionIdSafe(ctx) ?? ctx.cwd ?? String(process.pid);
      const engine = createPolicyEngine(sessionId);
      state.policyTurnCount = 0;
      state.policyEngineReady = true;

      const onSignal = (type: string, _data: Record<string, unknown>) => {
        state.activationHistory.push({
          tick: state.stats.totalTicks,
          moduleName: type,
          timestamp: Date.now(),
          reason: "policy",
        });
      };

      const defaultPolicies = createDefaultPolicies(
        () => state.metaLearning.toolTracking,
        onSignal,
        // Policy engine whisper uses the proper sendTrackedMessage channel
        // (honors flood cap and injection tracking) instead of ctx.whisper.
        // The per-tick aggregation (whisperBuffer) is for module whispers;
        // policy whispers are signal-triggered and fire independently of the
        // tick.
        //
        // Policy whispers are buffered and delivered on the next
        // before_agent_start instead of immediately, preventing
        // conversational adjacency confusion (the agent treating a
        // between-turn whisper as user input). The auto-finalize callback
        // (below) still delivers immediately because it uses
        // deliverAs:"steer" and is time-critical (at ≥90% context the
        // whisper may never get a next turn — steer it into the current run).
        (msg: string, family?: WhisperFamily) => {
          const sid = getSessionIdSafe(ctx) ?? "anonymous";
          bufferHeartbeatWhisper(sid, msg, "medium", "heartbeat/policy", family);
        },
        (msg: string) => {
          sendTrackedMessage(
            pi,
            {
              customType: "heartbeat",
              content: [{ type: "text" as const, text: msg }],
              display: true,
            },
            { delivery: "live", deliverAs: "steer" },
            { type: "heartbeat", source: "heartbeat/auto-finalize" },
          );
        },
      );
      for (const policy of defaultPolicies) {
        engine.register(policy);
      }
      log.info(
        `Policy engine initialized with ${defaultPolicies.length} default policies (tool tracking active)`,
      );

      // Activate policy engine wrapper
      activatePolicyEngine(engine, state, ctx);

      // SOP Retrieval + Coach Decision
      try {
        const memState = getMemoryState(ctx);
        if (memState) {
          const project = ctx.cwd ?? "unknown";
          const episodes = retrieveEpisodes(memState, project, 3, project);
          if (episodes && episodes.length > 0) {
            const topEpisode = episodes[0];
            if (topEpisode.similarity > 0.3) {
              // Recalled episode SOPs are fenced non-user context.
              const sopSummary = fenceMemoryContext(formatSOPForWhisper(topEpisode));
              // Deliver via the tracked channel so the whisper actually
              // fires (ctx.whisper is a type-only augmentation, no runtime
              // implementation) and carries the [braid-whisper - heartbeat]
              // envelope.
              sendSopCoachWhisper(pi, sopSummary);
              log.info(`Coach: Whispered SOP from past episode ${topEpisode.id}`);
            }
          }
        }
      } catch (err) {
        log.debug(`SOP retrieval skipped: ${(err as Error).message}`);
      }
    },
  );

  // Event: turn_start - inject relevant SOPs from past episodes

  pi.on("turn_start", async (_event: any, ctx: ExtensionContext) => {
    await injectRelevantSopSuggestions(pi, ctx);
  });

  // Event: agent_end

  pi.on(AGENT_END, handleAgentEnd);

  // Event: session_shutdown

  pi.on(SESSION_SHUTDOWN, async (_event: any, ctx: ExtensionContext) => {
    // CleanupSession must target the SAME key the BeliefStore was
    // created under (getSessionIdSafe at session_start), not just ctx.cwd —
    // passing only ctx.cwd leaked the per-session store in the process-global
    // stores/engines Maps whenever the key was a real session id. Delete
    // both candidate keys defensively.
    const shutdownSid = getSessionIdSafe(ctx);
    if (shutdownSid && shutdownSid !== "?") cleanupSession(shutdownSid);
    cleanupSession(ctx.cwd);
    const sid = getSessionIdSafe(ctx) ?? "anonymous";
    clearDelayedWhispers(sid);
    // Abort any in-flight heartbeat LLM calls (ESC for background tasks)
    const abortCtl = getExtensionState<{ controller: AbortController | null }>(
      ctx,
      "heartbeat-abort",
      () => ({ controller: null }),
    );
    if (abortCtl.controller) {
      abortCtl.controller.abort();
      abortCtl.controller = null;
    }
    log.info("Heartbeat scheduler shutting down");
  });

  // Policy Engine Activation

  function activatePolicyEngine(
    engine: PolicyEngine,
    state: import("./types.js").HeartbeatState,
    _ctx: ExtensionContext,
  ): void {
    const originalEvaluate = engine.evaluate.bind(engine);
    engine.evaluate = async (context: PolicyContext) => {
      const fired = await originalEvaluate(context);
      if (fired.length > 0) {
        for (const policy of fired) {
          state.policyLastFire.set(policy.id, state.policyTurnCount);
        }
      }
      return fired;
    };
    log.info("[heartbeat] Policy engine activated - cognitive modules will fire on turns");
  }
}
