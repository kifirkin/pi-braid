// Pre-summarization preparation of the prepared span: the high-context
// deterministic guard, the safe-to-remove pre-filter, and semantic compression.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentMessage as CoreAgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentMessage as FilterMessage } from "../../../../lib/utils/filter-safe-to-remove.js";
import { filterSafeToRemove } from "../../../../lib/utils/filter-safe-to-remove.js";
import { determineCompressionLevel } from "../../../../lib/detection/compression-strategy.js";
import { CONTEXT_COMPACT_REFUSE_PERCENT } from "../../../../lib/detection/context-thresholds.js";
import { estimateMessagesTokens, resolveWindow } from "../../../../lib/detection/context-usage.js";
import { semanticCompress } from "../semantic-compress.js";
import { analyzeSession } from "../analysis.js";
import { log, getCmState } from "./shared.js";
import {
  clampedBoundary,
  withCarriedSummary,
  captureDroppedSpanBefore,
  buildExtractiveSpanSummary,
} from "./compaction-boundary.js";
import { findPreviousSummary } from "./compaction-chunked-plan.js";
import { collectPriorLiveMessageEntries, collectRangeMessages } from "./compaction-span.js";
import { snapBoundaryOutsideToolBatch } from "./tool-batch-boundary.js";

interface Preparation {
  messagesToSummarize?: unknown[];
}

export function applyHighContextGuard(ctx: ExtensionContext, prep: any, event: any): any {
  // When context exceeds CONTEXT_COMPACT_REFUSE_PERCENT (owner:
  // lib/detection/context-thresholds.ts), ANY compaction path (manual context_compress or
  // pi-core auto-compaction) can cause "max call stack" crashes that corrupt
  // session state and lead to 403 provider errors. We auto-redirect to a
  // deterministic entry-based CUT POINT (slide-mode behavior). The cut is
  // applied to pi-core's boundary-aware preparation: the guard never widens
  // messagesToSummarize back to the raw branch head, and it never hands the
  // summarizer a span that pi-ai's request clamp would strangle (that span is
  // persisted as a deterministic cut instead). The normal summarization
  // machinery below (STEP 1/1.5/2) still produces a substantive summary
  // whenever the prepared span fits the window.
  //
  // This covers both compaction paths because both fire session_before_compact.
  // The existing guard in context_compress(action="compact") only covers the
  // manual tool path. Auto-compaction bypasses that guard entirely.
  if (prep?.messagesToSummarize?.length) {
    try {
      let usagePercent = 0;
      try {
        const audit = analyzeSession(ctx);
        usagePercent = audit.usage.percent;
        // Capture pre-compaction usage for the
        // outcome-stage budget verify — reuses this analyzeSession (the
        // first unconditional one in the handler).
        try {
          getCmState(ctx).preCompactionUsagePercent = usagePercent;
        } catch {
          /* state unavailable - budget verify degrades to coherence-only */
        }
      } catch {
        // Non-fatal - analysis unavailable
      }

      if (
        usagePercent > CONTEXT_COMPACT_REFUSE_PERCENT &&
        !event.customInstructions?.includes("SLIDE_MODE")
      ) {
        const sm = ctx.sessionManager;
        const branch = typeof sm.getBranch === "function" ? sm.getBranch() : [];
        const keepCount = Math.min(50, Math.max(10, Math.floor(branch.length * 0.3)));
        // The guard arms a supplied boundary: snap it out of any tool batch
        // it lands in (HTTP 400: a kept slice that opens with a tool result
        // has no preceding tool_calls), then keep it in front of the
        // branch's most recent compaction.
        const snapIndex = snapBoundaryOutsideToolBatch(
          branch,
          Math.max(0, branch.length - keepCount),
        );
        const guardCut = clampedBoundary(branch, snapIndex, "High-context cut");
        const cutIndex = guardCut.index;
        const cutEntryId = branch[cutIndex]?.id;
        const keptCount = branch.length - cutIndex;

        if (cutEntryId && cutIndex > 0) {
          // Store slide state for audit trail (session_compact handler reads it).
          const cmState = getCmState(ctx);
          cmState.slideMode = {
            active: true,
            cutEntryId,
            keepCount: keptCount,
            droppedCount: cutIndex,
            timestamp: Date.now(),
          };

          // pi-core's preparation is boundary-aware: messagesToSummarize starts
          // after the last persisted compaction boundary and ends at pi-core's own
          // cut point. Replacing it with the raw branch head re-summarizes content
          // the persisted summaries already cover and can push the span past the
          // window (the strangle class this guard exists for). Keep the prepared
          // span; shrink it only when it overlaps the entries this deterministic
          // cut keeps live, shrinking in place so the boundary-aware start survives.
          // A span lying entirely inside the kept region is left alone: trimming it
          // to the cut would empty the summarize set (the defect class this guard
          // exists for).
          // The messages are the same object references as branch[i].message
          // (pi-core's prepareCompaction pushes entry.message), so the span's
          // branch indices are recoverable by identity.
          const spanMessages = prep.messagesToSummarize as unknown[];
          const spanRefs = new Set(spanMessages);
          let spanStart = -1;
          let spanLast = -1;
          for (let i = 0; i < branch.length; i++) {
            const entry = branch[i];
            if (entry?.type === "message" && entry.message && spanRefs.has(entry.message)) {
              if (spanStart < 0) spanStart = i;
              spanLast = i;
            }
          }
          // Exclusive end of the prepared span: pi-core's kept-region anchor when
          // it resolves in the branch (it can sit past the span on split turns),
          // else the entry after the span's last message.
          const preparedKeepEntryId = (prep as any).firstKeptEntryId;
          const preparedKeepIndex =
            typeof preparedKeepEntryId === "string"
              ? branch.findIndex((entry) => entry.id === preparedKeepEntryId)
              : -1;
          const spanEnd = preparedKeepIndex >= 0 ? preparedKeepIndex : spanLast + 1;
          const spanResolved = spanStart >= 0;
          const shrinksSpan = spanResolved && spanStart <= cutIndex - 1 && spanEnd > cutIndex;
          const summarySpan = shrinksSpan
            ? collectRangeMessages(branch, spanStart, cutIndex - 1)
            : spanMessages;

          // Mirror pi-ai's request-side clamp (simple-options.js:6-12:
          // available = window - estimate(prompt) - 4096). A span whose estimate
          // no longer fits leaves max_tokens at its 1-token floor, the provider
          // returns an empty length-stopped summary, and pi-core refuses to
          // persist it - the compaction aborts and re-fires every turn. Never
          // hand the summarizer such a span: persist the deterministic cut
          // instead (pi-core consumes an extension compaction result verbatim
          // and skips its summarization call).
          const window = resolveWindow(ctx?.model?.contextWindow).contextWindow;
          const spanEstimate = estimateMessagesTokens(summarySpan);
          if (spanEstimate + 4096 >= window) {
            // Telemetry honesty, same convention as the slide branch: the
            // originals capture above snapshotted pi-core's default span, not
            // the deterministic cut this cycle persists.
            captureDroppedSpanBefore(ctx, cutEntryId);
            log.warn(
              `[context-manager] High-context guard: dropped-span estimate ${spanEstimate} ` +
                `+ 4096 safety >= window ${window} - deterministic cut with extractive summary ` +
                `(cut index ${cutIndex}/${branch.length}, first kept ${cutEntryId}).`,
            );
            const liveBeforeCut = collectPriorLiveMessageEntries(branch)
              .filter((item) => item.index < cutIndex)
              .map((item) => ({ message: item.entry.message }));
            const liveKept = collectPriorLiveMessageEntries(branch).filter(
              (item) => item.index >= cutIndex,
            ).length;
            return {
              compaction: {
                summary: withCarriedSummary(
                  buildExtractiveSpanSummary({
                    omittedMessages: liveBeforeCut,
                    omittedEntriesCount: cutIndex,
                    keptMessagesCount: liveKept,
                    causeLabel: `high-context guard: span estimate ${spanEstimate} + 4096 >= window ${window}`,
                  }),
                  findPreviousSummary(branch) ?? guardCut.carriedSummary,
                ),
                firstKeptEntryId: cutEntryId,
                tokensBefore: typeof prep.tokensBefore === "number" ? prep.tokensBefore : 0,
                details: { readFiles: [], modifiedFiles: [] },
              },
            };
          }

          if (shrinksSpan) {
            (prep as any).messagesToSummarize = summarySpan;
            (prep as any).turnPrefixMessages = [];
            (prep as any).isSplitTurn = false;
            (prep as any).firstKeptEntryId = cutEntryId;
            log.warn(
              `[context-manager] High-context compact guard triggered: ` +
                `${usagePercent.toFixed(1)}% > ${CONTEXT_COMPACT_REFUSE_PERCENT}%. ` +
                `Deterministic cut: keep ${keptCount}/${branch.length} entries; prepared ` +
                `span trimmed to [${spanStart}..${cutIndex - 1}].`,
            );
          } else {
            log.warn(
              `[context-manager] High-context compact guard triggered: ` +
                `${usagePercent.toFixed(1)}% > ${CONTEXT_COMPACT_REFUSE_PERCENT}%. ` +
                `Prepared boundary-aware span preserved unchanged ` +
                `(the deterministic cut [..${cutIndex - 1}] requires no trim).`,
            );
          }
        } else {
          // Edge case: can't determine cut point - log and fall through.
          log.warn(
            `[context-manager] High-context guard: context at ${usagePercent.toFixed(1)}% ` +
              `but could not determine cut point (branch=${branch.length}, cutEntryId=${cutEntryId}). ` +
              `Falling through to normal compaction path.`,
          );
        }
      }
    } catch (err) {
      // If guard itself fails, fall through to normal compaction without modifying prep.
      log.error("[context-manager] High-context guard error, falling through:", err);
    }
  }
  return undefined;
}

export function prefilterSummarizationSpan(prep: any): void {
  // Removes duplicate reads, resolved errors, oversized non-critical outputs.
  // Reduces context before LLM call so LLM summarization has an easier job.
  if (prep?.messagesToSummarize?.length) {
    // Type bridge: filterSafeToRemove uses its own AgentMessage interface;
    // pi's messagesToSummarize uses pi's AgentMessage. Structurally compatible.
    const { filtered, stats } = filterSafeToRemove(prep.messagesToSummarize as FilterMessage[]);
    if (stats.totalRemoved > 0) {
      const pct = Math.round((1 - stats.afterTokens / stats.beforeTokens) * 100);
      log.info(
        `[context-manager] Pre-filter: removed ${stats.totalRemoved} messages ` +
          `(from ${stats.beforeTokens} to ${stats.afterTokens} tokens, saved ~${pct}%)`,
      );
      (prep as Preparation).messagesToSummarize = filtered;
    }
  }
}

export async function compressSummarizationSpan(ctx: ExtensionContext, prep: any): Promise<void> {
  // Compresses semantic units (redundant tool results, bloated reasoning chains,
  // low-value exchanges) before LLM summarization.
  // Uses adaptive compression level based on session state (turn count,
  // context usage %) to control how aggressively we compress.
  if (prep?.messagesToSummarize?.length) {
    try {
      // Determine adaptive compression level from session metrics
      const audit = analyzeSession(ctx);
      // Use current session context usage instead of cross-session peak
      // (getPeakUsagePercent leaked peakUsage across sessions, causing
      // aggressive compression in sessions that never hit high usage).
      const currentUsage = audit.usage.percent;
      // ExtensionContext has no turnCount - use audit.branchLength as proxy
      const proxyTurnCount = audit.branchLength ?? 0;
      const decision = await determineCompressionLevel(ctx, {
        turnCount: proxyTurnCount,
        turnsSinceCompression:
          proxyTurnCount - (getCmState(ctx).lastCompressionStats?.turnRange?.to ?? 0),
        consecutiveFailures: 0,
        reasoningChainDepth: audit.recommendations.length > 3 ? 4 : 1,
        messageCount: prep.messagesToSummarize.length,
      });
      const baseLevel = decision.level;
      // Escalate compression level when current context is near-full
      const compressionLevel =
        currentUsage > 85 ? (baseLevel === "short-term" ? "medium-term" : "long-term") : baseLevel;

      const { compressed, stats: scStats } = semanticCompress(
        (prep as Preparation).messagesToSummarize as CoreAgentMessage[],
        compressionLevel,
      );
      if (scStats.messagesOut < scStats.messagesIn) {
        log.info(
          `[context-manager] Semantic compress[${compressionLevel}]: ` +
            `${scStats.messagesIn}->${scStats.messagesOut} msgs ` +
            `(${scStats.unitsCollapsed} collapsed, ${scStats.unitsDropped} dropped)`,
        );
        (prep as Preparation).messagesToSummarize = compressed;

        // Store compression metadata for retrieval quality scoring
        try {
          const state = getCmState(ctx);
          state.lastCompressionStats = {
            ...scStats,
            turnRange: {
              from: proxyTurnCount,
              to: proxyTurnCount,
            },
            timestamp: Date.now(),
          };
        } catch {
          log.warn("[context-manager] failed to emit end-of-turn context signal");
        }
      }
    } catch (err) {
      log.error("session_before_compact semantic compression error:", err);
    }
  }
}
