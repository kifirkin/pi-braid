// Pre-summarization preparation of the prepared span: the high-context
// deterministic guard, the safe-to-remove pre-filter, and semantic compression.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentMessage as CoreAgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentMessage as FilterMessage } from "../../../../lib/utils/filter-safe-to-remove.js";
import { filterSafeToRemove } from "../../../../lib/utils/filter-safe-to-remove.js";
import { determineCompressionLevel } from "../../../../lib/detection/compression-strategy.js";
import { semanticCompress } from "../semantic-compress.js";
import { analyzeSession } from "../analysis.js";
import { log, getCmState } from "./shared.js";

interface Preparation {
  messagesToSummarize?: unknown[];
}

export function applyHighContextGuard(ctx: ExtensionContext, prep: any, _event: any): any {
  // Bounded chunked summarization (serialized-size planning, partial-prefix
  // progress) and non-lossy extractive fallback keep summarization safe at
  // high usage, so never hijack preparation into a hardcoded 50-entry cut.
  // Record pre-compaction usage for the outcome budget verifier only.
  if (prep?.messagesToSummarize?.length) {
    try {
      const audit = analyzeSession(ctx);
      getCmState(ctx).preCompactionUsagePercent = audit.usage.percent;
    } catch (err) {
      log.debug(`[context-manager] pre-compaction usage sample skipped: ${String(err)}`);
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
