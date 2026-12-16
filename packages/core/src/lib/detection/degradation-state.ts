/**
 * Degradation Detector state: types, defaults, the process-global fallback
 * state, the scalar whitelist copy, and the recovery-aware verdict.
 *
 * Module state: `_global` (legacy fallback for callers with no
 * ExtensionContext) lives here and is read or replaced only through
 * `getGlobalState()` / `setGlobalState()`. The `_log` logger is defined here
 * and shared by the sibling parts.
 */

import * as os from "node:os";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getExtensionState } from "../state/extension-state.js";
import { createLogger } from "../core/logger.js";

export const _log = createLogger("degradation-detector");

export interface PerformanceMetrics {
  timestamp: number;
  turnNumber: number;
  healthcheckScore: number;
  errorRate: number;
  avgTurnDurationMs: number;
  toolSuccessRate: number;
  memoryUsagePercent: number;
  consecutiveErrors: number;
  toolCalls: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  tokenUsage: { input: number; output: number };
}

export interface DegradationConfig {
  healthcheckMinScore: number;
  errorRateMax: number;
  toolSuccessMin: number;
  checkIntervalMs: number;
  maxConsecutiveErrors: number;
}

export interface DegradationState {
  metrics: PerformanceMetrics[];
  config: DegradationConfig;
  isDegraded: boolean;
  lastHealthcheck: { score: number; timestamp: number } | null;
}

export const DEFAULT_CONFIG: DegradationConfig = {
  healthcheckMinScore: 80,
  errorRateMax: 0.1,
  toolSuccessMin: 70,
  checkIntervalMs: 60000,
  maxConsecutiveErrors: 3,
};

// Global fallback (legacy - for tool handlers without ctx)
let _global: DegradationState = {
  metrics: [],
  config: { ...DEFAULT_CONFIG },
  isDegraded: false,
  lastHealthcheck: null,
};

/** Read the process-global fallback state (legacy callers without ctx). */
export function getGlobalState(): DegradationState {
  return _global;
}

/** Replace the process-global fallback state (sanitize-on-load). */
export function setGlobalState(state: DegradationState): void {
  _global = state;
}

export function getStateFrom(ctx?: ExtensionContext): DegradationState {
  if (ctx) {
    return getExtensionState(ctx, "degradation-detector", () =>
      // Per-session scoping: enforcement reacts to the
      // CURRENT session's error history only. degradation.json (the 30-day
      // _global mirror loaded by loadMetrics) stays on disk for
      // analysis/telemetry, but a NEW session must not inherit a previous
      // session's stale error metrics — a polluted file poisoned the
      // errorRate trajectory from turn 1 and drove false-positive
      // rollbacks (see test-degradation-session-scoping.mjs). Config is
      // still carried over: operator-tuned thresholds are not history.
      // Live session writes are mirrored back into _global (telemetry).
      ({
        metrics: [],
        config: { ..._global.config },
        isDegraded: false,
        lastHealthcheck: null,
      }),
    );
  }
  // Global fallback: no ExtensionContext available, state is shared across sessions
  return _global;
}

/**
 * Telemetry mirror: append a live session's metric entry to the
 * process-global mirror (_global) so degradation.json keeps receiving data
 * for cross-session analysis. Enforcement state stays per-session; only the
 * telemetry copy is shared.
 */
export function mirrorToGlobal(entry: PerformanceMetrics, isDegraded: boolean): void {
  _global.metrics.push(entry);
  if (_global.metrics.length > 100) _global.metrics = _global.metrics.slice(-100);
  _global.isDegraded = isDegraded;
}

/** Runtime type guard: is this an ExtensionContext?
 *
 * The guard keys on `sessionManager`, which exists on ctx in both old and
 * new pi-core (pi-core 0.84.4 removed `settingsManager` from
 * ExtensionContext, which is what exposed the older guard). A looser guard
 * makes `recordTurnMetrics(ctx, metrics)` fail the ctx check and treat the
 * ENTIRE ctx object as metrics — every heartbeat tick then embeds the full
 * session graph (sessionManager.fileEntries) and modelRegistry
 * (credentials!) into a metrics entry, ballooning degradation.json until
 * JSON.stringify throws 'Invalid string length' and the heap OOMs.
 */
export function isCtx(val: unknown): val is ExtensionContext {
  return (
    typeof val === "object" &&
    val !== null &&
    ("sessionManager" in val || "modelRegistry" in val) &&
    !("turnNumber" in val && "toolCalls" in val)
  );
}

/**
 * Whitelist-copy metrics into a fresh scalar entry. NEVER spread the
 * argument: a ctx-shaped object passed by mistake must not drag the
 * session graph or credentials into persisted state (the
 * OOM: {...ctx} embedded an 8MB sessionManager per heartbeat tick).
 */
export function toScalarEntry(
  src: Partial<PerformanceMetrics>,
  defaults: { errorRate: number; toolSuccessRate: number; consecutiveErrors: number },
  healthcheckScore: number,
): PerformanceMetrics {
  return {
    turnNumber: typeof src.turnNumber === "number" ? src.turnNumber : 0,
    avgTurnDurationMs: typeof src.avgTurnDurationMs === "number" ? src.avgTurnDurationMs : 0,
    toolCalls: typeof src.toolCalls === "number" ? src.toolCalls : 0,
    errors: typeof src.errors === "number" ? src.errors : 0,
    inputTokens: typeof src.inputTokens === "number" ? src.inputTokens : 0,
    outputTokens: typeof src.outputTokens === "number" ? src.outputTokens : 0,
    errorRate: typeof src.errorRate === "number" ? src.errorRate : defaults.errorRate,
    toolSuccessRate:
      typeof src.toolSuccessRate === "number" ? src.toolSuccessRate : defaults.toolSuccessRate,
    memoryUsagePercent:
      typeof src.memoryUsagePercent === "number"
        ? src.memoryUsagePercent
        : captureSystemMetrics().memoryUsagePercent,
    consecutiveErrors:
      typeof src.consecutiveErrors === "number"
        ? src.consecutiveErrors
        : defaults.consecutiveErrors,
    tokenUsage: {
      input: typeof src.tokenUsage?.input === "number" ? src.tokenUsage.input : 0,
      output: typeof src.tokenUsage?.output === "number" ? src.tokenUsage.output : 0,
    },
    timestamp: Date.now(),
    healthcheckScore,
  };
}

// ── Recovery-aware verdict ─────────────────────────────────────────────────
//
// The heartbeat feeds the session-CUMULATIVE error share
// (errors/toolCalls over the whole trajectory). That share decays
// asymptotically: a resolved error storm kept the verdict negative for
// dozens of clean turns (a live false whisper fired 23 minutes
// into a healthy session because 3 overnight errors held the cumulative
// rate above errorRateMax). The verdict therefore evaluates the TRAILING
// WINDOW (deltas of the cumulative counters between adjacent entries)
// plus an explicit clean-streak recovery override, never the decaying
// cumulative share itself.

/** Entries (heartbeat snapshots) in the trailing verdict window. */
export const VERDICT_WINDOW = 5;
/** Clean snapshots (consecutiveErrors === 0) required to clear the metric
 *  verdict after a storm. One is not enough: the window may still carry
 *  the storm's deltas. */
export const RECOVERY_CLEAN_ENTRIES = 2;
/** Below this many tool calls in the window the rate clauses are noise
 *  (1 error in 2 calls is 50% but not a storm); the storm clause still
 *  covers real streaks. */
export const MIN_WINDOW_TOOL_CALLS = 3;

export interface WindowStats {
  toolCalls: number;
  errors: number;
  errorRate: number;
  toolSuccessRate: number;
}

/** Deltas of the cumulative counters across the window — what actually
 *  HAPPENED recently, not the session-average. Adjacent-entry deltas only:
 *  each entry's absolute errors/toolCalls carry the whole session history. */
export function windowStats(metrics: PerformanceMetrics[]): WindowStats {
  let errors = 0;
  let toolCalls = 0;
  for (let i = 1; i < metrics.length; i++) {
    errors += Math.max(0, metrics[i].errors - metrics[i - 1].errors);
    toolCalls += Math.max(0, metrics[i].toolCalls - metrics[i - 1].toolCalls);
  }
  return {
    errors,
    toolCalls,
    errorRate: toolCalls > 0 ? errors / toolCalls : 0,
    toolSuccessRate: toolCalls > 0 ? ((toolCalls - errors) / toolCalls) * 100 : 100,
  };
}

export function updateDegradationStatusFrom(state: DegradationState): void {
  const recent = state.metrics.slice(-VERDICT_WINDOW);
  if (recent.length === 0) {
    state.isDegraded = false;
    return;
  }
  // Storm clause: consecutive means the CURRENT trailing streak (the
  // newest entry carries the scheduler's trailing-error count). A stale
  // window entry with a high count must not hold the verdict — that
  // `some()` is what kept degraded latched after the storm ended.
  const newest = recent[recent.length - 1];
  if (newest.consecutiveErrors >= state.config.maxConsecutiveErrors) {
    state.isDegraded = true;
    return;
  }
  if (state.lastHealthcheck && state.lastHealthcheck.score < state.config.healthcheckMinScore) {
    state.isDegraded = true;
    return;
  }
  // Recovery override: a streak of clean snapshots proves current tool
  // calls succeed; older window deltas are resolved history. Clear the
  // metric verdict even if the window average is still elevated.
  let cleanStreak = 0;
  for (let i = recent.length - 1; i >= 0 && recent[i].consecutiveErrors === 0; i--) cleanStreak++;
  if (cleanStreak >= RECOVERY_CLEAN_ENTRIES) {
    state.isDegraded = false;
    return;
  }
  const win = windowStats(recent);
  if (win.toolCalls >= MIN_WINDOW_TOOL_CALLS) {
    if (win.errorRate > state.config.errorRateMax) {
      state.isDegraded = true;
      return;
    }
    if (win.toolSuccessRate < state.config.toolSuccessMin) {
      state.isDegraded = true;
      return;
    }
  }
  state.isDegraded = false;
}

export function captureSystemMetrics(): Pick<PerformanceMetrics, "memoryUsagePercent"> {
  const freeMem = os.freemem();
  const totalMem = os.totalmem();
  return { memoryUsagePercent: ((totalMem - freeMem) / totalMem) * 100 };
}
