/**
 * Types for the Heartbeat Scheduler extension.
 *
 * Heartbeat Scheduler - proactive cognitive scheduling based on paper 2604.14178.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Episode } from "../../../lib/types/episode-types.js";
import type { HeuristicRule } from "../../memory/three-memory-stores/index.js";
import type { RecallDedupeState } from "../../../lib/memory/recall-dedupe.js";

export interface MemoryStoresState {
  episodes: Episode[];
  heuristics: HeuristicRule[];
  toolStats: Map<string, any>;
  currentSessionTools: string[];
  sessionStartTime: number;
  lastSkillType: string;
  skillTransitionCount: number;
  recentErrors: string[];
  currentSessionId: string;
  lastRecallTime: number;
  lastSemanticRecallHashes: string[];
  lastEpisodeRecallSignature: string;
  recallDedupe?: RecallDedupeState;
  assistantTurns?: number;
  lastSemanticRecallTime: number;
}

export interface CognitiveModule {
  name: string;
  description: string;
  priority: number;
  shouldActivate(context: ModuleContext): boolean;
  activate(context: ModuleContext): Promise<void>;
}

export interface ModuleContext {
  ctx: ExtensionContext;
  turnCount: number;
  lastActivation: Map<string, number>;
  sessionAge: number;
  /**
   * Tool names observed since the previous heartbeat tick, oldest first.
   * A module that needs the call's arguments reads the trajectory; this
   * window is the cheap name-only view the tick can hand out without
   * copying inputs into every activation.
   */
  toolCallsSinceLastTick: string[];
  /**
   * The most recent user message text, as the message arrived. This is the
   * task statement a module may match against; it is empty only when the
   * session has produced no user message this process can see.
   */
  recentUserText: string;
  totalToolCalls: number;
  silentTurns: number;
  metadata: Record<string, unknown>;
  /**
   * AbortSignal that fires on session_shutdown. Modules that make LLM
   * calls (via callLlm or classify) MUST thread this signal through to
   * prevent orphaned calls from running for their full timeout after the
   * session ends. Created per-tick in the heartbeat tick handler.
   */
  abortSignal?: AbortSignal;
  /**
   * Prefer `whisper()` over `ctx.whisper?.()`.
   * The heartbeat tick handler batches all module whispers into one
   * aggregated message and flushes via sendTrackedMessage, which
   * honors the per-source flood cap. Calling `ctx.whisper` directly
   * bypasses the cap and injection tracking. See heartbeat-batcher.ts.
   */
  whisper(msg: string, opts?: { category?: string; priority?: string }): void;
}

export interface HeartbeatConfig {
  interval: number; // Turns between ticks
  historyWindow: number; // Turns to analyze
  maxActivationsPerTick: number;
  enabled: boolean;
}

export interface HeartbeatState {
  enabled: boolean;
  turnCount: number;
  modules: Map<string, RegisteredModule>;
  lastActivation: Map<string, number>;
  activationHistory: ActivationRecord[];
  stats: {
    totalTicks: number;
    totalActivations: number;
    activationsByModule: Record<string, number>;
  };
  policyEngineReady: boolean;
  policyTurnCount: number;
  /** Most recent user message text seen by this process. */
  recentUserText: string;
  policyLastFire: Map<string, number>;
  metaLearning: MetaLearningState;
}

export interface MetaLearningState {
  tickInterval: number;
  baseInterval: number;
  effectivenessHistory: number[];
  activationSignalWindow: Map<string, number>;
  postActivationToolCount: number;
  pendingSignals: Map<string, number>;
  toolTracking: ToolTracking;
  tokenWarningFired: Set<number>;
}

export interface RegisteredModule {
  module: CognitiveModule;
  enabled: boolean;
  activations: number;
  lastActivated: number;
  effectiveness: number;
}

export interface ActivationRecord {
  tick: number;
  moduleName: string;
  timestamp: number;
  reason: string;
}

export interface ToolTracking {
  verificationCount: number;
  lastVerificationTurn: number;
  lastWebFetchTurn: number;
  lastCodeExecutionTurn: number;
  totalToolsUsed: number;
  /** Session-cumulative tool results seen for degradation error accounting. */
  systemToolCalls?: number;
  /** Session-cumulative system/harness tool failures (excludes command non-zero exits). */
  systemErrorCount?: number;
  lastToolCallTurn: number;
  /**
   * Tool names recorded since the last tick. The tick copies the window onto
   * the module context and clears it, so a module never sees a call twice and
   * the accumulator stays bounded between ticks.
   */
  callsSinceLastTick: string[];
  /** Rich trajectory data from tool_end events */
  trajectory?: Array<{ toolName: string; success: boolean; turn: number; systemFailure?: boolean }>;
}

import type { Policy, PolicyContext } from "../../../lib/store/belief-store.js";

export interface PolicyEngine {
  register(policy: Policy): void;
  unregister(id: string): boolean;
  evaluate(context: PolicyContext): Promise<Policy[]>;
}
