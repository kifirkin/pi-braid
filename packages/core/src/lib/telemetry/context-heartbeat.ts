/**
 * Context Heartbeat Telemetry - one append-only JSONL line per heartbeat tick.
 *
 * LIVE scalar telemetry so the metric-before-implementation rule has a
 * continuous baseline: context tokens/percent/window, RSS + heap, session
 * file size, per-class char deltas since the previous tick, whisper
 * (injected custom_message) pressure, and tokens/sec from the last
 * assistant message.
 *
 * Two hooks feed the same sink:
 *   - Hook 1 (turn-paced): heartbeat-scheduler tick → collectAndEmitContextHeartbeat
 *     (ctx available: full field set).
 *   - Hook 2 (wall-clock, idle-inclusive): watchdog engine check() → a cheap
 *     process-global line wired through the engine's optional `telemetryEmit`
 *     dep (the engine itself stays pure and ctx-free; watchdog/index.ts adds
 *     sessionId/session size/health mode at the wiring point).
 *
 * Design constraints (same scalar-only posture as degradation-detector.ts):
 *   - Entries are SCALAR-ONLY. The sink re-checks every value before the
 *     append (numbers/short strings/boolean/null) — a ctx-shaped object must
 *     never reach the file, so `never spread ctx` is enforced at the
 *     boundary, not just at the builders.
 *   - Sink failures are non-fatal (log + continue): telemetry must never
 *     break a heartbeat tick or a watchdog check.
 *   - No LLM calls anywhere. The entries walk is the context-density
 *     evaluator's template (lib/detection/context-density.ts), bounded by
 *     the same shape checks.
 *   - Per-tick state lives in getExtensionState (per-session, no module-level
 *     let — lib/state/AGENTS.md contract).
 *
 * Sink: <braidDir()>/telemetry/context-heartbeat.jsonl, resolved on every
 * call through braid-paths (a module-load constant would pin the sink to the
 * default tree and ignore BRAID_HOME).
 */

import * as fs from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../core/logger.js";
import { pushRssSample, assessSustainedRssGrowth, RSS_RING_CAP } from "./rss-telemetry.js";
import { getRssBootTelemetry, setRssBootBaseline } from "../state/global-state.js";
import { safeSessionManagerTyped } from "../state/extension-state.js";
import { getContextUsage } from "../detection/context-tiers.js";
import { appendContextHeartbeatLine, MAX_STRING_CHARS } from "./context-heartbeat-sink.js";
import { telemetryState } from "./context-heartbeat-state.js";

export {
  heartbeatTelemetryDir,
  contextHeartbeatFilePath,
  appendContextHeartbeatLine,
} from "./context-heartbeat-sink.js";
export { noteAssistantMessageEnd } from "./context-heartbeat-state.js";
export { getSelfStateSample } from "./context-heartbeat-self-state.js";
export type { SelfStateSample } from "./context-heartbeat-self-state.js";

const log = createLogger("context-heartbeat");

// ── Entry walk (context-density.ts template) ────────────────────────────────

interface ClassCharTotals {
  assistantChars: number;
  toolResultChars: number;
  userChars: number;
  whisperChars: number;
  whisperCount: number;
  totalEntries: number;
}

/** Flatten message content (string | content-array) to a char count. */
function contentChars(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: string; text?: string; thinking?: string; arguments?: unknown };
    if (typeof p.text === "string") n += p.text.length;
    else if (typeof p.thinking === "string") n += p.thinking.length;
    else if (p.type === "toolCall") {
      try {
        n += JSON.stringify(p.arguments ?? {}).length;
      } catch {
        /* unserializable args: count as 0 */
      }
    }
  }
  return n;
}

/** Walk session entries once (density-evaluator template) and total chars
 *  per source class. Injected whispers are `custom_message` entries. */
function classifyEntries(ctx: ExtensionContext): ClassCharTotals {
  const totals: ClassCharTotals = {
    assistantChars: 0,
    toolResultChars: 0,
    userChars: 0,
    whisperChars: 0,
    whisperCount: 0,
    totalEntries: 0,
  };
  let entries: unknown[];
  try {
    entries =
      (ctx.sessionManager as { getEntries?: () => unknown[] } | undefined)?.getEntries?.() ?? [];
  } catch {
    return totals;
  }
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as {
      type?: string;
      message?: unknown;
      customType?: unknown;
      content?: unknown;
    };
    totals.totalEntries++;
    if (e.type === "message" && e.message && typeof e.message === "object") {
      const msg = e.message as { role?: string; content?: unknown };
      const chars = contentChars(msg.content);
      if (msg.role === "assistant") totals.assistantChars += chars;
      else if (msg.role === "toolResult") totals.toolResultChars += chars;
      else if (msg.role === "user") totals.userChars += chars;
      else if (msg.role === "custom") {
        // Custom messages live in context too (whispers/steer injections).
        totals.whisperChars += chars;
        totals.whisperCount++;
      }
    } else if (e.type === "custom_message") {
      totals.whisperCount++;
      totals.whisperChars += contentChars(e.content);
    }
    // Other entry kinds (compaction, custom, label, …) carry no LLM context mass.
  }
  return totals;
}

export interface ContextHeartbeatOptions {
  turnNumber?: number;
  /** Session health mode (passed in — lib/ may not import from extensions/). */
  healthMode?: string;
  /** Line source tag (Hook 1 "heartbeat", Hook 2 "watchdog"). */
  source?: string;
  /** Sink override (tests); defaults to contextHeartbeatFilePath(). */
  sinkFile?: string;
}

/** The collected sample, so the caller can feed recordTurnMetrics real values. */
export interface ContextHeartbeatSample {
  entry: Record<string, number | string | boolean | null>;
  lastAssistantDurationMs: number | null;
  inputTokens: number;
  outputTokens: number;
  tokensPerSec: number | null;
  tpsEma: number | null;
  assistantCharsDelta: number;
  toolResultCharsDelta: number;
  userCharsDelta: number;
  whisperCharsDelta: number;
  whisperCountDelta: number;
  /** The RSS ring after this tick (oldest → newest, ≤ RSS_RING_CAP). */
  rssRing: number[];
  /** Boot-time RSS baseline (first tick of the process), bytes. */
  rssBaselineBytes: number | null;
  /** Sustained-growth verdict (full ring, all >2x baseline). */
  rssSustainedGrowth: boolean;
}

/**
 * Collect the per-tick context/RSS/session telemetry, append it to the JSONL
 * sink, and return the sample for the degradation-detector feed (D2 fix).
 * Never throws; returns whatever was collectable.
 */
export function collectAndEmitContextHeartbeat(
  ctx: ExtensionContext,
  opts: ContextHeartbeatOptions = {},
): ContextHeartbeatSample {
  const s = telemetryState(ctx);

  // Context usage (pi-core agent-session getContextUsage).
  const usage = getContextUsage(ctx);
  const contextTokens = typeof usage?.tokens === "number" ? usage.tokens : null;
  const contextWindow = typeof usage?.contextWindow === "number" ? usage.contextWindow : null;
  const contextPercent = typeof usage?.percent === "number" ? usage.percent : null;

  let rssBytes: number | null = null;
  let heapUsed: number | null = null;
  try {
    const mem = process.memoryUsage();
    rssBytes = mem.rss;
    heapUsed = mem.heapUsed;
  } catch {
    /* keep nulls */
  }

  // ── RSS ring + boot baseline + debug log ─────────────────────
  // Every heartbeat tick pushes one RSS sample onto the per-session ring
  // (capped at RSS_RING_CAP=24) and sets the PROCESS-GLOBAL boot baseline
  // on the first tick of the boot. Each sample logs at debug so the next
  // OOM is diagnosable from logs, not from a photo of a frozen Mac.
  let rssRing: number[] = [];
  let rssBaselineBytes: number | null = null;
  if (rssBytes !== null && rssBytes > 0) {
    setRssBootBaseline(rssBytes);
    rssRing = pushRssSample(s.rssRing, rssBytes);
    const boot = getRssBootTelemetry();
    rssBaselineBytes = boot?.baselineBytes ?? null;
    log.debug(
      `[context-heartbeat] rss=${(rssBytes / 1048576).toFixed(1)}MB ` +
        `ring=${rssRing.length}/${RSS_RING_CAP} ` +
        `baseline=${rssBaselineBytes !== null ? (rssBaselineBytes / 1048576).toFixed(1) + "MB" : "n/a"} ` +
        `sustainedGrowth=${assessSustainedRssGrowth(rssRing, rssBaselineBytes)}`,
    );
  }

  // Session file size (sessionManager already exposes its path).
  let sessionFileSizeBytes: number | null = null;
  let sessionId: string = "?";
  try {
    const sm = safeSessionManagerTyped(ctx);
    const file = sm?.getSessionFile?.();
    if (file) {
      const st = fs.statSync(file, { throwIfNoEntry: false });
      if (st) sessionFileSizeBytes = st.size;
    }
    const sid = (
      sm as unknown as { getSessionId?: () => string | undefined } | undefined
    )?.getSessionId?.();
    if (typeof sid === "string" && sid.length > 0) sessionId = sid;
  } catch {
    /* keep nulls */
  }

  // Model id (bounded string; defensive — model is optional on ctx).
  let model: string;
  try {
    const model_ = (ctx as { model?: { id?: unknown; label?: unknown } }).model;
    const raw =
      typeof model_?.id === "string"
        ? model_.id
        : typeof model_?.label === "string"
          ? model_!.label
          : "";
    model = String(raw).slice(0, MAX_STRING_CHARS);
  } catch {
    model = "";
  }

  // Per-class char totals + deltas since the previous tick.
  const totals = classifyEntries(ctx);
  const assistantCharsDelta = totals.assistantChars - s.lastAssistantChars;
  const toolResultCharsDelta = totals.toolResultChars - s.lastToolResultChars;
  const userCharsDelta = totals.userChars - s.lastUserChars;
  const whisperCharsDelta = totals.whisperChars - s.lastWhisperChars;
  const whisperCountDelta = totals.whisperCount - s.lastWhisperCount;
  const contextTokensDelta =
    contextTokens !== null && s.lastContextTokens !== null
      ? contextTokens - s.lastContextTokens
      : null;

  // Roll the previous-tick state forward.
  s.lastContextTokens = contextTokens;
  s.lastAssistantChars = totals.assistantChars;
  s.lastToolResultChars = totals.toolResultChars;
  s.lastUserChars = totals.userChars;
  s.lastWhisperChars = totals.whisperChars;
  s.lastWhisperCount = totals.whisperCount;

  const entry: Record<string, number | string | boolean | null> = {
    ts: Date.now(),
    source: opts.source ?? "heartbeat",
    sessionId: sessionId.slice(0, MAX_STRING_CHARS),
    model,
    turnNumber: opts.turnNumber ?? null,
    contextTokens,
    contextWindow,
    contextPercent,
    rssBytes,
    heapUsed,
    sessionFileSizeBytes,
    inputTokens: s.lastInputTokens,
    outputTokens: s.lastOutputTokens,
    cacheHitShare: s.lastCacheHitShare !== null ? Math.round(s.lastCacheHitShare * 10) / 10 : null,
    tokensPerSec: s.lastTps !== null ? Math.round(s.lastTps * 10) / 10 : null,
    tpsEma: s.tpsEma !== null ? Math.round(s.tpsEma * 10) / 10 : null,
    contextTokensDelta,
    assistantCharsDelta,
    toolResultCharsDelta,
    userCharsDelta,
    whisperCharsDelta,
    whisperCountTotal: totals.whisperCount,
    whisperCountDelta,
    messageCount: totals.totalEntries,
    healthMode: opts.healthMode ?? null,
  };

  appendContextHeartbeatLine(entry, opts.sinkFile);

  return {
    entry,
    lastAssistantDurationMs: s.lastAssistantDurationMs,
    inputTokens: s.lastInputTokens ?? 0,
    outputTokens: s.lastOutputTokens ?? 0,
    tokensPerSec: s.lastTps,
    tpsEma: s.tpsEma,
    assistantCharsDelta,
    toolResultCharsDelta,
    userCharsDelta,
    whisperCharsDelta,
    whisperCountDelta,
    rssRing,
    rssBaselineBytes,
    rssSustainedGrowth: assessSustainedRssGrowth(rssRing, rssBaselineBytes),
  };
}
