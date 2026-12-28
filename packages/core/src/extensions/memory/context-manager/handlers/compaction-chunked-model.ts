// Bounded chunked summarization: packs whole tool-batch units into chunks by
// serialized size (<=CHUNK_COUNT_MAX chunks per pass; larger spans take a bounded
// prefix and the caller keeps the unsummarized remainder live), merges with the
// previous summary fold, recovers length-stops via fold-shrink or unit split,
// and covers failed chunks with a bounded deterministic extract. Call budget:
// CHUNK_SPLIT_CALL_BUDGET. Parts: compaction-chunked-plan.ts,
// compaction-chunked-fold.ts, compaction-chunked-recovery.ts.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import { resolveWindow } from "../../../../lib/detection/context-usage.js";
import { log, getCmState } from "./shared.js";
import { notifyCompactionProgress } from "./compaction-watchdog.js";
import {
  getForcedFailureForTest,
  summarizerCandidates,
  type ChunkedSummaryError,
  type ChunkedSummaryResult,
} from "./compaction-chunked-route.js";
import {
  CHUNK_FOLD_CHARS_PER_TOKEN,
  CHUNK_FOLD_TARGET_TOKENS,
  CHUNK_SPLIT_CALL_BUDGET,
  CHUNK_SUMMARY_MAX_TOKENS,
  findPreviousSummary,
  groupIntoUnits,
  planChunkBudget,
} from "./compaction-chunked-plan.js";
import { buildChunkUserPrompt, shrinkRunningFold } from "./compaction-chunked-fold.js";
import {
  CHUNK_RETRY_BACKOFF_MS,
  buildChunkedSummaryNotes,
  computeChunkRunKey,
  createChunkSummaryRunCache,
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

/**
 * Summarize `span` in bounded chunks with reasoning off and split-on-cap under
 * CHUNK_SPLIT_CALL_BUDGET. Reports `coveredMessages` and `partial` when the span
 * exceeded CHUNK_COUNT_MAX chunks and only a leading prefix was summarized.
 *
 * Routes through the configured utilityModel role when present; if that model
 * cannot summarize (every chunk falls back to the deterministic extract, or
 * the chain errors), retries the run freshly from `previousSummary` on the
 * session model and marks `usedFallbackModel`.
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
  const { ctx, signal, logPrefix } = params;
  const forcedFailure = getForcedFailureForTest();
  if (forcedFailure) {
    return {
      error: `forced ${forcedFailure} failure (test seam)`,
      failureClass: forcedFailure,
    };
  }
  const candidates = summarizerCandidates(ctx);
  if (candidates.length === 0) {
    return { error: "no model available for the chunked summary" };
  }
  const baseRunCache = params.runCache ?? getDefaultRunCache(ctx);
  const multi = candidates.length > 1;
  let lastError: ChunkedSummaryError | undefined;
  let lastDeterministic: ChunkedSummaryResult | undefined;

  for (let i = 0; i < candidates.length; i++) {
    const model = candidates[i];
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
    const attemptCache = multi ? createChunkSummaryRunCache() : baseRunCache;
    const result = await summarizeSpanForModel(params, model, apiKey, attemptCache);
    if ("error" in result) {
      lastError = result;
      if (signal?.aborted) return result;
      try {
        if (getCmState(ctx).cancelSource === "watchdog") return result;
      } catch {
        /* state unavailable - continue */
      }
      continue;
    }
    if (multi) {
      for (const [key, entry] of attemptCache.entries) baseRunCache.entries.set(key, entry);
    }
    const producedByModel = (result.modelSummarizedChunks ?? 0) > 0;
    if (producedByModel) {
      if (multi) {
        log.info(
          `[context-manager] ${logPrefix} summarized with ${model.provider}/${model.id}` +
            (i > 0 ? " (fallback model)" : ""),
        );
      }
      return i > 0 ? { ...result, usedFallbackModel: true } : result;
    }
    // Every chunk failed on this model: try the next candidate; keep the
    // deterministic result as last resort when no candidate produces text.
    lastDeterministic = result;
  }
  return lastDeterministic ?? lastError ?? { error: "no model available for the chunked summary" };
}

async function summarizeSpanForModel(
  params: {
    ctx: ExtensionContext;
    span: readonly unknown[];
    anchor?: { topic: string; summary: string };
    previousSummary?: string;
    signal?: AbortSignal;
    logPrefix: string;
    runCache?: ChunkSummaryRunCache;
  },
  model: NonNullable<ExtensionContext["model"]>,
  apiKey: string | undefined,
  runCache: ChunkSummaryRunCache,
): Promise<ChunkedSummaryResult | ChunkedSummaryError> {
  const { ctx, span, anchor, signal, logPrefix } = params;
  if (!model) return { error: "no model available for the chunked summary" };
  const window = resolveWindow(model.contextWindow ?? ctx?.model?.contextWindow).contextWindow;
  const plan = planChunkBudget(span, window);
  const chunks = plan.chunks;
  if (chunks.length === 0) return { error: "empty span" };
  const coveredMessages = plan.coveredMessages;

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
  const spanTokens = plan.coveredEstimatedTokens;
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
  let modelSummarizedChunks = 0;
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
  const runKey = computeChunkRunKey(span, anchor, params.previousSummary);
  const resumed = runCache.entries.get(runKey);
  if (resumed) {
    pending = resumed.pending.slice();
    completed = resumed.completed;
    modelSummarizedChunks = Math.max(0, resumed.completed - resumed.fallbackChunks.length);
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
    modelSummarizedChunks++;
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
      `(planned ${chunks.length}${plan.partial ? ` of ${plan.totalChunks} (partial prefix)` : ""}, split retries ${callsUsed - completed}), ` +
      `covered ${coveredMessages}/${spanMessages} msgs / ~${spanTokens} serialized tokens est -> summary ${(running ?? "").length} chars`,
  );
  const finalSummary = running ?? "";
  const notes = buildChunkedSummaryNotes({
    unmergedParts,
    refusedFoldParts,
    elidedFoldParts,
    fallbackChunks,
  });
  // Partial-pass remainder placement is stated by the result builder, which
  // knows the concrete firstKeptEntryId left live verbatim.
  return {
    summary: notes.length > 0 ? `${finalSummary}\n\n[note: ${notes.join(" ")}]` : finalSummary,
    chunkCount: chunks.length,
    spanMessages,
    spanTokens,
    coveredMessages,
    partial: plan.partial,
    totalPlannedChunks: plan.totalChunks,
    usage: usageSeen ? usage : undefined,
    ...(fallbackChunks.length > 0
      ? { deterministicFallbackParts: fallbackChunks.map((f) => f.part) }
      : {}),
    ...(modelSummarizedChunks > 0 ? { modelSummarizedChunks } : {}),
  };
}
