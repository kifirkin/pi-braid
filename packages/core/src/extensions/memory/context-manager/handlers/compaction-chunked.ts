// Bounded chunked summarization.
//
// One summarization request that swallows an oversized span dies on the output
// token cap: pi-ai clamps the request's max_tokens to window - estimate(prompt)
// - 4096 (simple-options.js:6-12), and a 185-message span in one call with
// xhigh reasoning billed inside the same budget is length-stopped before the
// summary completes ("Summarization failed: generation hit the token cap and
// the summary is incomplete"). This module owns the bounded alternative: split
// the span into units (an assistant tool-call turn glued to its toolResults),
// pack the units into chunks under a per-call input cap, and summarize
// successively — each chunk's prompt carries the running summary, the previous
// compaction summary, and the user anchor, and its output becomes the next
// running summary. Every request is then bounded on both the input side (chunk
// cap) and the output side (its own fixed budget, reasoning off).
//
// The fold grows: each call's output becomes the next call's running summary,
// so a span whose accumulated summary reaches the output budget length-stops
// every later chunk no matter how small that chunk's own input is. Splitting a
// chunk's INPUT cannot shrink the FOLD, so a fold that survives its own
// rewrite burns the call budget down to a single unit and aborts. A
// length-stop on a material fold therefore runs the fold-shrink rung first:
// one bounded rewrite attempt (accepted only when it is not itself
// length-stopped and keeps at least half the fold), then - whichever way the
// rewrite went - a deterministic head-and-tail reduction that lands the fold
// strictly below CHUNK_FOLD_TARGET_TOKENS with no model call and names the
// elision in the summary. The retry merge then cannot hit the same fold wall.
// Only when the fold is not the cause (below the material share) does the
// ladder split the chunk's units (the content-dense class the split recovers,
// 60-unit chunks into 30+30) or accept the partial merge, keeping the running
// fold untouched when that partial text is shorter than the fold. Only a call
// budget exhausted with work left is a summary-cap failure - and so is a span
// the bounded shape cannot cover at all (more chunks than the hard ceiling):
// both mean the bounded summarizer cannot serve this span, the one class that
// must never be handed to the unbounded single-call summarizer.
//
// The implementation lives in two sibling parts: compaction-chunked-plan.ts
// owns the sizing constants and chunk planning (groupIntoUnits, planChunks,
// findPreviousSummary), and compaction-chunked-fold.ts owns the prompts and
// the fold-shrink rung (compressRunningSummary, reduceFoldDeterministically,
// shrinkRunningFold). This module owns the chain (summarizeSpanInChunks), the
// message serializer, and the forced-failure test seam, and re-exports every
// public name of the parts.
//
// A chunk that returns an error result, throws, or returns an empty/whitespace
// summary is retried with short linear backoff (BRAID_ARCHIVE_CHUNK_RETRIES,
// default 3 attempts, clamped >= 1) instead of aborting the chain and
// discarding completed summaries. A chunk still failing after its retries splits
// in half (by units, depth-capped at CHUNK_SPLIT_EMPTY_MAX_DEPTH) while its
// message count exceeds CHUNK_DETERMINISTIC_MIN_MESSAGES; otherwise a bounded
// deterministic extract covers only that chunk, appended to the running summary
// so the archive still lands complete. Completed chunk summaries are memoized
// per run (ctx-scoped cache, or a caller-supplied one), so a retry of the
// whole chain (e.g. the range branch's summary-cap cycle) resumes from the
// first uncompleted chunk rather than re-sending finished chunks to the model.

import { createHash } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import { estimateMessagesTokens, resolveWindow } from "../../../../lib/detection/context-usage.js";
import { callLlm } from "../../../../lib/ai/llm-call.js";
import { log, getCmState } from "./shared.js";
import { notifyCompactionProgress } from "./compaction-watchdog.js";
import {
  CHUNK_CALL_TIMEOUT_MS,
  CHUNK_COUNT_MAX,
  CHUNK_FOLD_CHARS_PER_TOKEN,
  CHUNK_FOLD_TARGET_TOKENS,
  CHUNK_SPLIT_CALL_BUDGET,
  CHUNK_SUMMARY_MAX_TOKENS,
  findPreviousSummary,
  groupIntoUnits,
  planChunks,
  type SpanChunk,
} from "./compaction-chunked-plan.js";
import {
  CHUNK_SYSTEM_PROMPT,
  buildChunkUserPrompt,
  shrinkRunningFold,
} from "./compaction-chunked-fold.js";

export {
  CHUNK_FOLD_MATERIAL_SHARE,
  CHUNK_MAX_MESSAGES,
  CHUNK_INPUT_TOKEN_FRACTION,
  CHUNK_MIN_INPUT_TOKENS,
  CHUNK_SUMMARY_MAX_TOKENS,
  CHUNK_FOLD_COMPRESS_MAX_TOKENS,
  CHUNK_FOLD_MIN_KEEP_SHARE,
  CHUNK_FOLD_TARGET_TOKENS,
  CHUNK_FOLD_CHARS_PER_TOKEN,
  CHUNK_COUNT_MAX,
  CHUNK_CALL_TIMEOUT_MS,
  CHUNK_SPLIT_CALL_BUDGET,
  groupIntoUnits,
  planChunks,
  findPreviousSummary,
} from "./compaction-chunked-plan.js";
export { __reduceFoldForTest } from "./compaction-chunked-fold.js";

export interface ChunkedSummaryResult {
  summary: string;
  chunkCount: number;
  spanMessages: number;
  spanTokens: number;
  usage: Usage | undefined;
  /** Parts the model could not summarize that the bounded deterministic
   * extract covered instead of failing the cycle. */
  deterministicFallbackParts?: number[];
}

/** Error variant of the chunked summary. failureClass marks the cycle's
 * failure class where the chunked path itself knows it (summary-cap, or a
 * chunk the bounded path could not cover at all); callers route on it instead
 * of re-parsing the text. */
export interface ChunkedSummaryError {
  error: string;
  failureClass?: "summary-cap" | "chunk-unrecoverable";
}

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

function sleepForChunkRetry(ms: number, signal?: AbortSignal): Promise<void> {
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

function getDefaultRunCache(ctx: ExtensionContext): ChunkSummaryRunCache {
  const key = ctx as unknown as object;
  let cache = defaultRunCaches.get(key);
  if (!cache) {
    cache = createChunkSummaryRunCache();
    defaultRunCaches.set(key, cache);
  }
  return cache;
}

function computeChunkRunKey(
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

interface ChunkCallSuccess {
  text: string;
  stopReason?: string;
  usage?: { input?: number; output?: number; totalTokens?: number };
}

type ChunkCallOutcome =
  | ({ kind: "text" } & ChunkCallSuccess)
  | { kind: "failure"; error: string; aborted: boolean };

interface ChunkWorkItem {
  chunk: SpanChunk;
  depth: number;
}

/** A failure the retry loop may repeat; `aborted` means the cycle's own signal
 * fired, which stops the chain instead of retrying or synthesizing a summary. */
async function invokeChunkCall(params: {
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
function splitChunkInHalf(chunk: SpanChunk): [SpanChunk, SpanChunk] | null {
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

/**
 * Test seam: force the chunked summary to report a class without running the
 * chain. Mirrors the codebase's other __set*ForTest seams. The controller's
 * never-block rung (the deterministic cut after a bounded summarizer failure)
 * is otherwise unreachable from a test: the length-stop ladder completes a
 * chain in-process instead of failing the cycle.
 */
let forcedFailureForTest: "summary-cap" | null = null;
export function __setChunkedSummaryFailureForTest(failure: "summary-cap" | null): void {
  forcedFailureForTest = failure;
}

/**
 * Summarize a span in bounded chunks with reasoning off, split-on-cap: a
 * chunk whose generation is length-stopped splits into two unit-halves that
 * re-enter the worklist and retry (the whole-chain abort on one capped chunk
 * is gone), under the hard CHUNK_SPLIT_CALL_BUDGET. A chunk whose call fails
 * (error result, thrown error, or empty summary) is retried per chunk with
 * short backoff, then split in half while it is over the message floor, then
 * covered by a bounded deterministic extract; completed chunk summaries are
 * memoized for the run so an outer retry resumes where the chain stopped.
 * Returns the final merged summary, or { error, failureClass? }; a
 * summary-cap-class failureClass tells the caller to fail the cycle honestly
 * (never to hand the span to pi-core's unbounded single-call summarizer, which
 * is the one recovery that cannot work for the class that made the bounded path
 * necessary). Abort honesty: a watchdog cancel between chunks stops the
 * chain instead of feeding a dead cycle.
 */
export async function summarizeSpanInChunks(params: {
  ctx: ExtensionContext;
  span: readonly unknown[];
  anchor?: { topic: string; summary: string };
  /** Summary from the previous compaction (pi-core's prepared previousSummary); falls back to a branch walk. */
  previousSummary?: string;
  /** Cycle abort signal (session_before_compact carries pi-core's compaction controller). */
  signal?: AbortSignal;
  logPrefix: string;
  /** Optional memo shared across outer retries; defaults to the ctx-scoped cache. */
  runCache?: ChunkSummaryRunCache;
}): Promise<ChunkedSummaryResult | ChunkedSummaryError> {
  const { ctx, span, anchor, signal, logPrefix } = params;
  if (forcedFailureForTest) {
    return {
      error: `forced ${forcedFailureForTest} failure (test seam)`,
      failureClass: forcedFailureForTest,
    };
  }
  const model = ctx.model;
  if (!model) return { error: "no model available for the chunked summary" };
  const window = resolveWindow(ctx?.model?.contextWindow).contextWindow;
  const chunks = planChunks(span, window);
  if (!chunks) {
    // Over the chunk ceiling: the bounded shape cannot cover this span. The
    // class is the one an exhausted split budget carries, because the recovery
    // is the same - fail the cycle honestly, never hand the span to pi-core's
    // unbounded single-call summarizer, which cannot serve a span the bounded
    // path could not fit.
    return {
      error: `span needs more than ${CHUNK_COUNT_MAX} chunks (est. ${estimateMessagesTokens(span)} tokens) - not chunkable within the bounded call shape`,
      failureClass: "summary-cap",
    };
  }
  if (chunks.length === 0) return { error: "empty span" };

  let apiKey: string | undefined;
  try {
    apiKey = await (
      ctx.modelRegistry as
        | {
            getApiKeyForProvider?: (provider: string) => Promise<string | undefined>;
          }
        | undefined
    )?.getApiKeyForProvider?.(model.provider);
  } catch {
    apiKey = undefined; // degraded auth - the call will surface its own error
  }

  let running: string | undefined = params.previousSummary;
  if (!running) {
    try {
      const branch =
        (
          ctx.sessionManager as { getBranch?: () => Array<{ type?: string; summary?: unknown }> }
        ).getBranch?.() ?? [];
      running = findPreviousSummary(branch);
    } catch {
      running = undefined;
    }
  }

  const spanMessages = span.length;
  const spanTokens = estimateMessagesTokens(span);
  // callLlm reports only input/output/totalTokens (no cache/cost fields), so
  // the accumulated usage zero-fills those and the report states the gap.
  const usage: Usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  let usageSeen = false;

  // Worklist of remaining chunks. A length-stopped chunk splits into two
  // unit-halves that re-enter the FRONT of the list (sequential chain, the
  // running-summary fold stays order-preserving) and retry — the split-on-cap
  // mechanism. callsUsed counts every callLlm invocation against
  // CHUNK_SPLIT_CALL_BUDGET; partIndex/partCount track the live worklist so
  // the prompt's "part X of Y" stays true after splits.
  let pending: ChunkWorkItem[] = chunks.map((chunk) => ({ chunk, depth: 0 }));
  let callsUsed = 0;
  let completed = 0;
  // Parts whose generation was cut before it reproduced the running fold: the
  // span is still covered by the session file, but this summary does not carry
  // them, and saying so is the honest half of the acceptance rule.
  const unmergedParts: number[] = [];
  // Parts whose fold-compression rewrite was refused (length-stopped or below
  // the keep floor): the fold was reduced deterministically there, and the
  // note must distinguish that from a compression that landed.
  const refusedFoldParts: number[] = [];
  // Parts whose fold was elided by the deterministic reduction, with the
  // characters dropped from its middle. The note names the loss.
  const elidedFoldParts: { part: number; elided: number }[] = [];
  // Parts the model could not summarize after retries and splits: covered by
  // the bounded deterministic extract rather than failing the cycle.
  const fallbackChunks: { part: number; messages: number; chars: number }[] = [];

  const maxAttempts = resolveArchiveChunkRetryAttempts();
  const runCache = params.runCache ?? getDefaultRunCache(ctx);
  const runKey = computeChunkRunKey(span, anchor, params.previousSummary);
  const resumed = runCache.entries.get(runKey);
  if (resumed) {
    pending = resumed.pending.slice();
    completed = resumed.completed;
    running = resumed.running;
    usageSeen = resumed.usageSeen;
    usage.input = resumed.usage.input;
    usage.output = resumed.usage.output;
    usage.totalTokens = resumed.usage.totalTokens;
    unmergedParts.push(...resumed.unmergedParts);
    refusedFoldParts.push(...resumed.refusedFoldParts);
    elidedFoldParts.push(...resumed.elidedFoldParts);
    fallbackChunks.push(...resumed.fallbackChunks);
    log.info(
      `[context-manager] ${logPrefix} resuming after ${completed}/${chunks.length} memoized ` +
        `chunk summary(ies); ${pending.length} chunk(s) left`,
    );
  }
  const memoizeRun = (): void => {
    runCache.entries.set(runKey, {
      pending: pending.slice(),
      completed,
      running,
      usage: { input: usage.input, output: usage.output, totalTokens: usage.totalTokens },
      usageSeen,
      unmergedParts: [...unmergedParts],
      refusedFoldParts: [...refusedFoldParts],
      elidedFoldParts: elidedFoldParts.map((e) => ({ ...e })),
      fallbackChunks: fallbackChunks.map((f) => ({ ...f })),
    });
  };
  const failWith = (
    error: string,
    failureClass?: ChunkedSummaryError["failureClass"],
  ): ChunkedSummaryError => {
    memoizeRun();
    return failureClass ? { error, failureClass } : { error };
  };

  while (pending.length > 0) {
    try {
      if (getCmState(ctx).cancelSource === "watchdog") {
        return failWith("chunked summary aborted mid-chain (watchdog cancel)");
      }
    } catch {
      /* state unavailable - continue the chain */
    }
    if (callsUsed >= CHUNK_SPLIT_CALL_BUDGET) {
      return failWith(
        `split call budget exhausted after ${callsUsed} call(s) ` +
          `(${completed} chunk summary(ies) landed) - span not chunkable within the bounded call shape`,
        "summary-cap",
      );
    }
    const item = pending.shift() as ChunkWorkItem;
    const chunk = item.chunk;
    const partCount = completed + pending.length + 1;
    const partIndex = completed + 1;

    // Per-chunk retry: a thrown error, an error result, or an empty summary is
    // transient until the attempt ceiling says otherwise (BRAID_ARCHIVE_CHUNK_RETRIES,
    // default CHUNK_RETRY_DEFAULT_ATTEMPTS, clamped >= 1). Short linear backoff.
    let outcome: ChunkCallOutcome | undefined;
    let lastError = "";
    let attempts = 0;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (attempt > 1) {
        const delayMs = CHUNK_RETRY_BACKOFF_MS * (attempt - 1);
        log.warn(
          `[context-manager] ${logPrefix} chunk ${partIndex}/${partCount} failed (${lastError}) - ` +
            `retrying in ${delayMs}ms (attempt ${attempt}/${maxAttempts})`,
        );
        await sleepForChunkRetry(delayMs, signal);
        if (signal?.aborted) {
          pending.unshift(item);
          return failWith(`chunked summary aborted during chunk ${partIndex}/${partCount} backoff`);
        }
        try {
          if (getCmState(ctx).cancelSource === "watchdog") {
            pending.unshift(item);
            return failWith("chunked summary aborted mid-chain (watchdog cancel)");
          }
        } catch {
          /* state unavailable - continue the chain */
        }
        if (callsUsed >= CHUNK_SPLIT_CALL_BUDGET) {
          pending.unshift(item);
          return failWith(
            `split call budget exhausted after ${callsUsed} call(s) ` +
              `(${completed} chunk summary(ies) landed) - span not chunkable within the bounded call shape`,
            "summary-cap",
          );
        }
      }
      const serialized = serializeSpanForChunk(chunk.messages);
      const prompt = buildChunkUserPrompt({
        partIndex,
        partCount,
        serialized,
        runningSummary: running,
        anchor,
      });
      log.info(
        `[context-manager] ${logPrefix} chunk ${partIndex}/${partCount}: ` +
          `${chunk.messages.length} msgs, ~${chunk.estimatedTokens} tokens est, ` +
          `maxTokens ${CHUNK_SUMMARY_MAX_TOKENS}, reasoning off` +
          (attempt > 1 ? ` (attempt ${attempt}/${maxAttempts})` : ""),
      );
      callsUsed++;
      attempts = attempt;
      outcome = await invokeChunkCall({ model, apiKey, prompt, signal });
      if (outcome.kind === "text") break;
      lastError = outcome.error;
      // An aborted call is the cycle's own cancel: never retry it and never
      // synthesize a summary from a chain the user or watchdog stopped.
      if (outcome.aborted) break;
    }

    if (!outcome || outcome.kind !== "text") {
      const aborted = outcome?.kind === "failure" && outcome.aborted;
      if (aborted) {
        pending.unshift(item);
        return failWith(`chunk ${partIndex}/${partCount} failed: ${lastError}`);
      }
      // Retries spent on an empty or failed summary: split a large chunk in
      // half (depth-capped) before declaring it unrecoverable. Splitting the
      // input is the proven recovery for a chunk the model cannot summarize.
      const halves =
        chunk.messages.length > CHUNK_DETERMINISTIC_MIN_MESSAGES &&
        item.depth < CHUNK_SPLIT_EMPTY_MAX_DEPTH
          ? splitChunkInHalf(chunk)
          : null;
      if (halves) {
        const [halfA, halfB] = halves;
        log.warn(
          `[context-manager] ${logPrefix} chunk ${partIndex}/${partCount} failed after ` +
            `${attempts} attempt(s) (${lastError}); splitting ${chunk.messages.length} messages into ` +
            `${halfA.messages.length}+${halfB.messages.length} and retrying ` +
            `(split depth ${item.depth + 1}/${CHUNK_SPLIT_EMPTY_MAX_DEPTH})`,
        );
        pending.unshift(
          { chunk: halfA, depth: item.depth + 1 },
          { chunk: halfB, depth: item.depth + 1 },
        );
        continue;
      }
      // Unrecoverable chunk: keep the already-completed chunk summaries and
      // cover only this chunk with a clearly-labelled bounded deterministic
      // extract. The span still lands a complete archive; it is never handed
      // to pi-core's unbounded default summarizer.
      const extract = buildDeterministicChunkExtract(chunk.messages);
      log.error(
        `[context-manager] ${logPrefix} chunk ${partIndex}/${partCount} unrecoverable after ` +
          `${attempts} attempt(s) (${lastError}) - covering it with a bounded deterministic ` +
          `extract (${chunk.messages.length} msgs -> ${extract.length} chars); the span is NOT ` +
          `handed to pi-core's default summarization`,
      );
      running = running ? `${running}\n\n${extract}` : extract;
      fallbackChunks.push({
        part: partIndex,
        messages: chunk.messages.length,
        chars: extract.length,
      });
      completed++;
      if (pending.length > 0) notifyCompactionProgress(ctx);
      continue;
    }

    const result: ChunkCallSuccess = outcome;
    const text = result.text;
    if (result.stopReason === "length") {
      // Two distinct causes wear the same stopReason and need opposite
      // recoveries. (i) The FOLD overflowed the output budget: the generation
      // IS the merged running summary ("output only that summary"), so once
      // the fold approaches the merge budget every later chunk length-stops no
      // matter how small its own input is - splitting that input cannot shrink
      // the fold. (ii) The CHUNK CONTENT is too dense for one call's output
      // budget (many units, a small fold), where the unit split is the proven
      // recovery (60-unit chunks split 30+30 complete). Discriminate on the
      // fold's own size against the
      // merge budget. A material fold runs the fold-shrink rung, which always
      // lands the fold strictly below the material share (a rewrite that did
      // not land is followed by the deterministic reduction), so the retry
      // merge cannot wall on the same fold. A non-material fold goes straight
      // to the unit split or the partial acceptance. Nothing here aborts the
      // cycle.
      const units = groupIntoUnits(chunk.messages);
      const foldChars = (running ?? "").length;
      const foldTokens = Math.ceil(foldChars / CHUNK_FOLD_CHARS_PER_TOKEN);
      const foldIsMaterial = foldTokens >= CHUNK_FOLD_TARGET_TOKENS;
      if (foldIsMaterial && (running ?? "").trim()) {
        const shrink = await shrinkRunningFold({
          model,
          apiKey,
          running: running ?? "",
          signal,
          logPrefix,
          partIndex,
          partCount,
          canCallLlm: callsUsed < CHUNK_SPLIT_CALL_BUDGET,
        });
        callsUsed += shrink.calls;
        if (shrink.refused) refusedFoldParts.push(partIndex);
        if (shrink.elidedChars > 0) {
          elidedFoldParts.push({ part: partIndex, elided: shrink.elidedChars });
        }
        running = shrink.text;
        pending.unshift(item);
        continue;
      }
      // Nothing left to split or shrink: accept the partial generation. The
      // text is the merged summary as far as the generation got - honest,
      // bounded, and strictly better than aborting the cycle (a cancel leaves
      // the session unable to compact at all). Overwriting the fold with text
      // shorter than the fold's own length would erase a summary that already
      // landed (the cut happened before the fold was reproduced), so keep the
      // fold in that case and record the part as unmerged.
      if (units.length < 2) {
        if (foldChars > 0 && text.length < foldChars) {
          log.warn(
            `[context-manager] ${logPrefix} chunk ${partIndex}/${partCount} hit its own token cap ` +
              `and its partial merge (${text.length} chars) is shorter than the running fold ` +
              `(${foldChars} chars) - keeping the fold, recording the part as unmerged`,
          );
          unmergedParts.push(partIndex);
          completed++;
          continue;
        }
        log.warn(
          `[context-manager] ${logPrefix} chunk ${partIndex}/${partCount} hit its own token cap ` +
            `(stopReason length) with nothing left to split - accepting the partial merge ` +
            `(${text.length} chars)`,
        );
        running = text;
        completed++;
        continue;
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
      pending.unshift(
        {
          chunk: { messages: halfA, estimatedTokens: estimateMessagesTokens(halfA) },
          depth: item.depth,
        },
        {
          chunk: { messages: halfB, estimatedTokens: estimateMessagesTokens(halfB) },
          depth: item.depth,
        },
      );
      continue;
    }
    if (result.usage) {
      usageSeen = true;
      usage.input += result.usage.input ?? 0;
      usage.output += result.usage.output ?? 0;
      usage.totalTokens += result.usage.totalTokens ?? 0;
    }
    running = text;
    completed++;
    if (pending.length > 0) notifyCompactionProgress(ctx);
  }

  // The chain completed: the memoized run state is consumed.
  runCache.entries.delete(runKey);
  log.info(
    `[context-manager] ${logPrefix} done: ${callsUsed} call(s) ` +
      `(planned ${chunks.length}, split retries ${callsUsed - completed}), ` +
      `span ${spanMessages} msgs / ~${spanTokens} tokens est -> summary ${(running ?? "").length} chars`,
  );
  const finalSummary = running ?? "";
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
  return {
    summary: notes.length > 0 ? `${finalSummary}\n\n[note: ${notes.join(" ")}]` : finalSummary,
    chunkCount: chunks.length,
    spanMessages,
    spanTokens,
    usage: usageSeen ? usage : undefined,
    ...(fallbackChunks.length > 0
      ? { deterministicFallbackParts: fallbackChunks.map((f) => f.part) }
      : {}),
  };
}

/**
 * Serialize one chunk's messages for the summarizer, with the same
 * truncation discipline pi-core applies to compaction input: toolResult
 * content is cut at 2000 chars, then the whole block is JSON-embedded in the
 * prompt so structural roles survive the text-only call.
 */
function serializeSpanForChunk(messages: readonly unknown[]): string {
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
