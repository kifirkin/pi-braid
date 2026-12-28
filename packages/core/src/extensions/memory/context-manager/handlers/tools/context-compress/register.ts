/**
 * Registers the context_compress tool and its batch-settle event handlers.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { onEvent } from "../../../../../../lib/events/event-types.js";
import {
  SESSION_TREE,
  TOOL_EXECUTION_START,
  TOOL_EXECUTION_END,
  AGENT_SETTLED,
  TURN_END,
  SESSION_COMPACT,
  SESSION_COMPACT_FAILED,
  SESSION_SHUTDOWN,
} from "../../../../../../lib/core/event-names.js";
import {
  closeCompactionScheduler,
  clearPendingCompactions,
  firePendingCompactionsIfSettled,
  getBatchSettleState,
  releaseCompactionSchedulerLatch,
  releaseSettledToolCallIds,
  toolCallIdOf,
  UNIDENTIFIED_TOOL_CALL,
} from "./batch-settle.js";
import {
  noteCompactionFailedForAutoArm,
  noteCompactionLandedForAutoArm,
  resetAutoArmGateForBranchJump,
} from "./auto-arm.js";
import { contextCompressSchema } from "./schema.js";
import { runCompactAction } from "./compact-action.js";
import { runArchiveAction } from "./archive-action.js";
import { runDeepCleanAction } from "./deep-clean-action.js";
import { runSlideAction } from "./slide-action.js";

export function registerContextCompress(pi: ExtensionAPI): void {
  onEvent(pi, TOOL_EXECUTION_START, (event: any, ctx: any) => {
    try {
      const st = getBatchSettleState(ctx);
      st.activeToolCallIds.add(toolCallIdOf(event) ?? UNIDENTIFIED_TOOL_CALL);
    } catch {
      // Settle tracking is unavailable - agent_settled is the conservative drain.
    }
  });
  onEvent(pi, TOOL_EXECUTION_END, (event: any, ctx: any) => {
    try {
      const id = toolCallIdOf(event);
      // Only this call's id is released: a sibling's id survives its own end
      // event. Never fire here - the run is still streaming its next response.
      if (id) getBatchSettleState(ctx).activeToolCallIds.delete(id);
    } catch {
      // Settle tracking unavailable - see TOOL_EXECUTION_START above.
    }
  });
  onEvent(pi, TURN_END, (event: any, ctx: any) => {
    // Bookkeeping ONLY: release ids that persisted toolResults account for.
    // `turn_end` is NEVER a compaction drain: the loop polls its steering queue
    // after this event and any queued steer dispatches a request that a manual
    // ctx.compact() would abort. Immediate pressure protection belongs to
    // pi-core's non-aborting native threshold compaction, not this queue.
    try {
      const st = getBatchSettleState(ctx);
      releaseSettledToolCallIds(st, event?.toolResults);
    } catch {
      // A failed bookkeeping pass must not tear the turn_end pipeline.
    }
  });
  onEvent(pi, AGENT_SETTLED, (_event: any, ctx: any) => {
    // The ONLY drain boundary: pi-core emits agent_settled after clearing
    // _isAgentRunActive, and firePendingCompactionsIfSettled re-checks
    // ctx.isIdle(), compaction-active, and active tool ids right before
    // invoking ctx.compact().
    try {
      const st = getBatchSettleState(ctx);
      st.activeToolCallIds.clear();
      firePendingCompactionsIfSettled(ctx, st);
    } catch {
      // A failed settle trigger leaves the queue armed for the next settle.
    }
  });
  onEvent(pi, SESSION_COMPACT, (_event: any, ctx: any) => {
    // A compaction landed: release the in-flight latch and drop any leftover
    // pre-compaction armed items so they cannot cut a second time right after
    // this compaction lands. Record post-cut usage for the auto-arm gate.
    releaseCompactionSchedulerLatch(ctx, true);
    noteCompactionLandedForAutoArm(ctx);
  });
  onEvent(pi, SESSION_COMPACT_FAILED, (_event: any, ctx: any) => {
    releaseCompactionSchedulerLatch(ctx, false);
    noteCompactionFailedForAutoArm(ctx);
  });
  onEvent(pi, SESSION_SHUTDOWN, (_event: any, ctx: any) => {
    closeCompactionScheduler(ctx);
  });
  const onTreeJump = (_event: any, ctx: any) => {
    // Branch leaf jump: a cut or range id armed on the old branch can land on
    // an unrelated branch later (or after /reload). Drop it before leaf moves.
    clearPendingCompactions(ctx);
    resetAutoArmGateForBranchJump(ctx);
  };
  onEvent(pi, "session_before_tree", onTreeJump);
  onEvent(pi, SESSION_TREE, onTreeJump);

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
      "Compaction is queued and runs after the run settles while idle (never mid-turn). " +
      "action=slide drops entries without an LLM summary; action=compact summarizes via LLM. Use explicit speaker labels in summaries.",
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
