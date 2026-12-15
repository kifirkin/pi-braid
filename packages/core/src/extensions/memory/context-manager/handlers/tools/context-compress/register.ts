/**
 * Registers the context_compress tool and its batch-settle event handlers.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { onEvent } from "../../../../../../lib/events/event-types.js";
import {
  TOOL_EXECUTION_START,
  TOOL_EXECUTION_END,
  AGENT_SETTLED,
  TURN_END,
} from "../../../../../../lib/core/event-names.js";
import { isCompactionActive } from "../../shared.js";
import { tokenArms } from "../../../../../../lib/detection/context-usage.js";
import { captureUsage, recordBackstopFire } from "./helpers.js";
import {
  firePendingCompactionsIfSettled,
  getBatchSettleState,
  releaseSettledToolCallIds,
  toolCallIdOf,
  UNIDENTIFIED_TOOL_CALL,
} from "./batch-settle.js";
import { contextCompressSchema } from "./schema.js";
import { runCompactAction } from "./compact-action.js";
import { runArchiveAction } from "./archive-action.js";
import { runDeepCleanAction } from "./deep-clean-action.js";
import { runSlideAction } from "./slide-action.js";

export function registerContextCompress(pi: ExtensionAPI): void {
  // Batch-settle scheduling: track the ACTIVE tool calls of every running
  // batch by call id and fire the deferred compaction when the run settles
  // (plus the 0.90W backstop at a turn boundary). Never mid-batch (would drop
  // a parallel sibling's result) and never at tool_execution_end (the run is
  // still live there — an aborting compact would surface a spurious "This
  // operation was aborted" error and tear the finishing turn).
  onEvent(pi, TOOL_EXECUTION_START, (event: any, ctx: any) => {
    try {
      const st = getBatchSettleState(ctx);
      st.activeToolCallIds.add(toolCallIdOf(event) ?? UNIDENTIFIED_TOOL_CALL);
    } catch {
      // Settle tracking is unavailable — the pending compact then fires only
      // via AGENT_SETTLED below, which is the conservative path.
    }
  });
  onEvent(pi, TOOL_EXECUTION_END, (event: any, ctx: any) => {
    try {
      const id = toolCallIdOf(event);
      // Only this call's id is released: a sibling's id survives its own end
      // event, so the batch stays active until that sibling releases too.
      if (id) getBatchSettleState(ctx).activeToolCallIds.delete(id);
      // NOTE: do NOT fire here. The run is still active (the agent is
      // processing this tool's result and streaming its next response); an
      // aborting compact now would surface a spurious "This operation was
      // aborted" error and tear the finishing turn. The settle drain owns the
      // fire.
    } catch {
      // Settle tracking unavailable — see TOOL_EXECUTION_START above; the
      // AGENT_SETTLED handler remains the conservative trigger.
    }
  });
  onEvent(pi, TURN_END, (event: any, ctx: any) => {
    // The 0.90W hard backstop, the ONLY drain that fires while the run may
    // still dispatch. Below it the queue waits for `agent_settled`: the loop
    // polls its steering queue after this dispatch and a single queued steer
    // starts another request, which the deferred ctx.compact() would abort.
    // Above it the overflow is the worse failure: a run kept alive by
    // continuous steers never settles, and without this cut the queue stays
    // armed until the context is gone.
    //
    // The persisted results carry the toolCallIds of the calls they answer,
    // which releases a call whose tool_execution_end never arrived; an active
    // id with NO result in this event is kept (it may still be executing, and
    // a count could not tell which sibling completed). The active set is never
    // blanket-reset here; agent_settled owns that release.
    try {
      const st = getBatchSettleState(ctx);
      releaseSettledToolCallIds(st, event?.toolResults);
      if (st.pending.length === 0 || st.activeToolCallIds.size > 0) return;
      if (isCompactionActive(ctx)) return;
      const usage = captureUsage(ctx);
      if (!usage || usage.tokens < tokenArms(usage.contextWindow).backstop) return;
      recordBackstopFire(usage);
      firePendingCompactionsIfSettled(ctx, st);
    } catch {
      // A failed backstop check must not tear the turn_end event pipeline;
      // the queue stays armed for the settle drain.
    }
  });
  onEvent(pi, AGENT_SETTLED, (_event: any, ctx: any) => {
    // The one unconditional drain: `agent_settled` is emitted after the run
    // is no longer active, so ctx.compact()'s abort() is a clean no-op — no
    // torn request, and the post-compaction resume wake lands when the
    // session is idle/promptable. The whole pending queue drains here
    // (coalesced), and the active set is cleared first so a parked compaction
    // always fires even when a start never saw its end.
    try {
      const st = getBatchSettleState(ctx);
      st.activeToolCallIds.clear();
      firePendingCompactionsIfSettled(ctx, st);
    } catch {
      // A failed settle trigger must not tear down the AGENT_SETTLED event
      // pipeline; the pending compactions retry on the next settle cycle.
    }
  });

  pi.registerTool({
    name: "context_compress",
    label: "Context Compress",
    promptSnippet:
      "Free context space by compaction or archiving; archive first, slide or compact when it can run safely",
    description:
      "Free up context space; prefer archive over compact. " +
      "For long sessions, tag your position with context_navigate(action=tag) and archive deliberately with " +
      "context_compress(action=archive) BEFORE considering compaction — compaction is a bounded safety net " +
      "(substantive, skippable when input unchanged, verifiable, originals recoverable). " +
      "Never in a parallel batch (it aborts the turn). Use explicit speaker labels in summaries.",
    parameters: contextCompressSchema,
    execute: async (
      _toolCallId: string,
      params: any,
      _signal: any,
      _onUpdate: any,
      ctx: any,
    ): Promise<any> => {
      const action = params.action;

      // COMPACT
      if (action === "compact") {
        return runCompactAction(pi, ctx, params, action);
      }

      // ARCHIVE
      if (action === "archive") {
        return runArchiveAction(pi, ctx, params, action);
      }

      // DEEP_CLEAN
      if (action === "deep_clean") {
        return runDeepCleanAction(pi, ctx, params, action);
      }

      // SLIDE
      if (action === "slide") {
        return runSlideAction(pi, ctx, params, action);
      }

      return {
        content: [
          {
            type: "text" as const,
            text: "Unknown action. Use compact, archive, deep_clean, or slide.",
          },
        ],
        details: { action, error: true },
      };
    },
  });
}
