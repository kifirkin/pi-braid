/**
 * Context Heartbeat state - per-session telemetry state and assistant usage.
 *
 * No module-level mutable state: the telemetry state lives in
 * getExtensionState under the telemetry-state key and is read and mutated
 * only through telemetryState below.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getExtensionState } from "../state/extension-state.js";

// ── Per-session telemetry state (getExtensionState — no module-level let) ────

export interface ContextHeartbeatTelemetryState {
  /** Previous tick's context tokens (for growth delta). */
  lastContextTokens: number | null;
  /** Previous tick's per-class char totals + whisper count. */
  lastAssistantChars: number;
  lastToolResultChars: number;
  lastUserChars: number;
  lastWhisperChars: number;
  lastWhisperCount: number;
  /** Last assistant message: LLM-call duration + usage (for tps + metrics). */
  lastAssistantDurationMs: number | null;
  lastInputTokens: number | null;
  lastOutputTokens: number | null;
  /** Cache-hit share of the last assistant message, percent 0-100 (cacheRead/(input+cacheRead)). */
  lastCacheHitShare: number | null;
  lastTps: number | null;
  tpsEma: number | null;
  /** Last RSS_RING_CAP process RSS samples (oldest → newest). */
  rssRing: number[];
}

const TELEMETRY_STATE_KEY = "context-heartbeat-telemetry";

export function telemetryState(ctx: ExtensionContext): ContextHeartbeatTelemetryState {
  return getExtensionState(ctx, TELEMETRY_STATE_KEY, () => ({
    lastContextTokens: null,
    lastAssistantChars: 0,
    lastToolResultChars: 0,
    lastUserChars: 0,
    lastWhisperChars: 0,
    lastWhisperCount: 0,
    lastAssistantDurationMs: null,
    lastInputTokens: null,
    lastOutputTokens: null,
    lastCacheHitShare: null,
    lastTps: null,
    tpsEma: null,
    rssRing: [],
  }));
}

/** Minimum assistant duration to trust a tok/s sample (avoid div-by-tiny). */
const MIN_TPS_DURATION_MS = 250;
/** EMA weight for the new sample. */
const TPS_EMA_ALPHA = 0.3;

/**
 * Record an assistant message_end (Hook 1 feed). message.timestamp is the
 * stream-start proxy (pi-core message_start ≈ message creation), so
 * duration = now - timestamp ≈ the pure API-call window the investigation's
 * Semantics want (excludes tool execution).
 *
 * Self-state (Refine-2): also captures usage.cacheRead — the cache-hit
 * share (cacheRead/(input+cacheRead), percent) is the session's
 * efficiency signature (94-98% while healthy). n/a (null) when the provider
 * does not report cacheRead.
 */
export function noteAssistantMessageEnd(ctx: ExtensionContext, message: unknown): void {
  try {
    if (!message || typeof message !== "object") return;
    const m = message as {
      role?: string;
      timestamp?: number;
      usage?: { input?: number; output?: number; cacheRead?: number };
    };
    if (m.role !== "assistant") return;
    const s = telemetryState(ctx);
    const now = Date.now();
    if (typeof m.timestamp === "number" && m.timestamp > 0) {
      const durationMs = now - m.timestamp;
      if (durationMs > 0) s.lastAssistantDurationMs = durationMs;
    }
    const usage = m.usage;
    if (usage && typeof usage === "object") {
      s.lastInputTokens = typeof usage.input === "number" ? usage.input : s.lastInputTokens;
      const output = typeof usage.output === "number" ? usage.output : null;
      if (output !== null) s.lastOutputTokens = output;
      // Cache-hit share: cacheRead/(input+cacheRead) — both must be
      // present and the denominator positive; otherwise keep null (n/a).
      const cacheRead = typeof usage.cacheRead === "number" ? usage.cacheRead : null;
      if (cacheRead !== null && s.lastInputTokens !== null && s.lastInputTokens + cacheRead > 0) {
        s.lastCacheHitShare = (cacheRead / (s.lastInputTokens + cacheRead)) * 100;
      }
      const dur = s.lastAssistantDurationMs;
      if (output !== null && output >= 1 && dur !== null && dur >= MIN_TPS_DURATION_MS) {
        const tps = output / (dur / 1000);
        s.lastTps = tps;
        s.tpsEma = s.tpsEma === null ? tps : s.tpsEma * (1 - TPS_EMA_ALPHA) + tps * TPS_EMA_ALPHA;
      }
    }
  } catch {
    // telemetry never fatal
  }
}
