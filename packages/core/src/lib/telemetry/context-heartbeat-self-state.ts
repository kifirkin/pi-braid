/**
 * Context Heartbeat self-state - per-heartbeat self-state sample.
 *
 * Reads live context usage and per-session telemetry state for the heartbeat
 * self-state line; every unavailable metric stays null and renders n/a.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getExtensionState, hasExtensionState } from "../state/extension-state.js";
import { measureLiveUsage, describeUsage } from "../detection/context-usage.js";
import { telemetryState } from "./context-heartbeat-state.js";

// ── self-state sample (Refine-2: every heartbeat self-aware) ────────────

/**
 * The self-state metrics one heartbeat summary line renders.
 * Every field is nullable: an unavailable metric renders "n/a", never zero
 * (zero looks like a healthy reading, n/a says telemetry is
 * missing).
 */
export interface SelfStateSample {
  /** Current context size in tokens (live read, not the last-tick snapshot). */
  contextTokens: number | null;
  /** Percent of the resolved window the same reading fills; null when unmeasured. */
  contextPercent: number | null;
  /**
   * The meter's own provenance word for the two fields above (`measured`,
   * `estimated`, or a measured anchor plus its estimated trailing part). Null
   * when no reading was available. A reader that cannot tell the two apart
   * cannot tell a large context from a badly counted one.
   */
  contextProvenance: string | null;
  /** Cache-hit share, percent 0-100 (last assistant message). */
  cacheHitShare: number | null;
  /** Near-duplicate message count from the context-density evaluator. */
  nearDupCount: number | null;
  /** tok/s trend — the EMA over qualifying assistant messages. */
  tpsEma: number | null;
  /** Total turn-end hygiene ACTs recorded this session (0 when none). */
  hygieneActs: number | null;
}

/**
 * Sample the self-state metrics for the heartbeat self-state line.
 * Reads per-session state keys owned by this module (telemetry) and the
 * context-density evaluator (near-duplicates). Never throws — every read
 * is wrapped; missing state yields null ("n/a" in the rendered line).
 */
export function getSelfStateSample(ctx: ExtensionContext): SelfStateSample {
  const sample: SelfStateSample = {
    contextTokens: null,
    contextPercent: null,
    contextProvenance: null,
    cacheHitShare: null,
    nearDupCount: null,
    tpsEma: null,
    hygieneActs: null,
  };
  try {
    // Context size: live read (compaction-aware session-tree measure), not the
    // last-tick snapshot - a summary rendered right after a slide must not
    // report the pre-slide size.
    //
    // One instrument, and it is this one. Size, percent and provenance come
    // from a single reading here; the provider accessor answers a different
    // question over a different tree (session projection vs branch), and a
    // delivery that prints both is two ages of one fact. When this meter has
    // no reading, the line says n/a rather than borrowing a second opinion:
    // the reader cannot act on a number whose instrument it cannot name.
    const live = measureLiveUsage(ctx);
    if (live) {
      sample.contextTokens = live.tokens;
      sample.contextPercent = live.percent;
      sample.contextProvenance = describeUsage(live);
    }
  } catch {
    /* keep null */
  }
  try {
    const s = telemetryState(ctx);
    sample.cacheHitShare =
      s.lastCacheHitShare !== null ? Math.round(s.lastCacheHitShare * 10) / 10 : null;
    sample.tpsEma = s.tpsEma !== null ? Math.round(s.tpsEma * 10) / 10 : null;
  } catch {
    /* keep nulls */
  }
  try {
    // Near-duplicates: written by context-lifecycle's density evaluator
    // (policy-engine.ts generateDensitySignals) on every before_agent_start.
    // Existence-gated: creating the bucket here would materialize a fake
    // "duplicates: 0" healthy reading — absent state must stay n/a.
    if (hasExtensionState(ctx, "context-density")) {
      const densityState = getExtensionState(ctx, "context-density", () => ({ duplicates: 0 })) as {
        duplicates?: number;
      };
      if (densityState && typeof densityState.duplicates === "number") {
        sample.nearDupCount = densityState.duplicates;
      }
    }
  } catch {
    /* keep null */
  }
  try {
    // Hygiene ACT counters: written by enforcement's turn-end hygiene act.
    // Existence-gated like nearDupCount: absent state stays null ("n/a").
    if (hasExtensionState(ctx, "enforcement")) {
      const enf = getExtensionState(ctx, "enforcement", () => ({})) as {
        contextHygieneActs?: { total?: number };
      };
      const total = enf?.contextHygieneActs?.total;
      if (typeof total === "number") sample.hygieneActs = total;
    }
  } catch {
    /* keep null */
  }
  return sample;
}
