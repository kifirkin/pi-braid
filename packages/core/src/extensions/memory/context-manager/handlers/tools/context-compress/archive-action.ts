/**
 * The `archive` action of the context_compress tool: range resolution,
 * range-mode persistence, and the compaction arm.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { analyzeSession } from "../../../analysis.js";
import * as timerMod from "../../../../../scheduling/timer/index.js";
import { getCmState, log, recordNavigationAction } from "../../shared.js";
import { snapBoundaryOutsideToolBatch } from "../../tool-batch-boundary.js";
import { clampedBoundary } from "../../compaction.js";
import { formatTokensK } from "../../../../../../lib/detection/context-usage.js";
import { captureUsage, optionalNumber, optionalString, resolveTagToIndex } from "./helpers.js";
import { hasPendingLlmCompaction, scheduleCompactionAtBatchSettle } from "./batch-settle.js";

export function runArchiveAction(pi: ExtensionAPI, ctx: any, params: any, action: string): any {
  const { topic, summary } = params;
  if (!topic || !summary) {
    return {
      content: [
        {
          type: "text" as const,
          text: "topic and summary are required for action=archive",
        },
      ],
      details: { action, error: "missing required params" },
    };
  }

  // LLM-class dedup: refuse BEFORE any state write. An already-armed
  // compaction fires when the run settles with the FIRST declaration's
  // range; a second arm here would overwrite rangeMode (clobber-class
  // loss) and queue an entry that can never fire.
  if (hasPendingLlmCompaction(ctx)) {
    return {
      content: [
        {
          type: "text" as const,
          text: [
            `**Archive skipped — a compaction is already armed and will fire when the run settles.**`,
            `Nothing was recorded for "${topic}"; the pending compaction covers the cleanup.`,
            `After it lands, re-run this archive if the range still needs a record.`,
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

  const usageBefore = captureUsage(ctx);
  const sessionLength = analyzeSession(ctx).branchLength;

  // Resolve range via priority: startTag/endTag > beforeTag > range > keepRecentTurns > startIndex/endIndex > auto
  const startTag = optionalString(params.startTag);
  const endTag = optionalString(params.endTag);
  const beforeTag = optionalString(params.beforeTag);
  const range = optionalString(params.range);
  const keepRecentTurns = optionalNumber(params.keepRecentTurns);
  const rawStartIndex = optionalNumber(params.startIndex);
  const rawEndIndex = optionalNumber(params.endIndex);
  let startIndex: number | undefined = rawStartIndex;
  let endIndex: number | undefined = rawEndIndex;

  const hasStringSelector =
    startTag !== undefined ||
    endTag !== undefined ||
    beforeTag !== undefined ||
    range !== undefined;
  // 0 turns is never a usable instruction (priority 3 refuses it), so a
  // 0 here is a blank conversion too.
  const keepRecentTurnsNamed = keepRecentTurns !== undefined && keepRecentTurns > 0;

  // The blank numeric signature: a blank-filled call arrives as
  // {startIndex: 0, endIndex: 0}, a pair that selects nothing a caller
  // could have meant (a real 0 start bound travels with a non-zero
  // end). Refuse before any state write when nothing else names a
  // span; otherwise read the pair as absent and let the named selector
  // decide.
  if (rawStartIndex === 0 && rawEndIndex === 0) {
    if (!hasStringSelector && !keepRecentTurnsNamed) {
      return {
        content: [
          {
            type: "text" as const,
            text:
              "context_compress archive: startIndex/endIndex both resolved to 0 and no " +
              "tag/range/keepRecentTurns was given; blank numeric selectors cannot select " +
              "a span. Name startTag/endTag/beforeTag/range/keepRecentTurns instead.",
          },
        ],
        details: { action, error: "blank numeric selectors named no span" },
      };
    }
    startIndex = undefined;
    endIndex = undefined;
  }

  // Priority 1: Tag-based range
  if (startTag !== undefined) {
    const idx = resolveTagToIndex(ctx, startTag);
    if (idx < 0) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Tag '${startTag}' not found in session branch. Use context_navigate action=log to see available tags.`,
          },
        ],
        details: { action, error: `tag not found: ${startTag}` },
      };
    }
    startIndex = idx;

    if (endTag !== undefined) {
      const idxEnd = resolveTagToIndex(ctx, endTag);
      if (idxEnd < 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Tag '${endTag}' not found in session branch. Use context_navigate action=log to see available tags.`,
            },
          ],
          details: { action, error: `tag not found: ${endTag}` },
        };
      }
      endIndex = idxEnd;
    }
  }

  // A start tag names where the archive begins, not where it ends:
  // without a usable end bound the resolution below would either
  // auto-clobber the resolved start index (endIndex absent) or die on
  // the generic invalid-range sentence (endIndex 0 from a blank).
  if (startTag !== undefined && endTag === undefined && (endIndex === undefined || endIndex <= 0)) {
    return {
      content: [
        {
          type: "text" as const,
          text: "startTag requires endTag or endIndex; use beforeTag to archive everything before a tag.",
        },
      ],
      details: { action, error: "startTag without endTag or endIndex" },
    };
  }

  // Priority 1b: beforeTag convenience (archive everything before this tag)
  if (startIndex === undefined && beforeTag !== undefined) {
    const idx = resolveTagToIndex(ctx, beforeTag);
    if (idx < 0) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Tag '${beforeTag}' not found in session branch. Use context_navigate action=log to see available tags.`,
          },
        ],
        details: { action, error: `tag not found: ${beforeTag}` },
      };
    }
    startIndex = 0;
    endIndex = Math.max(0, idx - 1);
  }

  // Priority 2: Percentage-based range
  if (range !== undefined && (startIndex === undefined || endIndex === undefined)) {
    const match = range.match(/^(\d+)%$/);
    if (!match) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Invalid range format: '${range}'. Use 'N%' e.g. '80%'.`,
          },
        ],
        details: { action, error: `invalid range: ${range}` },
      };
    }
    const pct = parseInt(match[1], 10);
    if (pct <= 0 || pct > 100) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Range must be 1-100%. Got ${pct}%.`,
          },
        ],
        details: { action, error: `invalid percentage: ${pct}` },
      };
    }
    const count = Math.max(1, Math.floor((sessionLength * pct) / 100));
    startIndex = 0;
    endIndex = count - 1;
  }

  // Priority 3: Keep-recent-turns
  if ((startIndex === undefined || endIndex === undefined) && keepRecentTurns !== undefined) {
    const keep = keepRecentTurns;
    if (keep <= 0) {
      return {
        content: [
          {
            type: "text" as const,
            text: "keepRecentTurns must be >= 1.",
          },
        ],
        details: { action, error: "invalid keepRecentTurns" },
      };
    }

    const sm = ctx.sessionManager;
    const branch = sm.getBranch() ?? [];
    // Branch entries wrap the message: a user turn is
    // entry.type === "message" with entry.message.role === "user".
    // Matching entry.type/entry.role directly never matches, which
    // collapsed every keepRecentTurns span to [0..0].
    let userMessagesSeen = 0;
    let cutIndex = 0;
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry?.type === "message" && (entry as any).message?.role === "user") {
        userMessagesSeen++;
        if (userMessagesSeen >= keep) {
          cutIndex = i;
          break;
        }
      }
    }
    startIndex = 0;
    endIndex = Math.max(0, cutIndex - 1);
  }

  // Default: auto-select oldest ~20%
  if (startIndex === undefined || endIndex === undefined) {
    const archiveCount = Math.min(Math.max(Math.floor(sessionLength * 0.2), 10), 100);
    startIndex = 0;
    endIndex = archiveCount - 1;
  }

  if (startIndex < 0 || endIndex < startIndex) {
    // endIndex 0 under a positive startIndex is the blank-selector
    // signature, not a number the caller typed: name the hypothesis.
    // Genuinely invalid numbers keep the generic sentence.
    if (endIndex === 0 && startIndex > 0) {
      return {
        content: [
          {
            type: "text" as const,
            text:
              `Invalid range: endIndex is 0 while startIndex is ${startIndex} - a blank ` +
              `endIndex selector ("") is converted to 0 by argument validation; send a ` +
              `real endIndex or name the span with beforeTag/range.`,
          },
        ],
        details: { action, error: "endIndex 0 (blank selector) below startIndex" },
      };
    }
    return {
      content: [
        {
          type: "text" as const,
          text: "Invalid range: startIndex must be >= 0 and endIndex must be >= startIndex",
        },
      ],
      details: { action, error: true },
    };
  }

  const sm = ctx.sessionManager;

  // Persist range-mode state so session_before_compact honors the declared
  // range as the real compaction boundary (commitment-preserving anchor).
  const branch: Array<{ id: string; type?: string; message?: unknown }> =
    typeof sm.getBranch === "function" ? (sm.getBranch() ?? []) : [];
  // The declared boundary is a supplied one: snap it out of any tool
  // batch it lands in (HTTP 400: a kept slice that opens with a tool
  // result has no preceding tool_calls), and clamp it in front of the
  // branch's most recent compaction. A range that reaches back past one
  // would write a boundary that resurrects everything it folded. A
  // boundary at the branch end stays undefined - there is no entry to
  // keep.
  const candidateBoundary = endIndex + 1;
  const boundaryIndex =
    candidateBoundary < branch.length
      ? clampedBoundary(
          branch,
          snapBoundaryOutsideToolBatch(branch, candidateBoundary),
          "Archive range boundary",
        ).index
      : candidateBoundary;
  const firstKeptEntryId = branch[boundaryIndex]?.id;
  try {
    const cmState = getCmState(ctx);
    cmState.rangeMode = {
      active: true,
      startIndex,
      endIndex,
      summary,
      topic,
      firstKeptEntryId,
      boundaryIsBranchEnd: boundaryIndex >= branch.length,
      timestamp: Date.now(),
    };
  } catch {
    log.warn("[context-compress] Failed to persist rangeMode");
  }

  pi.appendEntry("context_compression", {
    topic,
    startIndex,
    endIndex,
    summary,
    timestamp: Date.now(),
  });

  // Honest-by-understatement feedback.
  // The declared range + summary are recorded as the archive anchor
  // (audit metadata entry + rangeMode), but the feedback NEVER claims a
  // specific removed range ("entries N..M removed" / "Compressed N
  // messages") and never promises a specific boundary — the actual cut
  // is pi-core's compaction decision, so the tool reports an ESTIMATED
  // cut only. Contract: claim less than what happened, never more. The
  // REAL before-% is still reported (no fabricated post-% — a
  // linear-token estimate would be misleading).
  const count = endIndex - startIndex + 1;
  const feedbackLines: string[] = [
    `Archive recorded: "${topic}" — ~${count} entries before the archive point, estimated.`,
  ];
  if (usageBefore) {
    feedbackLines.push(
      `  Before: ${usageBefore.percent.toFixed(1)}% used (${formatTokensK(usageBefore.tokens)} tokens)`,
    );
  }
  feedbackLines.push(
    "",
    "Compaction is armed and fires when the run settles — live usage " +
      "will NOT drop until it fires.",
    "Verify after it lands: context_inspect(detail='quick') shows the drop and any still-pending " +
      "arm. It is a cold tool: tool_search first.",
  );

  // Cancel any stale resume timer from a previous compaction cycle.
  try {
    const sessionId =
      (
        ctx as { sessionManager?: { getSessionId?: () => string } }
      )?.sessionManager?.getSessionId?.() ?? "anonymous";
    timerMod.cancelTimersByTag(sessionId, "compaction-resume");
    timerMod.cancelTimersByTag(sessionId, "auto-compaction-resume");
  } catch {
    // Non-fatal - timer unavailable
  }

  // Skip follow-up compact only when REAL usage is genuinely low (<30%).
  // Never skip on a linear-token estimate — that drops a needed
  // compaction while claiming a freed percentage.
  let compactionTriggered = true;
  if (usageBefore && usageBefore.percent < 30) {
    compactionTriggered = false;
    feedbackLines.push(
      "",
      `  Skipped follow-up compact (real context ${usageBefore.percent.toFixed(1)}% — already low). No estimation used.`,
    );
  } else {
    scheduleCompactionAtBatchSettle(
      pi,
      ctx,
      {},
      {
        kind: "archive",
        firstKeptEntryId,
      },
    );
  }

  // The archive range was declared and compaction armed — count it.
  recordNavigationAction(ctx, "archive");

  // An untagged session just archived without a
  // navigation checkpoint — gently remind that tagging before archiving
  // makes recovery lossless. Only on the archive SUCCESS path, only when
  // the session has zero recorded tags (adopters are not nagged).
  if ((getCmState(ctx).navigationAdoption?.tags ?? 0) === 0) {
    feedbackLines.push(
      "",
      "Tip: context_navigate(action=tag) before archives makes recovery lossless.",
    );
  }

  return {
    content: [
      {
        type: "text" as const,
        text: feedbackLines.join("\n"),
      },
    ],
    details: {
      action,
      compressed: count,
      topic,
      startIndex,
      endIndex,
      honorRange: true,
      compactionTriggered,
    },
  };
}
