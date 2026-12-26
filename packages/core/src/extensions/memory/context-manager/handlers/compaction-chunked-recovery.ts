// Recovery helpers for bounded chunked summarization: per-chunk retry
// constants and backoff, the run cache that memoizes completed chunk
// summaries across an outer retry, the chunk LLM call wrapper, the bounded
// deterministic extract for an unrecoverable chunk, the half split of a
// chunk, the message serializer, and the summary note formatting.

import { createHash } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { estimateMessagesTokens } from "../../../../lib/detection/context-usage.js";
import { callLlm } from "../../../../lib/ai/llm-call.js";
import { log } from "./shared.js";
import {
  CHUNK_CALL_TIMEOUT_MS,
  CHUNK_SPLIT_CALL_BUDGET,
  CHUNK_SUMMARY_MAX_TOKENS,
  groupIntoUnits,
  type SpanChunk,
} from "./compaction-chunked-plan.js";
import { CHUNK_SYSTEM_PROMPT } from "./compaction-chunked-fold.js";

/** Default max attempts per chunk before splitting or deterministic fallback. */
export const CHUNK_RETRY_DEFAULT_ATTEMPTS = 3;
/** Env override for per-chunk attempts (integer, clamped >= 1). */
export const CHUNK_RETRY_ENV_NAME = "BRAID_ARCHIVE_CHUNK_RETRIES";
/** Backoff step for a transient chunk failure: the wait before attempt N is (N - 1) * this. */
export const CHUNK_RETRY_BACKOFF_MS = 500;
/**
 * Message-count floor shared by two bounds: a chunk whose input exceeds it is
 * split in half after its retries are spent (up to CHUNK_SPLIT_EMPTY_MAX_DEPTH
 * levels), and a span whose message count exceeds it is one the range branch
 * never hands to pi-core's default full-span summarizer.
 */
export const CHUNK_DETERMINISTIC_MIN_MESSAGES = 8;
/** Max split levels for an empty/failed chunk before deterministic fallback. */
export const CHUNK_SPLIT_EMPTY_MAX_DEPTH = 3;
/** Deterministic extract size: chars per message of the unrecoverable chunk. */
export const CHUNK_DETERMINISTIC_CHARS_PER_MESSAGE = 120;
/** Floor for the deterministic extract's hard char cap. */
export const CHUNK_DETERMINISTIC_MIN_CHARS = 400;
/** Ceiling for the deterministic extract's hard char cap. */
export const CHUNK_DETERMINISTIC_MAX_CHARS = 4000;

/** Parsed BRAID_ARCHIVE_CHUNK_RETRIES: integer clamped to at least 1. */
export function resolveArchiveChunkRetryAttempts(): number {
  const raw = process.env[CHUNK_RETRY_ENV_NAME];
  if (raw === undefined || raw.trim() === "") return CHUNK_RETRY_DEFAULT_ATTEMPTS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return CHUNK_RETRY_DEFAULT_ATTEMPTS;
  return Math.max(1, parsed);
}

type ChunkRetrySleep = (ms: number, signal?: AbortSignal) => Promise<void>;
let chunkRetrySleepForTest: ChunkRetrySleep | null = null;
/** Test seam: replace the retry backoff sleep so fixtures never wait. */
export function __setChunkRetrySleepForTest(fn: ChunkRetrySleep | null): void {
  chunkRetrySleepForTest = fn;
}

function defaultChunkRetrySleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Sleep between chunk retries, through the test seam when installed. */
export function sleepForChunkRetry(ms: number, signal?: AbortSignal): Promise<void> {
  return (chunkRetrySleepForTest ?? defaultChunkRetrySleep)(ms, signal);
}

/** Per-run memo of completed chunk summaries (survives an outer retry). */
export interface ChunkSummaryRunCacheEntry {
  /** Uncompleted worklist at the point the chain stopped (failed chunk at head). */
  pending: ChunkWorkItem[];
  completed: number;
  running: string | undefined;
  usage: { input: number; output: number; totalTokens: number };
  usageSeen: boolean;
  unmergedParts: number[];
  refusedFoldParts: number[];
  elidedFoldParts: { part: number; elided: number }[];
  fallbackChunks: { part: number; messages: number; chars: number }[];
}

export interface ChunkSummaryRunCache {
  entries: Map<string, ChunkSummaryRunCacheEntry>;
}

/** Create a run cache a caller can pass to reuse completed chunk summaries. */
export function createChunkSummaryRunCache(): ChunkSummaryRunCache {
  return { entries: new Map() };
}

const defaultRunCaches = new WeakMap<object, ChunkSummaryRunCache>();

/** The ctx-scoped run cache used when the caller supplies none. */
export function getDefaultRunCache(ctx: ExtensionContext): ChunkSummaryRunCache {
  const key = ctx as unknown as object;
  let cache = defaultRunCaches.get(key);
  if (!cache) {
    cache = createChunkSummaryRunCache();
    defaultRunCaches.set(key, cache);
  }
  return cache;
}

/** Stable cache key for one span, anchor, and starting running summary. */
export function computeChunkRunKey(
  span: readonly unknown[],
  anchor: { topic: string; summary: string } | undefined,
  running: string | undefined,
): string {
  const hash = createHash("sha256");
  hash.update(serializeSpanForChunk(span));
  hash.update("\n--anchor--\n");
  hash.update(anchor ? `${anchor.topic}\n${anchor.summary}` : "");
  hash.update("\n--running--\n");
  hash.update(running ?? "");
  return hash.digest("hex");
}

export interface ChunkCallSuccess {
  text: string;
  stopReason?: string;
  usage?: { input?: number; output?: number; totalTokens?: number };
}

export type ChunkCallOutcome =
  | ({ kind: "text" } & ChunkCallSuccess)
  | { kind: "failure"; error: string; aborted: boolean };

export interface ChunkWorkItem {
  chunk: SpanChunk;
  depth: number;
}

/** A failure the retry loop may repeat; `aborted` means the cycle's own signal
 * fired, which stops the chain instead of retrying or synthesizing a summary. */
export async function invokeChunkCall(params: {
  model: NonNullable<ExtensionContext["model"]>;
  apiKey: string | undefined;
  prompt: string;
  signal?: AbortSignal;
}): Promise<ChunkCallOutcome> {
  try {
    const result = await callLlm(params.model, params.apiKey, CHUNK_SYSTEM_PROMPT, params.prompt, {
      maxTokens: CHUNK_SUMMARY_MAX_TOKENS,
      reasoning: "off",
      timeoutMs: CHUNK_CALL_TIMEOUT_MS,
      signal: params.signal,
    });
    if ("error" in result) {
      return { kind: "failure", error: result.error, aborted: params.signal?.aborted === true };
    }
    const text = (result.text ?? "").trim();
    if (!text) {
      return {
        kind: "failure",
        error: "returned an empty summary",
        aborted: params.signal?.aborted === true,
      };
    }
    return { kind: "text", text, stopReason: result.stopReason, usage: result.usage };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      kind: "failure",
      error: `threw: ${message}`,
      aborted: params.signal?.aborted === true,
    };
  }
}

/**
 * Bounded deterministic extract for a chunk the model could not summarize:
 * key user asks plus file and tool identifiers, hard-capped at a char budget
 * proportional to the chunk's message count (floor 400, ceiling 4000).
 */
export function buildDeterministicChunkExtract(messages: readonly unknown[]): string {
  const neutralMessages = Math.max(1, messages.length);
  const maxChars = Math.max(
    CHUNK_DETERMINISTIC_MIN_CHARS,
    Math.min(
      CHUNK_DETERMINISTIC_MAX_CHARS,
      neutralMessages * CHUNK_DETERMINISTIC_CHARS_PER_MESSAGE,
    ),
  );
  const serialized = serializeSpanForChunk(messages);
  const asks: string[] = [];
  const identifiers = new Set<string>();
  for (const line of serialized.split("\n")) {
    if (line.startsWith("user: ")) {
      const ask = line.slice(6).trim();
      if (ask) asks.push(ask);
    }
  }
  for (const match of serialized.matchAll(/[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)+/g)) {
    if (identifiers.size >= 40) break;
    identifiers.add(match[0]);
  }
  for (const match of serialized.matchAll(
    /[A-Za-z0-9_.-]+\.(?:ts|tsx|js|mjs|cjs|json|md|sh|py|go|rs|css|html|yml|yaml)\b/g,
  )) {
    if (identifiers.size >= 60) break;
    identifiers.add(match[0]);
  }
  for (const match of serialized.matchAll(/\[tool (?:call|result):\s*([A-Za-z0-9_.:-]+)/g)) {
    if (identifiers.size >= 70) break;
    identifiers.add(`tool:${match[1]}`);
  }
  const lines: string[] = [
    `[deterministic extract for ${messages.length} unsummarized message(s): key user asks + file/tool identifiers]`,
  ];
  let used = lines[0].length;
  const pushLine = (line: string) => {
    if (used + 1 + line.length > maxChars) return false;
    lines.push(line);
    used += 1 + line.length;
    return true;
  };
  if (asks.length > 0) {
    if (pushLine("Key user asks:")) {
      for (const ask of asks) {
        if (!pushLine(`- ${ask.slice(0, 160)}`)) break;
      }
    }
  }
  if (identifiers.size > 0) {
    if (pushLine("File and tool identifiers:")) {
      for (const identifier of identifiers) {
        if (!pushLine(`- ${identifier}`)) break;
      }
    }
  }
  let out = lines.join("\n");
  if (out.length > maxChars) {
    out = `${out.slice(0, Math.max(0, maxChars - 20))}\n[truncated]`;
  }
  return out;
}

/**
 * Split a chunk into two halves for the empty-summary recovery: by units when
 * the chunk has more than one (keeps a tool call glued to its results), else
 * by message count. Returns null for a single-message chunk (nothing to split).
 */
export function splitChunkInHalf(chunk: SpanChunk): [SpanChunk, SpanChunk] | null {
  const units = groupIntoUnits(chunk.messages);
  if (units.length >= 2) {
    const mid = Math.ceil(units.length / 2);
    const halfA = units.slice(0, mid).flat() as unknown[];
    const halfB = units.slice(mid).flat() as unknown[];
    if (halfA.length > 0 && halfB.length > 0) {
      return [
        { messages: halfA, estimatedTokens: estimateMessagesTokens(halfA) },
        { messages: halfB, estimatedTokens: estimateMessagesTokens(halfB) },
      ];
    }
  }
  if (chunk.messages.length >= 2) {
    const mid = Math.ceil(chunk.messages.length / 2);
    const halfA = chunk.messages.slice(0, mid);
    const halfB = chunk.messages.slice(mid);
    return [
      { messages: halfA, estimatedTokens: estimateMessagesTokens(halfA) },
      { messages: halfB, estimatedTokens: estimateMessagesTokens(halfB) },
    ];
  }
  return null;
}

/** How a chunk that spent its retries is recovered: split into halves, or a deterministic extract. */
export type FailedChunkRecovery =
  | { action: "split"; items: [ChunkWorkItem, ChunkWorkItem] }
  | { action: "fallback"; extract: string };

/**
 * Recover a chunk whose call retries are spent: split a large chunk in half
 * (depth-capped) before declaring it unrecoverable, or cover it with the
 * bounded deterministic extract. Splitting the input is the proven recovery
 * for a chunk the model cannot summarize.
 */
export function recoverFailedChunk(params: {
  chunk: SpanChunk;
  depth: number;
  partIndex: number;
  partCount: number;
  attempts: number;
  lastError: string;
  logPrefix: string;
}): FailedChunkRecovery {
  const { chunk, depth, partIndex, partCount, attempts, lastError, logPrefix } = params;
  const halves =
    chunk.messages.length > CHUNK_DETERMINISTIC_MIN_MESSAGES && depth < CHUNK_SPLIT_EMPTY_MAX_DEPTH
      ? splitChunkInHalf(chunk)
      : null;
  if (halves) {
    const [halfA, halfB] = halves;
    log.warn(
      `[context-manager] ${logPrefix} chunk ${partIndex}/${partCount} failed after ` +
        `${attempts} attempt(s) (${lastError}); splitting ${chunk.messages.length} messages into ` +
        `${halfA.messages.length}+${halfB.messages.length} and retrying ` +
        `(split depth ${depth + 1}/${CHUNK_SPLIT_EMPTY_MAX_DEPTH})`,
    );
    return {
      action: "split",
      items: [
        { chunk: halfA, depth: depth + 1 },
        { chunk: halfB, depth: depth + 1 },
      ],
    };
  }
  const extract = buildDeterministicChunkExtract(chunk.messages);
  log.error(
    `[context-manager] ${logPrefix} chunk ${partIndex}/${partCount} unrecoverable after ` +
      `${attempts} attempt(s) (${lastError}) - covering it with a bounded deterministic ` +
      `extract (${chunk.messages.length} msgs -> ${extract.length} chars); the span is NOT ` +
      `handed to pi-core's default summarization`,
  );
  return { action: "fallback", extract };
}

/** How a non-material length-stop is recovered: accept the partial, keep the
 * fold unmerged, or split the chunk's units and retry. */
export type LengthStopRecovery =
  | { action: "accept"; text: string }
  | { action: "unmerged" }
  | { action: "split"; items: [ChunkWorkItem, ChunkWorkItem] };

/**
 * Recover a length-stopped chunk whose running fold is not the cause: accept
 * the partial generation, or split the chunk's units in half. The partial text
 * is the merged summary as far as the generation got - honest, bounded, and
 * strictly better than aborting the cycle (a cancel leaves the session unable
 * to compact at all). Overwriting the fold with text shorter than the fold's
 * own length would erase a summary that already landed (the cut happened
 * before the fold was reproduced), so keep the fold and mark the part unmerged.
 */
export function recoverFromLengthStop(params: {
  units: unknown[][];
  text: string;
  foldChars: number;
  depth: number;
  partIndex: number;
  partCount: number;
  callsUsed: number;
  logPrefix: string;
}): LengthStopRecovery {
  const { units, text, foldChars, depth, partIndex, partCount, callsUsed, logPrefix } = params;
  if (units.length < 2) {
    if (foldChars > 0 && text.length < foldChars) {
      log.warn(
        `[context-manager] ${logPrefix} chunk ${partIndex}/${partCount} hit its own token cap ` +
          `and its partial merge (${text.length} chars) is shorter than the running fold ` +
          `(${foldChars} chars) - keeping the fold, recording the part as unmerged`,
      );
      return { action: "unmerged" };
    }
    log.warn(
      `[context-manager] ${logPrefix} chunk ${partIndex}/${partCount} hit its own token cap ` +
        `(stopReason length) with nothing left to split - accepting the partial merge ` +
        `(${text.length} chars)`,
    );
    return { action: "accept", text };
  }
  // Units are message arrays; the chunk carries a flat message list (as
  // planChunks does), so the halves are flattened before re-entry.
  const halfA = units.slice(0, Math.ceil(units.length / 2)).flat() as unknown[];
  const halfB = units.slice(Math.ceil(units.length / 2)).flat() as unknown[];
  log.warn(
    `[context-manager] ${logPrefix} chunk ${partIndex}/${partCount} hit its own token cap ` +
      `(stopReason length); splitting ${units.length} units into ${halfA.length}+${halfB.length} and retrying ` +
      `(${callsUsed}/${CHUNK_SPLIT_CALL_BUDGET} calls used)`,
  );
  return {
    action: "split",
    items: [
      { chunk: { messages: halfA, estimatedTokens: estimateMessagesTokens(halfA) }, depth },
      { chunk: { messages: halfB, estimatedTokens: estimateMessagesTokens(halfB) }, depth },
    ],
  };
}

/**
 * Format the final summary notes from the chain's per-part bookkeeping: kept
 * folds, refused or elided fold reductions, and deterministic fallbacks.
 */
export function buildChunkedSummaryNotes(state: {
  unmergedParts: number[];
  refusedFoldParts: number[];
  elidedFoldParts: { part: number; elided: number }[];
  fallbackChunks: { part: number; messages: number; chars: number }[];
}): string[] {
  const { unmergedParts, refusedFoldParts, elidedFoldParts, fallbackChunks } = state;
  const notes: string[] = [];
  if (unmergedParts.length > 0) {
    notes.push(
      `part(s) ${unmergedParts.join(", ")} of this span were not merged - their summarization ` +
        "generations were cut before they reproduced the running summary. The full span stays in " +
        "the append-only session file.",
    );
  }
  if (refusedFoldParts.length > 0) {
    notes.push(
      `the running fold could not be compressed at part(s) ${refusedFoldParts.join(", ")} - the ` +
        "rewrite was length-stopped or below the keep floor, so the fold was reduced " +
        "deterministically instead.",
    );
  }
  if (elidedFoldParts.length > 0) {
    const totalElided = elidedFoldParts.reduce((sum, e) => sum + e.elided, 0);
    const parts = elidedFoldParts.map((e) => e.part).join(", ");
    notes.push(
      `the running summary was elided deterministically at part(s) ${parts}: ${totalElided} ` +
        "characters from the middle were dropped (head and tail kept) to bring the fold below " +
        "its budget. The elided text stays in the append-only session file.",
    );
  }
  if (fallbackChunks.length > 0) {
    const parts = fallbackChunks.map((f) => f.part).join(", ");
    const totalMessages = fallbackChunks.reduce((sum, f) => sum + f.messages, 0);
    notes.push(
      `part(s) ${parts} (${totalMessages} message(s)) could not be summarized by the model after ` +
        "retries and were covered by a bounded deterministic extract (key user asks and " +
        "file/tool identifiers) rather than handing the span to pi-core's default summarizer. " +
        "The full text stays in the append-only session file.",
    );
  }
  return notes;
}

/**
 * Serialize one chunk's messages for the summarizer, with the same
 * truncation discipline pi-core applies to compaction input: toolResult
 * content is cut at 2000 chars, then the whole block is JSON-embedded in the
 * prompt so structural roles survive the text-only call.
 */
export function serializeSpanForChunk(messages: readonly unknown[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    const m = message as {
      role?: string;
      content?: unknown;
      toolName?: string;
      toolCallId?: string;
    };
    const role = m?.role ?? "unknown";
    let text = "";
    if (typeof m?.content === "string") {
      text = m.content;
    } else if (Array.isArray(m?.content)) {
      text = (
        m.content as Array<{
          type?: string;
          text?: string;
          name?: string;
          arguments?: unknown;
          output?: unknown;
        }>
      )
        .map((c) => {
          if (c?.type === "text" && typeof c.text === "string") return c.text;
          if (c?.type === "toolCall")
            return `[tool call: ${c.name ?? "?"} ${JSON.stringify(c.arguments ?? {}).slice(0, 400)}]`;
          if (c?.type === "image") return "[image]";
          return `[${c?.type ?? "block"}]`;
        })
        .join("\n");
    }
    if (role === "toolResult") {
      text = `[tool result: ${m.toolName ?? "?"}] ${text}`;
    }
    if (text.length > 2000) text = `${text.slice(0, 2000)}…[truncated]`;
    lines.push(`${role}: ${text}`);
  }
  return lines.join("\n");
}
