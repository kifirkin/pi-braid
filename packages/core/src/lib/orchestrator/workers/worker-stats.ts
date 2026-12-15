/**
 * Fleet statistics: completion rate, spawn-to-result latency sample and
 * admission refusal count over one registry.
 */

import type { WorkerEntry, WorkerRegistry } from "./worker-types.js";

// ── Fleet statistics ───────────────────────────────────────────────────────

/** Spawn→result latency over the entries that recorded a result time. */
export interface WorkerLatencySummary {
  /** How many entries contributed a delta; the sample the median is over. */
  sample: number;
  /** Median delta in milliseconds, or null when the sample is empty. */
  medianMs: number | null;
  minMs: number | null;
  maxMs: number | null;
}

/** A registry's fleet numbers: what a seat needs to judge its own health. */
export interface WorkerStats {
  /** Every row in the registry. */
  total: number;
  /** Rows with no close time — still in flight, or never closed. */
  live: number;
  /** Rows with a close time; the denominator of the completion rate. */
  closed: number;
  /** Closed rows whose terminal status is `completed`. */
  completed: number;
  /** completed / closed, or null when nothing is closed — no rate to state. */
  completionRate: number | null;
  /** Spawn→result latency; the sample is stated, never implied by a number. */
  latency: WorkerLatencySummary;
  /** Duplicate admissions refused across all rows, summed from their records. */
  admissionRefusals: number;
}

/** Median of a non-empty list; the mean of the middle pair on an even count. */
function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? Math.round((sorted[mid - 1] + sorted[mid]) / 2) : sorted[mid];
}

/**
 * The spawn→result delta an entry recorded, or null when it has none. A row
 * with no result time — a worker still in flight, or one that closed without a
 * result — contributes nothing: it must not enter the median. A malformed or
 * backwards pair is no delta either.
 */
function resultLatencyMs(entry: WorkerEntry): number | null {
  if (!entry.spawnedAt || !entry.resultAt) return null;
  const spawned = Date.parse(entry.spawnedAt);
  const result = Date.parse(entry.resultAt);
  if (!Number.isFinite(spawned) || !Number.isFinite(result)) return null;
  const delta = result - spawned;
  return delta >= 0 ? delta : null;
}

/**
 * Compute a registry's fleet statistics. Pure over the registry value: no
 * clock, no disk, no verdicts. The latency sample is the entries that recorded
 * a result time, so an in-flight row is excluded rather than counted at its
 * close; the completion rate is over closed rows. Every number states its own
 * denominator, so a small sample reads as small.
 */
export function computeWorkerStats(registry: WorkerRegistry): WorkerStats {
  const entries = Object.values(registry.workers);
  const closed = entries.filter((entry) => Boolean(entry.closedAt));
  const completed = closed.filter((entry) => entry.status === "completed").length;
  const latencies: number[] = [];
  let admissionRefusals = 0;
  for (const entry of entries) {
    const delta = resultLatencyMs(entry);
    if (delta !== null) latencies.push(delta);
    if (Array.isArray(entry.admissionRefusals)) admissionRefusals += entry.admissionRefusals.length;
  }
  return {
    total: entries.length,
    live: entries.length - closed.length,
    closed: closed.length,
    completed,
    completionRate: closed.length === 0 ? null : completed / closed.length,
    latency: {
      sample: latencies.length,
      medianMs: median(latencies),
      minMs: latencies.length === 0 ? null : Math.min(...latencies),
      maxMs: latencies.length === 0 ? null : Math.max(...latencies),
    },
    admissionRefusals,
  };
}
