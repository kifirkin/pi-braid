/**
 * The `compact` action of the context_compress tool.
 */

import type { CompactOptions, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as timerMod from "../../../../../scheduling/timer/index.js";
import { CONTEXT_COMPACT_REFUSE_PERCENT } from "../../../../../../lib/detection/context-thresholds.js";
import { recordNavigationAction } from "../../shared.js";
import { formatTokensK } from "../../../../../../lib/detection/context-usage.js";
import { captureUsage } from "./helpers.js";
import { scheduleCompactionAtBatchSettle } from "./batch-settle.js";

export function runCompactAction(pi: ExtensionAPI, ctx: any, params: any, action: string): any {
  try {
    const usage = captureUsage(ctx);

    // SAFETY GUARD: compaction (action="compact") causes "max call stack" errors
    // when context exceeds the CONTEXT_COMPACT_REFUSE_PERCENT threshold (owner:
    // lib/detection/context-thresholds.ts). The destructive AI-supervised compaction can
    // leave the session in an unstable state (corrupted messages, 403 blocks).
    // Use action="slide" instead — it's deterministic, entry-based, no LLM call.
    if (usage && usage.percent > CONTEXT_COMPACT_REFUSE_PERCENT) {
      return {
        content: [
          {
            type: "text" as const,
            text: [
              `**Compact refused — context at ${usage.percent.toFixed(1)}% (>${CONTEXT_COMPACT_REFUSE_PERCENT}% threshold).**`,
              `Destructive AI-supervised compaction (action="compact") causes max-call-stack`,
              `crashes and session corruption above ${CONTEXT_COMPACT_REFUSE_PERCENT}% usage.`,
              ``,
              `Use **action="slide"** instead — deterministic, entry-based, no LLM:`,
              `  context_compress(action="slide")`,
              `  context_compress(action="slide", keep=80)  # keep recent 80 entries`,
              ``,
              `Run context_inspect(detail="quick") first to assess current state (cold tool: tool_search first).`,
            ].join("\n"),
          },
        ],
        details: {
          action,
          refused: true,
          reason: `context ${usage.percent.toFixed(1)}% > ${CONTEXT_COMPACT_REFUSE_PERCENT}% threshold`,
          suggestion: { tool: "context_compress", action: "slide" },
        },
      };
    }

    const usageLine2 = usage
      ? `${usage.percent.toFixed(1)}% used (${formatTokensK(usage.tokens)} tokens)`
      : "unknown";

    const result = {
      content: [
        {
          type: "text" as const,
          text: [
            `**Compaction scheduled.**`,
            `  Before: ${usageLine2}`,
            `  Keep recent: ${params?.keep ?? "auto"}`,
            ``,
            `Compaction armed; it fires when the run settles — live usage will NOT drop until it lands.`,
            `Agent will resume automatically after compaction completes.`,
            `Run context_inspect(detail='quick') after resume to verify (cold tool: tool_search first).`,
          ].join("\n"),
        },
      ],
      details: {
        action,
        compactionTriggered: true,
        keep: params?.keep ?? "auto",
      },
    };

    try {
      // Cancel any stale resume timer from a previous compaction cycle.
      const sessionId =
        (
          ctx as { sessionManager?: { getSessionId?: () => string } }
        )?.sessionManager?.getSessionId?.() ?? "anonymous";
      timerMod.cancelTimersByTag(sessionId, "compaction-resume");
      timerMod.cancelTimersByTag(sessionId, "auto-compaction-resume");
    } catch {
      // Non-fatal - timer unavailable
    }

    const options: CompactOptions = {};
    if (params?.keep != null) {
      options.customInstructions = `Keep the most recent ${params.keep} messages.`;
    }

    // Skip compact if context is already low — pi-core returns
    // "nothing to compact" as a whisper, which is confusing noise.
    if (usage && usage.percent < 30) {
      return {
        ...result,
        content: [
          {
            type: "text" as const,
            text: [
              `**Compact skipped — context at ${usage.percent.toFixed(1)}% (already low).**`,
              `No compaction needed. Use context_inspect(detail="quick") to verify (cold tool: tool_search first).`,
            ].join("\n"),
          },
        ],
        details: {
          ...result.details,
          skipped: true,
          reason: `context ${usage.percent.toFixed(1)}% < 30% threshold`,
        },
      };
    }

    scheduleCompactionAtBatchSettle(pi, ctx, options, { kind: "compact" });

    // Compact was scheduled (a real compaction is armed) — count it.
    recordNavigationAction(ctx, "compact");
    return result;
  } catch (e: any) {
    return {
      content: [{ type: "text" as const, text: `Failed to compact: ${e.message}` }],
      details: { action, error: e.message },
    };
  }
}
