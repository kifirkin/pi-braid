// Bounded chunked summarization.
//
// One summarization request that swallows an oversized span dies on the output
// token cap: pi-ai clamps the request's max_tokens to window - estimate(prompt)
// - 4096 (simple-options.js:6-12), and an oversized span with xhigh reasoning
// billed inside the same budget is length-stopped before the summary
// completes. This module owns the bounded alternative: split the span into
// units (an assistant tool-call turn glued to its toolResults), pack the units
// into chunks under a per-call input cap, and summarize successively with the
// running summary, the previous compaction summary, and the user anchor
// carried forward. Every request is bounded on the input side (chunk cap) and
// the output side (its own fixed budget, reasoning off).
//
// A length-stop on a material fold runs the fold-shrink rung (one bounded
// rewrite, then deterministic head-and-tail reduction below
// CHUNK_FOLD_TARGET_TOKENS); a non-material fold splits the chunk's units or
// accepts the partial merge, keeping the fold when the partial text is
// shorter. A failed chunk retries with backoff, splits in half while over the
// message floor, then falls back to a bounded deterministic extract; a
// completed chunk summary is memoized per run. Only an exhausted call budget,
// or a span too large to cover at all, is a summary-cap failure - never
// handed to pi-core's unbounded single-call summarizer.
//
// Three sibling parts: compaction-chunked-plan.ts (sizing, chunk planning),
// compaction-chunked-fold.ts (prompts, fold-shrink rung), and
// compaction-chunked-recovery.ts (retries, run cache, deterministic extract,
// split helpers, serializer, summary notes). This module owns the chain
// (summarizeSpanInChunks), the forced-failure test seam, and re-exports every
// public name of the parts.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import { estimateMessagesTokens, resolveWindow } from "../../../../lib/detection/context-usage.js";
import { log, getCmState } from "./shared.js";
import { notifyCompactionProgress } from "./compaction-watchdog.js";
import {
  CHUNK_COUNT_MAX,
  CHUNK_FOLD_CHARS_PER_TOKEN,
  CHUNK_FOLD_TARGET_TOKENS,
  CHUNK_SPLIT_CALL_BUDGET,
  CHUNK_SUMMARY_MAX_TOKENS,
  findPreviousSummary,
  groupIntoUnits,
  planChunks,
} from "./compaction-chunked-plan.js";
import { buildChunkUserPrompt, shrinkRunningFold } from "./compaction-chunked-fold.js";
import {
  CHUNK_RETRY_BACKOFF_MS,
  buildChunkedSummaryNotes,
  computeChunkRunKey,
  getDefaultRunCache,
  invokeChunkCall,
  recoverFailedChunk,
  recoverFromLengthStop,
  resolveArchiveChunkRetryAttempts,
  serializeSpanForChunk,
  sleepForChunkRetry,
  type ChunkCallOutcome,
  type ChunkCallSuccess,
  type ChunkSummaryRunCache,
  type ChunkWorkItem,
} from "./compaction-chunked-recovery.js";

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
export {
  CHUNK_RETRY_DEFAULT_ATTEMPTS,
  CHUNK_RETRY_ENV_NAME,
  CHUNK_RETRY_BACKOFF_MS,
  CHUNK_DETERMINISTIC_MIN_MESSAGES,
  CHUNK_SPLIT_EMPTY_MAX_DEPTH,
  CHUNK_DETERMINISTIC_CHARS_PER_MESSAGE,
  CHUNK_DETERMINISTIC_MIN_CHARS,
  CHUNK_DETERMINISTIC_MAX_CHARS,
  resolveArchiveChunkRetryAttempts,
  __setChunkRetrySleepForTest,
  createChunkSummaryRunCache,
  buildDeterministicChunkExtract,
  type ChunkSummaryRunCacheEntry,
  type ChunkSummaryRunCache,
} from "./compaction-chunked-recovery.js";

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
  // running-summary fold stays order-preserving) and retry - the split-on-cap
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
      const recovery = recoverFailedChunk({
        chunk,
        depth: item.depth,
        partIndex,
        partCount,
        attempts,
        lastError,
        logPrefix,
      });
      if (recovery.action === "split") {
        pending.unshift(...recovery.items);
        continue;
      }
      // Unrecoverable chunk: keep the already-completed chunk summaries and
      // cover only this chunk with a clearly-labelled bounded deterministic
      // extract. The span still lands a complete archive; it is never handed
      // to pi-core's unbounded default summarizer.
      running = running ? `${running}\n\n${recovery.extract}` : recovery.extract;
      fallbackChunks.push({
        part: partIndex,
        messages: chunk.messages.length,
        chars: recovery.extract.length,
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
      // fold's own size against the merge budget. A material fold runs the
      // fold-shrink rung, which always lands the fold strictly below the
      // material share, so the retry merge cannot wall on the same fold. A
      // non-material fold goes straight to the unit split or the partial
      // acceptance. Nothing here aborts the cycle.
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
      const recovery = recoverFromLengthStop({
        units,
        text,
        foldChars,
        depth: item.depth,
        partIndex,
        partCount,
        callsUsed,
        logPrefix,
      });
      if (recovery.action === "unmerged") {
        unmergedParts.push(partIndex);
        completed++;
        continue;
      }
      if (recovery.action === "split") {
        pending.unshift(...recovery.items);
        continue;
      }
      running = recovery.text;
      completed++;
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
  const notes = buildChunkedSummaryNotes({
    unmergedParts,
    refusedFoldParts,
    elidedFoldParts,
    fallbackChunks,
  });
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
