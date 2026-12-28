/**
 * Degradation Detector public API (ctx-aware): config, turn-metric recording,
 * degradation verdict reads, summaries, saveMetrics, and resetMetrics.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { saveStateImmediate } from "../state/async-storage.js";
import { degradationFilePath } from "../config/braid-paths.js";
import {
  _log,
  computeDegradationVerdict,
  getGlobalState,
  getStateFrom,
  isCtx,
  mirrorToGlobal,
  toScalarEntry,
  updateDegradationStatusFrom,
  type DegradationConfig,
  type PerformanceMetrics,
} from "./degradation-state.js";

// ── Public API (ctx-aware) ───────────────────────────────────────────────────────

export function getConfig(ctx?: ExtensionContext): DegradationConfig {
  return { ...getStateFrom(ctx).config };
}

// Overload: legacy call (no ctx) or ctx-scoped call
export function updateConfig(partial: Partial<DegradationConfig>): void;
export function updateConfig(ctx: ExtensionContext, partial: Partial<DegradationConfig>): void;
export function updateConfig(
  ctxOrPartial: ExtensionContext | Partial<DegradationConfig>,
  partial?: Partial<DegradationConfig>,
): void {
  const ctx =
    typeof ctxOrPartial === "object" && !("healthcheckMinScore" in ctxOrPartial)
      ? (ctxOrPartial as ExtensionContext)
      : undefined;
  const config = ctx ? partial! : (ctxOrPartial as Partial<DegradationConfig>);
  getStateFrom(ctx).config = { ...getStateFrom(ctx).config, ...config };
}

export function recordTurnMetrics(
  metrics: Omit<PerformanceMetrics, "timestamp" | "healthcheckScore">,
): void;
export function recordTurnMetrics(
  ctx: ExtensionContext,
  metrics: Omit<PerformanceMetrics, "timestamp" | "healthcheckScore">,
): void;
export function recordTurnMetrics(
  ctxOrMetrics: ExtensionContext | Omit<PerformanceMetrics, "timestamp" | "healthcheckScore">,
  metrics?: Omit<PerformanceMetrics, "timestamp" | "healthcheckScore">,
): void {
  const ctx = isCtx(ctxOrMetrics) ? ctxOrMetrics : undefined;
  const actualMetrics = isCtx(ctxOrMetrics)
    ? (metrics as Partial<PerformanceMetrics> | undefined)
    : (ctxOrMetrics as Partial<PerformanceMetrics>);
  if (!actualMetrics) {
    // ctx passed with no metrics object (or a stray one-arg ctx call) —
    // record nothing rather than guessing. Logging instead of throwing:
    // metrics are advisory, a bad call must not break the turn_end handler.
    _log.warn("recordTurnMetrics called with a ctx-shaped argument and no metrics — entry skipped");
    return;
  }
  const s = getStateFrom(ctx);

  const toolCalls = actualMetrics.toolCalls || 0;
  const errors = actualMetrics.errors || 0;
  const errorRate = actualMetrics.errorRate ?? (toolCalls > 0 ? errors / toolCalls : 0);
  const toolSuccessRate =
    actualMetrics.toolSuccessRate ??
    (toolCalls > 0 ? ((toolCalls - errors) / toolCalls) * 100 : 100);

  const entry = toScalarEntry(
    actualMetrics,
    { errorRate, toolSuccessRate, consecutiveErrors: errors > 0 ? errors : 0 },
    s.lastHealthcheck?.score ?? 100,
  );
  s.metrics.push(entry);
  if (s.metrics.length > 100) s.metrics = s.metrics.slice(-100);
  updateDegradationStatusFrom(s);
  if (ctx) mirrorToGlobal(entry, s.isDegraded);
}

export function recordError(ctx?: ExtensionContext): void {
  const s = getStateFrom(ctx);
  const last = s.metrics[s.metrics.length - 1];
  if (last) {
    last.consecutiveErrors++;
    last.errorRate = Math.min(1, last.errorRate + 0.1);
  }
}

export function recordToolSuccess(ctx?: ExtensionContext): void {
  const s = getStateFrom(ctx);
  const last = s.metrics[s.metrics.length - 1];
  if (last) {
    last.consecutiveErrors = 0;
  }
}

/** Record a shell non-zero exit that is NOT a runtime/system error. */
export function recordCommandExitNonzero(ctx?: ExtensionContext): void {
  const s = getStateFrom(ctx);
  s.commandExitNonzero = (s.commandExitNonzero ?? 0) + 1;
}

export function isDegraded(ctx?: ExtensionContext): boolean {
  return getStateFrom(ctx).isDegraded;
}

export function getDegradationReasons(ctx?: ExtensionContext): string[] {
  return computeDegradationVerdict(getStateFrom(ctx)).reasons;
}

export function getRecentMetrics(count?: number): PerformanceMetrics[];
export function getRecentMetrics(ctx: ExtensionContext, count?: number): PerformanceMetrics[];
export function getRecentMetrics(
  ctxOrCount?: ExtensionContext | number,
  count?: number,
): PerformanceMetrics[] {
  const ctx = isCtx(ctxOrCount) ? ctxOrCount : undefined;
  const actualCount = typeof ctxOrCount === "number" ? ctxOrCount : count;
  return getStateFrom(ctx).metrics.slice(actualCount ? -actualCount : undefined);
}

export function getAllMetrics(ctx?: ExtensionContext): PerformanceMetrics[] {
  return [...getStateFrom(ctx).metrics];
}

export function getMetricsSummary(): {
  totalTurns: number;
  avgHealthcheck: number;
  avgErrorRate: number;
  avgToolSuccess: number;
  commandExitNonzero: number;
  degraded: boolean;
  reasons: string[];
};
export function getMetricsSummary(ctx: ExtensionContext): {
  totalTurns: number;
  avgHealthcheck: number;
  avgErrorRate: number;
  avgToolSuccess: number;
  commandExitNonzero: number;
  degraded: boolean;
  reasons: string[];
};
export function getMetricsSummary(ctx?: ExtensionContext) {
  const s = getStateFrom(ctx);
  const recent = s.metrics;
  if (recent.length === 0)
    return {
      totalTurns: 0,
      avgHealthcheck: 100,
      avgErrorRate: 0,
      avgToolSuccess: 100,
      commandExitNonzero: s.commandExitNonzero ?? 0,
      degraded: false,
      reasons: [],
    };
  return {
    totalTurns: recent.length,
    avgHealthcheck: recent.reduce((a, m) => a + m.healthcheckScore, 0) / recent.length,
    avgErrorRate: recent.reduce((a, m) => a + m.errorRate, 0) / recent.length,
    avgToolSuccess: recent.reduce((a, m) => a + m.toolSuccessRate, 0) / recent.length,
    commandExitNonzero: s.commandExitNonzero ?? 0,
    degraded: isDegraded(ctx),
    reasons: getDegradationReasons(ctx),
  };
}

export async function saveMetrics(): Promise<void> {
  try {
    await saveStateImmediate(degradationFilePath(), getGlobalState());
  } catch (error) {
    _log.error("Failed to save degradation metrics:", error);
  }
}

export function resetMetrics(ctx?: ExtensionContext): void {
  const s = getStateFrom(ctx);
  s.metrics = [];
  s.isDegraded = false;
  s.commandExitNonzero = 0;
  s.lastHealthcheck = null;
}
