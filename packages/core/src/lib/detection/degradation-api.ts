/**
 * Degradation Detector public API (ctx-aware): config, turn-metric recording,
 * degradation verdict reads, summaries, saveMetrics, and resetMetrics.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { saveStateImmediate } from "../state/async-storage.js";
import { degradationFilePath } from "../config/braid-paths.js";
import {
  _log,
  getGlobalState,
  getStateFrom,
  isCtx,
  mirrorToGlobal,
  MIN_WINDOW_TOOL_CALLS,
  RECOVERY_CLEAN_ENTRIES,
  toScalarEntry,
  updateDegradationStatusFrom,
  VERDICT_WINDOW,
  windowStats,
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

export function isDegraded(ctx?: ExtensionContext): boolean {
  return getStateFrom(ctx).isDegraded;
}

export function getDegradationReasons(ctx?: ExtensionContext): string[] {
  const reasons: string[] = [];
  const s = getStateFrom(ctx);
  const recent = s.metrics.slice(-VERDICT_WINDOW);

  if (recent.length > 0) {
    // Mirror updateDegradationStatusFrom exactly: the newest entry's
    // trailing streak (not `some()` over stale entries) and the trailing
    // window's deltas (not the decaying cumulative share).
    const newest = recent[recent.length - 1];
    if (newest.consecutiveErrors >= s.config.maxConsecutiveErrors)
      reasons.push(`High consecutive errors (max: ${newest.consecutiveErrors})`);
    let cleanStreak = 0;
    for (let i = recent.length - 1; i >= 0 && recent[i].consecutiveErrors === 0; i--) cleanStreak++;
    if (cleanStreak < RECOVERY_CLEAN_ENTRIES) {
      const win = windowStats(recent);
      if (win.toolCalls >= MIN_WINDOW_TOOL_CALLS) {
        if (win.errorRate > s.config.errorRateMax)
          reasons.push(`High error rate: ${(win.errorRate * 100).toFixed(1)}%`);
        if (win.toolSuccessRate < s.config.toolSuccessMin)
          reasons.push(`Low tool success: ${win.toolSuccessRate.toFixed(1)}%`);
      }
    }
  }

  // Always check healthcheck score (doesn't depend on having metrics)
  if (s.lastHealthcheck && s.lastHealthcheck.score < s.config.healthcheckMinScore)
    reasons.push(`Low healthcheck: ${s.lastHealthcheck.score}%`);

  return reasons;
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
  degraded: boolean;
  reasons: string[];
};
export function getMetricsSummary(ctx: ExtensionContext): {
  totalTurns: number;
  avgHealthcheck: number;
  avgErrorRate: number;
  avgToolSuccess: number;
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
      degraded: false,
      reasons: [],
    };
  return {
    totalTurns: recent.length,
    avgHealthcheck: recent.reduce((a, m) => a + m.healthcheckScore, 0) / recent.length,
    avgErrorRate: recent.reduce((a, m) => a + m.errorRate, 0) / recent.length,
    avgToolSuccess: recent.reduce((a, m) => a + m.toolSuccessRate, 0) / recent.length,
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
  s.lastHealthcheck = null;
}
