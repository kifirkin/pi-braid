// Declared archive range branch of session_before_compact: applies the
// declared range boundary, anchors the user summary, and summarizes the span
// in bounded chunks (or cancels/cuts when the bounded path cannot serve it).

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCmState, log } from "./shared.js";
import { collectRangeMessages } from "./compaction-span.js";
import {
  consumeBoundaryId,
  withCarriedSummary,
  buildDeterministicCut,
} from "./compaction-boundary.js";
import {
  buildDeterministicChunkExtract,
  CHUNK_DETERMINISTIC_MIN_MESSAGES,
  summarizeSpanInChunks,
} from "./compaction-chunked.js";
import { armSummarizerThinkingOff } from "./compaction-state.js";
import { collectCompactionFileDetails } from "./compaction-file-manifest.js";
import {
  buildChunkedCompactionResult,
  isNativeAutoCompactionReason,
} from "./compaction-partial.js";

/** Sentinel: the range branch handled the cycle and the handler returns nothing. */
export const RANGE_HANDLED = Symbol("compaction-range-handled");

export async function resolveRangeArchiveCompaction(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  event: any,
  prep: any,
): Promise<any> {
  // Set by context_compress(action="archive"): the user declared a range
  // [startIndex..endIndex] plus a summary that must anchor the compaction.
  // Apply firstKeptEntryId = <entry after endIndex> so the declared range is
  // the real compaction boundary, keep messagesToSummarize = the declared
  // span (it SHOULD be summarized), and render the user summary as an anchor
  // in the compaction instructions so the LLM carries intent, changes,
  // decisions, and next steps forward (the research-grounded anchor model).
  const rangeMode = getCmState(ctx).rangeMode;
  if (prep && rangeMode?.active) {
    const branch: Array<{ id: string; type?: string; message?: any }> =
      typeof ctx.sessionManager?.getBranch === "function"
        ? (ctx.sessionManager.getBranch() ?? [])
        : [];
    const spanMessages = collectRangeMessages(branch, rangeMode.startIndex, rangeMode.endIndex);

    // The declared boundary is a supplied one: snap it out of any tool
    // batch it lands in (HTTP 400: a kept slice that opens with a tool
    // result has no preceding tool_calls), and keep it in front of the
    // branch's most recent compaction - a declared range that reaches back
    // past one must not resurrect what that compaction folded.
    let boundaryId = rangeMode.firstKeptEntryId;
    let carriedSummary: string | undefined;
    if (boundaryId) {
      const resolved = consumeBoundaryId(branch, boundaryId, "Range archive boundary");
      boundaryId = resolved.id ?? boundaryId;
      carriedSummary = resolved.carriedSummary;
      (prep as any).firstKeptEntryId = boundaryId;
    }
    (prep as any).messagesToSummarize = spanMessages;
    // No split-turn prefix summary — the declared span IS the summarize set.
    (prep as any).turnPrefixMessages = [];
    (prep as any).isSplitTurn = false;

    // Telemetry honesty (same convention as the slide branch): the capture
    // above snapshotted pi-core's default token-cut span, not the declared
    // range this cycle actually summarizes. Replace it with the span.
    try {
      getCmState(ctx).pendingCompactionOriginals = JSON.stringify(spanMessages);
    } catch {
      /* capture replacement unavailable - telemetry degrades to the default snapshot */
    }

    // Anchor the user summary into the compaction instructions. pi-core
    // does not read this channel back (see the dead-code gap note below);
    // the chunked takeover below folds the anchor into its own prompts.
    event.customInstructions = [
      `Declared archive range for this compaction: entries [${rangeMode.startIndex}..${rangeMode.endIndex}] (topic: "${rangeMode.topic}").`,
      `The user supplied the following anchor summary — fold its intent, changes made, decisions, and next steps into the new compaction summary; keep this substance intact:`,
      `---ANCHOR---`,
      rangeMode.summary,
      `---END ANCHOR---`,
    ].join("\n");

    // Stash the declaration so a failed cycle can re-arm it on its
    // summary-cap retry (retry cycles recompute pi-core's default span,
    // which would silently drop the declared range).
    getCmState(ctx).pendingRangeArchive = { ...rangeMode };
    // Reset range mode so subsequent compactions are unaffected.
    getCmState(ctx).rangeMode = null;

    log.info(
      `[context-manager] Range mode: archiving entries [${rangeMode.startIndex}..${rangeMode.endIndex}], ` +
        `${spanMessages.length} messages to summarize, boundary ${boundaryId ?? "branch-end"}`,
    );

    // Bounded takeover: summarize the declared span in chunked calls
    // (reasoning off, fixed per-call output budget, previous summary and
    // anchor merged) and hand pi-core the finished summary as an extension
    // compaction result. The declared range never reaches a summarizer as
    // one giant call — that is the range-archive shape: a single
    // 185-message call length-stops and the archive lands
    // with no summary at all.
    const chunked = await summarizeSpanInChunks({
      ctx,
      span: spanMessages,
      anchor: { topic: rangeMode.topic, summary: rangeMode.summary },
      previousSummary: (prep as any).previousSummary,
      signal: (event as { signal?: AbortSignal }).signal,
      logPrefix: "Range archive summary",
    });
    if (!("error" in chunked)) {
      // Landed: the stash is consumed (the success handler also clears it,
      // this just avoids a window where a stale stash outlives the cycle).
      getCmState(ctx).pendingRangeArchive = undefined;
      return buildChunkedCompactionResult({
        ctx,
        branch,
        prep,
        chunked,
        summarizedSpan: spanMessages,
        fallbackFirstKeptId: (prep as any).firstKeptEntryId,
        explicitCarriedSummary: carriedSummary,
        logPrefix: "Range archive",
      });
    }
    if ((event as { signal?: AbortSignal }).signal?.aborted) {
      // Operator Esc / abort during compaction: cancel cleanly.
      return { cancel: true };
    }
    // Native threshold/overflow compactions NEVER cancel into Braid retry
    // timers on an LLM summary failure: land a non-lossy extractive cut instead
    // so pi-core's native non-aborting flow continues.
    if (isNativeAutoCompactionReason(event.reason)) {
      log.error(
        `[context-manager] Native range chunked summary failed (${chunked.error}) — landing non-lossy deterministic cut (no cancel)`,
      );
      const cmState = getCmState(ctx);
      cmState.pendingRangeArchive = undefined;
      cmState.rangeMode = null;
      const cut = buildDeterministicCut(ctx, prep, {
        reason: chunked.failureClass ?? "chunked summary failure",
        detail: chunked.error,
      });
      if (cut) return cut;
      cmState.cancelSource = "extension";
      return { cancel: true, reason: "nothing new to compact past prior boundary" };
    }
    // Summary-cap class on manual path: a bounded failure must stay bounded. Handing the
    // span to pi-core's default summarizer is the one recovery that cannot
    // work for the class that made the bounded path necessary — an
    // observed failure (a 750-message span) shows the shape: chunk
    // capped -> fall-through -> pi-core's single unbounded call capped too
    // -> retry ladder burned on calls that could never complete. Cancel
    // the cycle instead; the failed routing attributes the cancel
    // (cancelSource "summary-cap") and re-arms the bounded recovery, with
    // the stash surviving to re-arm the declared range.
    if (chunked.failureClass === "summary-cap") {
      log.error(
        `[context-manager] Range archive chunked summary failed (${chunked.error}) — ` +
          `bounded failure, cancelling the cycle (no fall-through to pi-core's unbounded summarizer)`,
      );
      const cmState = getCmState(ctx);
      cmState.cancelSource = "summary-cap";
      cmState.summaryCapCancelError = chunked.error;
      // A cancelled cycle never fires session_compact, so the retry guard
      // it set stays true and the ladder then answers "already active" for
      // every later retry — the armed bounded recovery starves. This
      // cycle is over; release the guard.
      const wasRetryCycle = cmState.compactionRetryActive === true;
      cmState.compactionRetryActive = false;
      if (wasRetryCycle) {
        // Never block: the bounded summarizer already had its retry cycle,
        // so the next move is deterministic instead of a third cancel that
        // leaves the session unable to compact at all.
        const cut = buildDeterministicCut(ctx, prep as { tokensBefore?: number });
        if (cut) {
          log.error(
            `[context-manager] Range archive chunked summary failed twice - persisting the ` +
              `deterministic cut (no LLM summarization)`,
          );
          return cut;
        }
      }
      return { cancel: true };
    }
    // Non-cap failure: a bounded path's failure must stay bounded. Handing a
    // large span to pi-core's default full-span summarizer is the one recovery
    // that cannot work for the class that made the bounded path necessary, so
    // an unrecoverable chunk failure (or any non-cap failure on a span large
    // enough to need chunking) lands a complete deterministic archive result
    // covering the declared range instead of falling through.
    const largeSpan = spanMessages.length > CHUNK_DETERMINISTIC_MIN_MESSAGES;
    if (chunked.failureClass === "chunk-unrecoverable" || largeSpan) {
      const extract = buildDeterministicChunkExtract(spanMessages);
      log.error(
        `[context-manager] Range archive chunked summary failed (${chunked.error}) - ` +
          `bounded deterministic archive fallback covers the ${spanMessages.length}-message span ` +
          `(no fall-through to pi-core's default summarization)`,
      );
      getCmState(ctx).pendingRangeArchive = undefined;
      return {
        compaction: {
          summary: withCarriedSummary(
            [
              `Bounded chunked summarization failed (${chunked.error}); the declared archive ` +
                "range is covered by a deterministic extract below.",
              extract,
              "[note: the model could not summarize this span within the bounded chunked path, " +
                "so a bounded deterministic extract of key user asks and file/tool identifiers " +
                "covers it. The full text stays in the append-only session file.]",
            ].join("\n\n"),
            carriedSummary,
          ),
          firstKeptEntryId: (prep as any).firstKeptEntryId,
          tokensBefore: typeof prep.tokensBefore === "number" ? prep.tokensBefore : 0,
          details: collectCompactionFileDetails(branch, spanMessages, {
            fileOps: prep?.fileOps,
            extraMessages: prep?.turnPrefixMessages,
          }),
        },
      };
    }
    log.error(
      `[context-manager] Range archive chunked summary failed (${chunked.error}) - ` +
        `falling through to pi-core's default summarization`,
    );
    // Fall through: the span stays replaced; pi-core summarizes it. That
    // call is pi-core's own, so arm the thinking-off switch for it. The
    // stash STAYS: if pi-core's call dies with a summary-cap failure, the
    // failed routing re-arms the declared range on the retry cycle.
    armSummarizerThinkingOff(pi, ctx);
    return RANGE_HANDLED;
  }
  return undefined;
}
