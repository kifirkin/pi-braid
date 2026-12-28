/**
 * Degradation Detector sanitize-on-load: rebuild the persisted
 * degradation.json state through the scalar whitelist before it reaches
 * `_global`, then replace the process-global state. Never logs dropped
 * entry content, counts only.
 */

import { loadState } from "../state/async-storage.js";
import { degradationFilePath } from "../config/braid-paths.js";
import {
  _log,
  DEFAULT_CONFIG,
  getGlobalState,
  setGlobalState,
  toScalarEntry,
  type DegradationConfig,
  type DegradationState,
  type PerformanceMetrics,
} from "./degradation-state.js";

// ── Sanitize-on-load (OOM follow-up) ─────────────────────────────────
//
// The write side whitelists via toScalarEntry, but loadMetrics() had NO
// filter: a polluted degradation.json on disk was JSON-parsed and spread
// straight into _global at startup, re-introducing the ctx-shaped entries
// (9MB sessionManager graphs + modelRegistry credentials) the write-side
// guard exists to prevent — and re-stringifying them on every heartbeat.
// Rebuild through the whitelist instead of spreading. Never log dropped
// entry CONTENT — counts only (credentials may be inside polluted entries).

/** Entries older than this are stale pollution from before the purge. */
const METRICS_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** Strings longer than this inside a metric entry are the pollution
 *  signature (embedded session graphs), not metric data. */
const METRIC_ENTRY_MAX_STRING_CHARS = 256;

/** Scalar values only: primitives (short strings bounded above) or the
 *  plain {input, output} token object. Functions, arrays, nested provider
 *  objects, and huge strings all fail — the ctx pollution signature. */
function isScalarMetricValue(val: unknown): boolean {
  if (val === null) return true;
  const t = typeof val;
  if (t === "number" || t === "boolean") return true;
  if (t === "string") return (val as string).length <= METRIC_ENTRY_MAX_STRING_CHARS;
  if (t === "object") {
    // Only the tokenUsage shape: exactly { input: number, output: number }.
    const o = val as Record<string, unknown>;
    return (
      !Array.isArray(o) &&
      Object.keys(o).length === 2 &&
      "input" in o &&
      "output" in o &&
      typeof o.input === "number" &&
      typeof o.output === "number"
    );
  }
  return false;
}

/** A loadable metric entry: plain object, every value scalar, timestamp
 *  present and fresh (<= 30 days). Non-conforming entries are DROPPED,
 *  not repaired. */
function isLoadableMetricEntry(entry: unknown): boolean {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return false;
  const o = entry as Record<string, unknown>;
  if (typeof o.timestamp !== "number" || !Number.isFinite(o.timestamp)) return false;
  if (Date.now() - o.timestamp > METRICS_MAX_AGE_MS) return false;
  for (const key of Object.keys(o)) {
    if (!isScalarMetricValue(o[key])) return false;
  }
  return true;
}

/**
 * Rebuild a DegradationState from whatever is on disk, whitelist-first.
 * Unknown top-level keys are NEVER copied; every field passes a shape
 * check. `dropped` counts filtered metric entries (scalar-check failures,
 * stale timestamps, and the >100 cap) for the count-only warn log.
 */
function sanitizeLoadedState(loaded: unknown): DegradationState {
  const current = getGlobalState();
  const next: DegradationState = {
    commandExitNonzero: 0,
    metrics: [],
    config: { ...DEFAULT_CONFIG },
    isDegraded: current.isDegraded,
    lastHealthcheck: current.lastHealthcheck,
  };
  if (typeof loaded !== "object" || loaded === null || Array.isArray(loaded)) return next;

  const src = loaded as Record<string, unknown>;
  let dropped = 0;
  let unknownConfigKeys = 0;

  // metrics: scalar entries only, fresh, capped to the LAST 100 (the
  // write-side cap) — rebuilt via toScalarEntry, never spread.
  if (Array.isArray(src.metrics)) {
    const kept: PerformanceMetrics[] = [];
    for (const raw of src.metrics) {
      if (isLoadableMetricEntry(raw)) {
        const entry = raw as Partial<PerformanceMetrics>;
        kept.push(
          toScalarEntry(
            entry,
            { errorRate: 0, toolSuccessRate: 100, consecutiveErrors: 0 },
            typeof entry.healthcheckScore === "number" ? entry.healthcheckScore : 100,
          ),
        );
      } else {
        dropped++;
      }
    }
    if (kept.length > 100) {
      dropped += kept.length - 100;
      next.metrics = kept.slice(-100);
    } else {
      next.metrics = kept;
    }
  }

  // config: known scalar fields only, unknown keys dropped.
  if (typeof src.config === "object" && src.config !== null && !Array.isArray(src.config)) {
    const cfg = src.config as Record<string, unknown>;
    for (const key of Object.keys(DEFAULT_CONFIG) as (keyof DegradationConfig)[]) {
      if (typeof cfg[key] === "number") next.config[key] = cfg[key];
    }
    unknownConfigKeys = Object.keys(cfg).filter((k) => !(k in DEFAULT_CONFIG)).length;
  }

  // lastHealthcheck: shape-valid only (numeric score + timestamp).
  const lh = src.lastHealthcheck;
  if (typeof lh === "object" && lh !== null && !Array.isArray(lh)) {
    const { score, timestamp } = lh as Record<string, unknown>;
    if (
      typeof score === "number" &&
      Number.isFinite(score) &&
      typeof timestamp === "number" &&
      Number.isFinite(timestamp)
    ) {
      next.lastHealthcheck = { score, timestamp };
    }
  }

  // Remaining state fields: booleans only.
  if (typeof src.isDegraded === "boolean") next.isDegraded = src.isDegraded;
  if (
    typeof src.commandExitNonzero === "number" &&
    Number.isFinite(src.commandExitNonzero) &&
    src.commandExitNonzero >= 0
  ) {
    next.commandExitNonzero = Math.floor(src.commandExitNonzero);
  }

  if (dropped > 0 || unknownConfigKeys > 0) {
    _log.warn(
      `loadMetrics: sanitized loaded state — dropped ${dropped} metric ` +
        `entr${dropped === 1 ? "y" : "ies"}, ignored ${unknownConfigKeys} unknown ` +
        `config key${unknownConfigKeys === 1 ? "" : "s"} (counts only, content never logged)`,
    );
  }
  return next;
}

export async function loadMetrics(): Promise<void> {
  try {
    const loaded = await loadState<unknown>(degradationFilePath());
    if (loaded) {
      setGlobalState(sanitizeLoadedState(loaded));
    }
  } catch (error) {
    _log.error("Failed to load degradation metrics:", error);
  }
}
