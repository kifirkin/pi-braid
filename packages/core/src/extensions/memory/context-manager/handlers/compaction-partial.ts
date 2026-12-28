// Bounded partial-span progress and native non-cancel compaction helpers.
//
// A span needing more than CHUNK_COUNT_MAX chunks is summarized in a bounded
// prefix (at most CHUNK_COUNT_MAX chunks) and the new compaction boundary is
// placed at the first UNSUMMARIZED entry (snapped outside tool batches and
// clamped in front of the prior live floor). Because pi-core's buildContextEntries
// keeps everything from firstKeptEntryId onward, the unsummarized remainder
// stays verbatim in model context: partial coverage drops zero unsummarized text.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { log, getCmState } from "./shared.js";
import {
  buildDeterministicCut,
  captureDroppedSpanBefore,
  clampedBoundary,
  withCarriedSummary,
} from "./compaction-boundary.js";
import { compactionFloor, snapBoundaryOutsideToolBatch } from "./tool-batch-boundary.js";
import { findPreviousSummary } from "./compaction-chunked-plan.js";
import { summarizeSpanInChunks, type ChunkedSummaryResult } from "./compaction-chunked.js";
import {
  branchIndexAfterCoveredMessages,
  collectPriorLiveMessageEntries,
} from "./compaction-span.js";
import { resolveWindow } from "../../../../lib/detection/context-usage.js";
import { planChunkBudget } from "./compaction-chunked-plan.js";
import { collectCompactionFileDetails } from "./compaction-file-manifest.js";

type BranchEntry = { id: string; type?: string; message?: any; summary?: unknown };

export function isNativeAutoCompactionReason(reason: unknown): boolean {
  return reason === "threshold" || reason === "overflow";
}

function getBranch(ctx: ExtensionContext): BranchEntry[] {
  const sm = ctx.sessionManager as { getBranch?: () => BranchEntry[] } | undefined;
  return typeof sm?.getBranch === "function" ? (sm.getBranch() ?? []) : [];
}

export interface CutImpact {
  cutIndex: number;
  firstKeptEntryId: string;
  summarizedThroughId?: string;
  omittedMessages: number;
  keptMessages: number;
}

/**
 * Honest cut impact: counts ONLY messages from prior live context (never
 * already-omitted pre-compaction ancestors or superseded compaction nodes).
 */
export function measureCutImpact(
  branch: BranchEntry[],
  firstKeptEntryId: string,
): CutImpact | undefined {
  const cutIndex = branch.findIndex((e) => e?.id === firstKeptEntryId);
  if (cutIndex < 0) return undefined;
  const live = collectPriorLiveMessageEntries(branch);
  const omitted = live.filter((item) => item.index < cutIndex);
  const kept = live.filter((item) => item.index >= cutIndex);
  return {
    cutIndex,
    firstKeptEntryId,
    summarizedThroughId: cutIndex > 0 ? branch[cutIndex - 1]?.id : undefined,
    omittedMessages: omitted.length,
    keptMessages: kept.length,
  };
}

/**
 * Resolve the first-unsummarized-entry boundary after summarizing a prefix of
 * `coveredMessages`: index right after the last covered message, snapped
 * outside tool batches and clamped forward past the prior live anchor. Returns
 * undefined when that boundary cannot advance past the prior live anchor.
 */
export function resolveBoundaryAfterCoveredMessages(
  branch: BranchEntry[],
  coveredMessages: readonly unknown[],
): { id: string; index: number; carriedSummary?: string } | undefined {
  if (coveredMessages.length === 0) return undefined;
  const rawIndex = branchIndexAfterCoveredMessages(branch, coveredMessages);
  if (rawIndex < 0) return undefined;
  const snapped = snapBoundaryOutsideToolBatch(branch, rawIndex);
  const clamped = clampedBoundary(branch, snapped, "Partial prefix boundary");
  const floor = compactionFloor(branch);
  const liveAnchor = floor ? floor.anchorIndex : 0;
  if (clamped.index <= liveAnchor || clamped.index >= branch.length) return undefined;
  const id = branch[clamped.index]?.id;
  if (typeof id !== "string") return undefined;
  return { id, index: clamped.index, carriedSummary: clamped.carriedSummary };
}

/** Non-looping skip for a native cycle whose boundary cannot move forward. */
function nativeNoProgressSkip(
  ctx: ExtensionContext,
  reasonText: string,
): { cancel: true; reason: string } {
  try {
    getCmState(ctx).cancelSource = "extension";
  } catch {
    /* attribution best-effort */
  }
  return { cancel: true, reason: reasonText };
}

/**
 * Wrap a bounded chunked result (partial or full) into pi-core's extension
 * compaction result, with honest omitted/kept counts and non-stacking carried
 * summary. `summarizedSpan` is the exact message array passed to the chain.
 */
export function buildChunkedCompactionResult(opts: {
  ctx: ExtensionContext;
  branch: BranchEntry[];
  prep: any;
  chunked: ChunkedSummaryResult;
  summarizedSpan: readonly unknown[];
  fallbackFirstKeptId?: string;
  explicitCarriedSummary?: string;
  logPrefix: string;
}): any {
  const { ctx, branch, prep, chunked, summarizedSpan } = opts;
  let firstKeptEntryId: string | undefined;
  let boundaryCarried: string | undefined;

  if (chunked.partial) {
    const partialBoundary = resolveBoundaryAfterCoveredMessages(
      branch,
      summarizedSpan.slice(0, chunked.coveredMessages),
    );
    if (partialBoundary) {
      firstKeptEntryId = partialBoundary.id;
      boundaryCarried = partialBoundary.carriedSummary;
    } else {
      log.warn(
        `[context-manager] ${opts.logPrefix}: partial boundary did not advance; using deterministic cut`,
      );
      const cut = buildDeterministicCut(ctx, prep, {
        reason: "partial summarizer boundary pinned",
        detail: "prefix summarized; non-lossy deterministic cut fallback",
      });
      if (cut) return cut;
      return nativeNoProgressSkip(ctx, "nothing new to compact past prior boundary");
    }
  } else {
    firstKeptEntryId = opts.fallbackFirstKeptId ?? prep?.firstKeptEntryId;
  }

  if (!firstKeptEntryId) return { cancel: true };
  const impact = measureCutImpact(branch, firstKeptEntryId);
  const priorSummary =
    boundaryCarried ?? opts.explicitCarriedSummary ?? findPreviousSummary(branch);
  const remainderLine = chunked.partial
    ? `\n\n[pass coverage: summarized ${chunked.coveredMessages} of ${summarizedSpan.length} span messages; the remaining ` +
      `${Math.max(0, summarizedSpan.length - chunked.coveredMessages)} unsummarized messages stay verbatim in live context from ${firstKeptEntryId}]`
    : "";
  const summaryText = withCarriedSummary(`${chunked.summary}${remainderLine}`, priorSummary);
  const fileDetails = collectCompactionFileDetails(
    branch,
    summarizedSpan.slice(0, chunked.coveredMessages),
    {
      fileOps: prep?.fileOps,
      extraMessages: prep?.turnPrefixMessages,
    },
  );

  try {
    captureDroppedSpanBefore(ctx, firstKeptEntryId);
  } catch {
    /* archive capture best-effort */
  }

  return {
    compaction: {
      summary: summaryText,
      firstKeptEntryId,
      tokensBefore: typeof prep?.tokensBefore === "number" ? prep.tokensBefore : 0,
      details: {
        readFiles: fileDetails.readFiles,
        modifiedFiles: fileDetails.modifiedFiles,
        partial: !!chunked.partial,
        ...(chunked.partial ? { summarizedThroughId: impact?.summarizedThroughId } : {}),
        omittedMessages: impact?.omittedMessages,
        keptMessages: impact?.keptMessages,
        tokensBefore: typeof prep?.tokensBefore === "number" ? prep.tokensBefore : 0,
      },
      ...(chunked.usage ? { usage: chunked.usage } : {}),
    },
  };
}

/**
 * Bounded partial-prefix takeover for spans exceeding CHUNK_COUNT_MAX chunks.
 * Summarizes the first <=CHUNK_COUNT_MAX chunks of the live-context messages
 * that the prepared cut would omit and moves firstKeptEntryId to the first
 * unsummarized unit's branch entry. On total chunked failure (provider down /
 * budget exhausted) lands a non-lossy deterministic cut — never `{ cancel: true }`
 * on native threshold/overflow unless operator signal aborted or boundary pinned.
 */
export async function tryOversizedSpanChunkedCompaction(
  _pi: ExtensionAPI,
  ctx: ExtensionContext,
  event: any,
  prep: any,
): Promise<any> {
  if (!prep || getCmState(ctx).rangeMode?.active) return undefined;
  const branch = getBranch(ctx);
  const window = resolveWindow(ctx?.model?.contextWindow).contextWindow;

  const preparedFirstKeptId =
    typeof prep.firstKeptEntryId === "string" ? prep.firstKeptEntryId : undefined;
  const preparedCutIdx = preparedFirstKeptId
    ? branch.findIndex((e) => e?.id === preparedFirstKeptId)
    : -1;
  const priorLive = collectPriorLiveMessageEntries(branch);
  const liveSpanMessages =
    preparedCutIdx > 0
      ? priorLive.filter((item) => item.index < preparedCutIdx).map((item) => item.entry.message)
      : priorLive.map((item) => item.entry.message);

  const spanMessages: unknown[] =
    liveSpanMessages.length > 0
      ? liveSpanMessages
      : ((prep.messagesToSummarize as unknown[]) ?? []);
  if (spanMessages.length === 0) return undefined;

  const budget = planChunkBudget(spanMessages, window);
  if (!budget.partial) return undefined;

  if ((event as { signal?: AbortSignal }).signal?.aborted) {
    return { cancel: true };
  }

  log.info(
    `[context-manager] Span needs ${budget.totalChunks} chunks (> cap): summarizing bounded prefix of ` +
      `${budget.coveredMessages}/${spanMessages.length} live-context messages in ${budget.chunks.length} chunks`,
  );
  const chunked = await summarizeSpanInChunks({
    ctx,
    span: spanMessages,
    previousSummary: prep.previousSummary,
    signal: (event as { signal?: AbortSignal }).signal,
    logPrefix: "Oversized-span bounded prefix",
  });

  if ("error" in chunked) {
    if ((event as { signal?: AbortSignal }).signal?.aborted) {
      // Operator Esc / abort during compaction: cancel cleanly, never force a cut.
      return { cancel: true };
    }
    log.error(
      `[context-manager] Oversized-span chunked summary failed (${chunked.error}) — deterministic non-lossy cut`,
    );
    const cut = buildDeterministicCut(ctx, prep, {
      reason: chunked.failureClass ?? "summary unavailable",
      detail: chunked.error,
    });
    if (cut) return cut;
    return isNativeAutoCompactionReason(event?.reason)
      ? nativeNoProgressSkip(ctx, "nothing new to compact past prior boundary")
      : undefined;
  }

  // All covered messages in spanMessages.slice(0, chunked.coveredMessages) precede
  // the unsummarized remainder. Advance boundary to the remainder's first entry.
  const partialBoundary = resolveBoundaryAfterCoveredMessages(
    branch,
    spanMessages.slice(0, chunked.coveredMessages),
  );
  if (!partialBoundary) {
    const cut = buildDeterministicCut(ctx, prep, {
      reason: "partial boundary pinned",
      detail: chunked.summary ? "prefix summarized; placing non-lossy cut" : undefined,
    });
    if (cut) return cut;
    return isNativeAutoCompactionReason(event?.reason)
      ? nativeNoProgressSkip(ctx, "nothing new to compact past prior boundary")
      : undefined;
  }

  const firstKeptEntryId = partialBoundary.id;
  const impact = measureCutImpact(branch, firstKeptEntryId);
  const priorSummary = partialBoundary.carriedSummary ?? findPreviousSummary(branch);
  const remainderNote =
    `\n\n[pass coverage: summarized ${chunked.coveredMessages} of ${spanMessages.length} live-context span messages; ` +
    `${Math.max(0, spanMessages.length - chunked.coveredMessages)} unsummarized messages stay verbatim in context from ${firstKeptEntryId}]`;
  const summary = withCarriedSummary(`${chunked.summary}${remainderNote}`, priorSummary);
  const fileDetails = collectCompactionFileDetails(
    branch,
    spanMessages.slice(0, chunked.coveredMessages),
    {
      fileOps: prep?.fileOps,
      extraMessages: prep?.turnPrefixMessages,
    },
  );
  captureDroppedSpanBefore(ctx, firstKeptEntryId);

  return {
    compaction: {
      summary,
      firstKeptEntryId,
      tokensBefore: typeof prep.tokensBefore === "number" ? prep.tokensBefore : 0,
      details: {
        readFiles: fileDetails.readFiles,
        modifiedFiles: fileDetails.modifiedFiles,
        partial: true,
        summarizedThroughId: impact?.summarizedThroughId,
        omittedMessages: impact?.omittedMessages,
        keptMessages: impact?.keptMessages,
        tokensBefore: typeof prep.tokensBefore === "number" ? prep.tokensBefore : 0,
        ...(chunked.usage ? { usage: chunked.usage } : {}),
      },
    },
  };
}
