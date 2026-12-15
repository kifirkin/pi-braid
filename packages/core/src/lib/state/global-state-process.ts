/**
 * In-process module-level `let` state and its accessors: rotation state,
 * nudge-analytics fallback, the cognitive-memory and Models singletons, the
 * post-loop timeout, LLM-call listeners, the timer-factory counter, and the
 * RSS boot telemetry. This is the one module in the state tree that holds
 * module-level `let` state; consumers go through the exported accessors.
 * Re-exported by ./global-state.ts.
 */

export interface RotationState {
  lastRotationTimestamp: number;
  turnsSinceRotation: number;
  rotationCount: number;
  pendingRotation: boolean;
  continuationSummary: string;
  // Nudge deduplication fields
  lastNudgeTimestamp: number;
  lastNudgeTurn: number;
  nudgeCount: number;
  actionTaken: boolean;
  actionTakenAtTurn: number; // turn count when action was taken (for grace period)
  emergencyRotation: boolean;
  // Deep-branch whisper throttle (separate from rotation nudge so a
  // very-deep branch doesn't share a counter with a soon-to-rotate one)
  lastDeepBranchWhisperTimestamp: number;
  lastDeepBranchWhisperTurn: number;
}

function createDefaultRotationState(): RotationState {
  return {
    lastRotationTimestamp: Date.now(),
    turnsSinceRotation: 0,
    rotationCount: 0,
    pendingRotation: false,
    continuationSummary: "",
    lastNudgeTimestamp: 0,
    lastNudgeTurn: 0,
    lastDeepBranchWhisperTimestamp: 0,
    lastDeepBranchWhisperTurn: 0,
    nudgeCount: 0,
    actionTaken: false,
    actionTakenAtTurn: 0,
    emergencyRotation: false,
  };
}

let _rotationState: RotationState | undefined;

/** Get the shared rotation state object. */
export function getRotationState(): RotationState {
  if (!_rotationState) {
    _rotationState = createDefaultRotationState();
  }
  return _rotationState;
}

/**
 * Last-known nudge state from the most recent session.
 * Used by code paths that read nudge state without an ExtensionContext
 * (e.g., a tool result handler that already returned to the agent loop).
 * When a ctx is available, prefer getExtensionState(ctx, "nudge-analytics").
 */
export interface NudgeAnalyticsFallbackState {
  nudgesSent: number;
  nudgesSuppressed: number;
  abVariant: string;
  contextDensity: number;
  wasDegraded: boolean;
}

function createDefaultNudgeAnalyticsFallback(): NudgeAnalyticsFallbackState {
  return {
    nudgesSent: 0,
    nudgesSuppressed: 0,
    abVariant: "control",
    contextDensity: 0,
    wasDegraded: false,
  };
}

let _nudgeAnalyticsFallback: NudgeAnalyticsFallbackState | undefined;

/** Get the shared nudge-analytics fallback object (process-global mirror). */
export function getNudgeAnalyticsFallback(): NudgeAnalyticsFallbackState {
  if (!_nudgeAnalyticsFallback) {
    _nudgeAnalyticsFallback = createDefaultNudgeAnalyticsFallback();
  }
  return _nudgeAnalyticsFallback;
}

/**
 * Process-global singleton instance of CognitiveMemory - named
 * "process-global" to distinguish it from the per-session pattern in
 * `extension-state.ts`. The memory engine maintains in-memory indices that
 * are expensive to rebuild on every session start.
 */
export interface CognitiveMemoryInstance {
  // Opaque type - the actual class lives in lib/memory/index.ts. The
  // getter/setter pattern here lets us declare the slot in global-state
  // without importing the (heavy) class.
  readonly _brand: unique symbol;
}

let _cognitiveMemoryInstance: unknown = null;

/** Set the shared CognitiveMemory instance (called once at first use). */
export function setCognitiveMemoryInstance(instance: unknown): void {
  _cognitiveMemoryInstance = instance;
}

/** Get the shared CognitiveMemory instance (or null if not yet initialized). */
export function getCognitiveMemoryInstance(): unknown {
  return _cognitiveMemoryInstance;
}

//
// pi-ai v0.80 moved `completeSimple` from the top-level export to the
// `/compat` subpath (deprecated); `createModels()` gives a `Models` instance,
// which is the forward-looking API. This slot holds the process-global Models
// instance created by models-init.ts at startup.
//
// Nothing on the auxiliary LLM path reads it: lib/ai/llm-call.ts dispatches
// through the session's ctx.modelRegistry (see the completion-dispatch block
// in that module), which resolves credential, provider headers and transport
// inside pi-core.
//
// Opaque type pattern (same as CognitiveMemoryInstance): the Models type is
// intentionally not imported here — the slot is typed `unknown`.

let _modelsInstance: unknown = null;

/** Set the shared pi-ai Models instance (called once at startup). */
export function setModelsInstance(instance: unknown): void {
  _modelsInstance = instance;
}

/** Get the shared pi-ai Models instance (or null if not yet initialized). */
export function getModelsInstance(): unknown {
  return _modelsInstance;
}

/**
 * Default per-LLM-tier timeout for post-loop classify() calls, consumed by
 * lib/ai/post-loop-classify.ts via getPostLoopTimeoutMs(). The post-loop
 * path runs at session end, when the session model may be busy with
 * finalization. A 10-minute budget per tier (20 min worst-case when both
 * utility and session are tried) is the current tuning: real provider
 * issues surface as real errors, while signal-driven aborts (ESC, session
 * shutdown) remain the normal cancellation path - the timeout is a
 * fallback for orphaned calls, not the cancellation mechanism.
 */
export const DEFAULT_POST_LOOP_TIMEOUT_MS = 600_000;

let _postLoopTimeoutMs: number | undefined;

/**
 * Get the per-LLM-tier timeout for post-loop classify() calls.
 * Defaults to DEFAULT_POST_LOOP_TIMEOUT_MS (600_000). Tunable via
 * setPostLoopTimeoutMs() - typically called from a /command or
 * startup config so the value can be changed without code changes.
 */
export function getPostLoopTimeoutMs(): number {
  if (_postLoopTimeoutMs === undefined) {
    _postLoopTimeoutMs = DEFAULT_POST_LOOP_TIMEOUT_MS;
  }
  return _postLoopTimeoutMs;
}

/** Override the post-loop timeout. Pass a positive number in ms. */
export function setPostLoopTimeoutMs(value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`setPostLoopTimeoutMs: value must be a positive finite number, got ${value}`);
  }
  _postLoopTimeoutMs = value;
}

//
// The session-recovery proposal routes every LLM call outcome
// through SessionHealthState. To avoid forcing every call site to pass a
// callback, lib/ai/llm-call.ts exposes a process-wide listener registration.
// The enforcement extension registers listeners at session_start with a
// closure over the current ctx; calls go to whichever listener is currently
// registered.
//
// Single-listener design: only one consumer is expected (the enforcement
// extension). Multi-session / multi-consumer scenarios are a future concern.
//
// Encapsulated in global-state.ts (not module-level let in llm-call.ts) so
// the no-module-level-let contract is satisfied and the listeners can be
// reset between test runs via resetLlmCallListeners().
export type LlmErrorListener = (err: unknown) => void;
export type LlmSuccessListener = () => void;

let _llmErrorListener: LlmErrorListener | null = null;
let _llmSuccessListener: LlmSuccessListener | null = null;

/** Set the current LLM call listeners. Pass `null` to clear a slot. */
export function setLlmCallListeners(listeners: {
  onError?: LlmErrorListener | null;
  onSuccess?: LlmSuccessListener | null;
}): void {
  if (listeners.onError !== undefined) {
    _llmErrorListener = listeners.onError ?? null;
  }
  if (listeners.onSuccess !== undefined) {
    _llmSuccessListener = listeners.onSuccess ?? null;
  }
}

/** Read-only access to the current error listener (for the callLlm() body). */
export function getLlmErrorListener(): LlmErrorListener | null {
  return _llmErrorListener;
}

/** Read-only access to the current success listener (for the callLlm() body). */
export function getLlmSuccessListener(): LlmSuccessListener | null {
  return _llmSuccessListener;
}

/** Clear all listeners. Test helper. */
export function resetLlmCallListeners(): void {
  _llmErrorListener = null;
  _llmSuccessListener = null;
}

//
// The timer extension factory closes over a
// `poller` and `sessionState` variable, which is correct for the standard
// pi lifecycle (one process per session) but breaks under multi-session-
// per-process. The comment block in timer/index.ts:16-41 promises a
// debug-mode counter that logs a warning if `timerExtension(pi)` is called
// more than once.
//
// The counter lives here (not as a module-level let in timer/index.ts) so
// the no-module-level-let contract is satisfied. The factory call counter
// is process-global by definition (it tracks process-wide extension
// registration), so global-state.ts is the right home.
export interface TimerExtensionFactoryState {
  callCount: number;
}

function createDefaultTimerExtensionFactoryState(): TimerExtensionFactoryState {
  return { callCount: 0 };
}

let _timerExtensionFactoryState: TimerExtensionFactoryState | undefined;

/**
 * Get the shared timer-extension-factory counter.
 *
 * The timer extension increments this on every `timerExtension(pi)` call
 * and logs a warning when the count exceeds 1 (signaling an accidental
 * double-registration that would break the single-process-per-session
 * assumption).
 */
export function getTimerExtensionFactoryState(): TimerExtensionFactoryState {
  if (!_timerExtensionFactoryState) {
    _timerExtensionFactoryState = createDefaultTimerExtensionFactoryState();
  }
  return _timerExtensionFactoryState;
}

//
// The heartbeat tick samples process RSS every tick (context-heartbeat.ts).
// T3 adds a boot-time baseline and an advisory whisper that fires at most
// ONCE PER BOOT when RSS sustains >2x baseline across a full 24-sample ring
// (lib/telemetry/rss-telemetry.ts). Both live here, process-global, because
// they must survive session_start resets: a new session in the same process
// is the same boot — a session-scoped baseline would re-baseline mid-boot
// and the latch would re-arm, violating the "one whisper per boot, no spam"
// contract. (lib/state/AGENTS.md getter pattern; NOT a module-level let
// outside this file.)

interface RssBootTelemetry {
  /** First RSS sample seen in this process (bytes). Set once. */
  baselineBytes: number | null;
  /** Whether the sustained-growth advisory whisper already fired this boot. */
  growthWhisperShown: boolean;
}

let _rssBootTelemetry: RssBootTelemetry | undefined = undefined;

export function getRssBootTelemetry(): RssBootTelemetry | undefined {
  return _rssBootTelemetry;
}

/** Set the boot baseline on the first heartbeat tick. Never overwrites. */
export function setRssBootBaseline(bytes: number): void {
  if (!_rssBootTelemetry) {
    _rssBootTelemetry = { baselineBytes: bytes, growthWhisperShown: false };
  }
}

/** Latch the sustained-growth advisory as delivered (one per boot). */
export function markRssGrowthWhisperShown(): void {
  if (_rssBootTelemetry) {
    _rssBootTelemetry.growthWhisperShown = true;
  } else {
    _rssBootTelemetry = { baselineBytes: 0, growthWhisperShown: true };
  }
}

/** Reset both (test helper only). */
export function resetRssBootTelemetry(): void {
  _rssBootTelemetry = undefined;
}

/** Whether the sustained-growth advisory already fired this boot. */
export function getRssGrowthWhisperShown(): boolean {
  return _rssBootTelemetry?.growthWhisperShown ?? false;
}
