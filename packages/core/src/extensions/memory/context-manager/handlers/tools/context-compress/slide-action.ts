/**
 * The `slide` action of the context_compress tool: deterministic sliding
 * window compaction with no LLM call.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatTokensK } from "../../../../../../lib/detection/context-usage.js";
import { recordNavigationAction } from "../../shared.js";
import { captureUsage } from "./helpers.js";
import { armSlideCompaction } from "./slide-arm.js";

export function runSlideAction(pi: ExtensionAPI, ctx: any, params: any, action: string): any {
  try {
    const sm = ctx.sessionManager;
    if (!sm || typeof sm.getBranch !== "function") {
      return {
        content: [
          {
            type: "text" as const,
            text: "Session manager not available.",
          },
        ],
        details: { action, error: "no session manager" },
      };
    }

    const keepCount = params?.keep != null ? params.keep : 50;
    if (typeof keepCount !== "number" || keepCount < 1 || !Number.isFinite(keepCount)) {
      return {
        content: [
          {
            type: "text" as const,
            text: "keep must be a positive integer >= 1.",
          },
        ],
        details: { action, error: "invalid keep" },
      };
    }

    const branch = sm.getBranch() ?? [];
    if (branch.length <= keepCount) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Branch has ${branch.length} entries, which is <= keep (${keepCount}). Nothing to slide.`,
          },
        ],
        details: {
          action,
          keep: keepCount,
          branchLength: branch.length,
          slid: 0,
        },
      };
    }

    const usage = captureUsage(ctx);
    const usageLine = usage
      ? `${usage.percent.toFixed(1)}% used (${formatTokensK(usage.tokens)} tokens)`
      : "unknown";

    // Skip slide compact if context is already low — pi-core returns
    // "nothing to compact" as a confusing whisper. Checked BEFORE any
    // state write: a skipped slide must not leave slideMode armed for a
    // later compaction cycle to consume.
    if (usage && usage.percent < 30) {
      return {
        content: [
          {
            type: "text" as const,
            text: [
              `**Slide skipped — context at ${usage.percent.toFixed(1)}% (already low).**`,
              `No entries need dropping. Use context_inspect(detail="quick") to verify (cold tool: tool_search first).`,
            ].join("\n"),
          },
        ],
        details: {
          action,
          skipped: true,
          reason: `context ${usage.percent.toFixed(1)}% < 30% threshold`,
          branchLength: branch.length,
        },
      };
    }

    const armedSlide = armSlideCompaction(pi, ctx, keepCount);
    if (!armedSlide.armed) {
      if (armedSlide.reason === "branch-too-short") {
        return {
          content: [
            {
              type: "text" as const,
              text: `Branch has ${branch.length} entries, which is <= keep (${keepCount}). Nothing to slide.`,
            },
          ],
          details: {
            action,
            keep: keepCount,
            branchLength: branch.length,
            slid: 0,
          },
        };
      }
      if (armedSlide.reason === "nothing-to-drop") {
        return {
          content: [
            {
              type: "text" as const,
              text: [
                `**Slide refused: nothing would drop.**`,
                `  ${armedSlide.message}`,
                `  Nothing was armed; live usage is unchanged.`,
              ].join("\n"),
            },
          ],
          details: {
            action,
            refused: true,
            reason: armedSlide.reason,
            keep: keepCount,
            branchLength: branch.length,
            cutIndex: armedSlide.effectiveCutIndex,
            previousBoundaryIndex: armedSlide.previousBoundaryIndex,
            boundaryEntryId: armedSlide.boundaryEntryId,
            nextStep: armedSlide.nextStep,
          },
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: "Session manager not available.",
          },
        ],
        details: { action, error: "no session manager" },
      };
    }
    const {
      cutEntryId,
      cutIndex,
      requestedCutIndex,
      keptCount,
      droppedCount,
      clamped,
      snapped,
      previousBoundaryIndex,
      boundaryEntryId,
      keptTokens,
    } = armedSlide;

    // Expected after: the kept-slice token estimate the arm computed with the
    // auto-arm's per-entry estimator, over the window the before % uses.
    const afterPercent =
      usage && usage.contextWindow > 0 ? (keptTokens / usage.contextWindow) * 100 : null;

    // Slide window armed — count it as navigation adoption.
    recordNavigationAction(ctx, "slide");

    const feedbackLines: string[] = [
      `**Slide window compaction triggered.**`,
      `  Keep recent: ${keptCount} entries`,
      `  ~${droppedCount} entries before the slide point, estimated`,
      `  Before: ${usageLine}`,
    ];
    if (afterPercent !== null) {
      feedbackLines.push(
        `  Expected after: ~${afterPercent.toFixed(1)}% (~${formatTokensK(keptTokens)} tokens kept, estimated)`,
      );
    } else {
      feedbackLines.push(`  Expected after: ~${formatTokensK(keptTokens)} tokens kept, estimated`);
    }
    if (clamped) {
      feedbackLines.push(
        `  Cut clamped: keep=${keepCount} asked for index ${requestedCutIndex}, and the cut was moved past the last compaction boundary (entry ${boundaryEntryId}) to index ${cutIndex} (entry ${cutEntryId}).`,
      );
    }
    if (snapped) {
      feedbackLines.push(
        `  Cut moved: keep=${keepCount} asked for index ${requestedCutIndex}; the cut landed at index ${cutIndex} (entry ${cutEntryId}) to stay outside a tool batch.`,
      );
    }
    if (!clamped && !snapped && previousBoundaryIndex > 0) {
      feedbackLines.push(
        `  Cut past the last compaction boundary (entry ${boundaryEntryId}, index ${previousBoundaryIndex}): the cut lands at index ${cutIndex} (entry ${cutEntryId}).`,
      );
    }
    feedbackLines.push(
      "",
      `Compaction armed; it fires when the run settles — live usage will NOT drop until it lands.`,
      `Agent will resume automatically after compaction completes.`,
      `Run context_inspect(detail='quick') after resume to verify (cold tool: tool_search first).`,
    );

    return {
      content: [
        {
          type: "text" as const,
          text: feedbackLines.join("\n"),
        },
      ],
      details: {
        action,
        slideTriggered: true,
        keep: keepCount,
        kept: keptCount,
        dropped: droppedCount,
        branchLength: branch.length,
        cutEntryId,
        cutIndex,
        requestedCutIndex,
        keptTokens,
        estimatedKeptTokens: keptTokens,
        expectedAfterPercent: afterPercent,
        clamped,
        snapped,
        previousBoundaryIndex,
        boundaryEntryId,
      },
    };
  } catch (e: any) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Failed to slide: ${e.message}`,
        },
      ],
      details: { action, error: e.message },
    };
  }
}
