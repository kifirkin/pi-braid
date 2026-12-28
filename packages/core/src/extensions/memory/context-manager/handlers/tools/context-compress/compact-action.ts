/**
 * The `compact` action of the context_compress tool.
 */

import type { CompactOptions, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as timerMod from "../../../../../scheduling/timer/index.js";
import { recordNavigationAction } from "../../shared.js";
import { formatTokensK } from "../../../../../../lib/detection/context-usage.js";
import { captureUsage } from "./helpers.js";
import { scheduleCompactionAtBatchSettle } from "./batch-settle.js";

export function runCompactAction(pi: ExtensionAPI, ctx: any, params: any, action: string): any {
  try {
    const usage = captureUsage(ctx);

    // Explicit summarizing compaction is bounded by serialized-size chunk
    // planning, partial-prefix progress and a non-lossy extractive fallback, so
    // never refuse it at high usage or redirect it to a raw unsummarized slide.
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

    // Skip only trivially small contexts (< 32K tokens) where compaction costs
    // more than it saves. Use absolute tokens, not a window percent: 250K
    // tokens on a 1M window is 25% and is a valid early-compaction request.
    if (usage && usage.tokens < 32_000) {
      return {
        ...result,
        content: [
          {
            type: "text" as const,
            text: [
              `**Compact skipped — context tiny (${formatTokensK(usage.tokens)} tokens).**`,
              `Compaction costs more than it saves below 32K tokens. Use context_inspect(detail="quick") to verify (cold tool: tool_search first).`,
            ].join("\n"),
          },
        ],
        details: {
          ...result.details,
          skipped: true,
          reason: `context ${formatTokensK(usage.tokens)} tokens < 32K tokens minimum`,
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
