/**
 * The `deep_clean` action of the context_compress tool: tag, archive anchor,
 * and the compaction arm in one call.
 */

import type { CompactOptions, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { recordNavigationAction } from "../../shared.js";
import { captureUsage, optionalString, resolveTagToIndex } from "./helpers.js";
import { hasPendingLlmCompaction, scheduleCompactionAtBatchSettle } from "./batch-settle.js";

export function runDeepCleanAction(pi: ExtensionAPI, ctx: any, params: any, action: string): any {
  const topic = params.topic;
  const summary = params.summary;
  if (!topic || !summary) {
    return {
      content: [
        {
          type: "text" as const,
          text: "topic and summary are required for action=deep_clean",
        },
      ],
      details: { action, error: "missing required params" },
    };
  }

  // LLM-class dedup (same contract as archive): an armed compaction
  // fires when the run settles; refuse before writing the tag or the
  // archive anchor so the first declaration stands unmodified.
  if (hasPendingLlmCompaction(ctx)) {
    return {
      content: [
        {
          type: "text" as const,
          text: [
            `**Deep clean skipped — a compaction is already armed and will fire when the run settles.**`,
            `Nothing was tagged for "${topic}"; the pending compaction covers the cleanup.`,
          ].join("\n"),
        },
      ],
      details: {
        action,
        skipped: true,
        reason: "compaction-already-pending",
        topic,
      },
    };
  }

  const tagName = optionalString(params.tagName) ?? "before-cleanup";
  const usageBefore = captureUsage(ctx);

  try {
    const sm = ctx.sessionManager;
    const branch = sm.getBranch() ?? [];
    const currentLeaf = branch.length > 0 ? branch[branch.length - 1].id : null;
    if (currentLeaf) {
      sm.appendLabelChange(currentLeaf, tagName);
    }

    const tagIndex = currentLeaf ? resolveTagToIndex(ctx, tagName) : -1;
    const archiveEnd = tagIndex > 0 ? tagIndex - 1 : -1;

    if (archiveEnd >= 0) {
      pi.appendEntry("context_compression", {
        topic,
        startIndex: 0,
        endIndex: archiveEnd,
        summary,
        timestamp: Date.now(),
        fromDeepClean: true,
      });
    }

    const options: CompactOptions = {};
    scheduleCompactionAtBatchSettle(pi, ctx, options, { kind: "deep_clean" });

    // The deep-clean pipeline actually ran (tag + archive + compact).
    recordNavigationAction(ctx, "deep_clean");

    const count = archiveEnd >= 0 ? archiveEnd + 1 : 0;
    const usageLine = usageBefore ? ` (before: ${usageBefore.percent.toFixed(1)}%)` : "";

    return {
      content: [
        {
          type: "text" as const,
          text: [
            `**Deep clean triggered.**`,
            `  1. Tagged '${tagName}' at current position`,
            `  2. ~${count} entries before the tag point, estimated`,
            `  3. Compaction scheduled${usageLine}`,
            "",
            `Compaction armed; it fires when the run settles — live usage will NOT drop until it lands.`,
            `Agent will resume automatically after compaction completes.`,
            `Run context_inspect(detail='quick') after resume to verify (cold tool: tool_search first).`,
            "",
            `Topic: ${topic}`,
          ].join("\n"),
        },
      ],
      details: {
        action: "deep_clean",
        tagName,
        archived: count,
        compactionTriggered: true,
        topic,
      },
    };
  } catch (e: any) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Failed to deep clean: ${e.message}`,
        },
      ],
      details: { action, error: e.message },
    };
  }
}
