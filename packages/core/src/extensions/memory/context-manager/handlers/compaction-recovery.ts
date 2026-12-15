// Summary-cap recovery and the cycle's closing instructions: the bounded
// chunked recovery that replaces pi-core's default summarization on a retry
// cycle, the compaction instruction builder, and the memory-evict/thinking
// tail of session_before_compact.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { eventBus } from "../../../../lib/events/event-bus.js";
import { CONTEXT_COMPACT_REFUSE_PERCENT } from "../../../../lib/detection/context-thresholds.js";
import { analyzeSession } from "../analysis.js";
import { log, getCmState } from "./shared.js";
import {
  consumeBoundaryId,
  withCarriedSummary,
  buildDeterministicCut,
} from "./compaction-boundary.js";
import { summarizeSpanInChunks } from "./compaction-chunked.js";
import { armSummarizerThinkingOff } from "./compaction-state.js";

// Compaction Instructions Builder
// Generates smarter instructions for the summarization model.
// The key insight: tell the model WHAT to preserve, not just "summarize".

export function buildCompactionInstructions(audit: any): string[] {
  const instructions: string[] = [];

  // 1. Task state preservation
  if (audit.tagCount > 0) {
    instructions.push(
      `Session has ${audit.tagCount} checkpoint(s): preserve tag labels for navigation.`,
    );
  }

  // 2. Prune candidates - tell model what to cut
  const highPriorityPrune = audit.candidates?.filter((c: any) => c.score >= 0.6) ?? [];
  if (highPriorityPrune.length > 3) {
    instructions.push(
      `${highPriorityPrune.length} entries are prune candidates with low semantic value - summarize briefly.`,
    );
  }

  // 3. Context pressure - tell model how aggressive to be
  if (audit.usage.percent > 85) {
    instructions.push(
      `CRITICAL: Context at ${audit.usage.percent.toFixed(0)}% - aggressively summarize. ` +
        `Preserve: (1) active task/goals, (2) key file paths and edits, (3) error states. ` +
        `Discard: verbose tool outputs, repeated reads, exploration logs.`,
    );
  } else if (audit.usage.percent > CONTEXT_COMPACT_REFUSE_PERCENT) {
    instructions.push(
      `Context at ${audit.usage.percent.toFixed(0)}% - moderate summarization. ` +
        `Keep: task context, recent decisions, pending work. Summarize: older tool outputs.`,
    );
  }

  // 4. Semantic preservation rules
  instructions.push(
    "Preserve tool-call/result pairs together - never split a tool call from its result. " +
      "If a tool call produced an error, keep both the call and the error.",
  );

  // 5. Memory hint
  instructions.push(
    "After compaction: consider storing key learnings in memory for cross-session continuity.",
  );

  return instructions;
}

export async function trySummaryCapRecovery(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  event: any,
  prep: any,
): Promise<any> {
  // Bounded recovery for a summary token-cap failure (class "summary-cap"):
  // the retry cycle re-enters here, and instead of replaying the same
  // oversized single call, the span is summarized in bounded chunks with
  // reasoning off (compaction-chunked.ts), then handed to pi-core as an
  // extension compaction result. Requires the armed recovery flag AND an
  // active retry cycle — a stale flag never hijacks a user compaction.
  if (prep?.messagesToSummarize?.length) {
    try {
      const cmState = getCmState(ctx);
      const recovery = cmState.pendingSummaryCapRecovery;
      if (recovery && cmState.compactionRetryActive) {
        cmState.pendingSummaryCapRecovery = undefined;
        log.info(
          `[context-manager] Summary-cap recovery (attempt ${recovery.attempt}): ` +
            `summarizing the ${prep.messagesToSummarize.length}-message span in bounded chunks, reasoning off`,
        );
        const chunked = await summarizeSpanInChunks({
          ctx,
          span: prep.messagesToSummarize as unknown[],
          anchor: recovery.anchor,
          previousSummary: (prep as any).previousSummary,
          signal: (event as { signal?: AbortSignal }).signal,
          logPrefix: `Summary-cap recovery (attempt ${recovery.attempt})`,
        });
        if (!("error" in chunked)) {
          // The recovery inherits pi-core's prepared boundary, which can sit
          // behind the branch's most recent compaction after a failed cycle
          // - the same resurrecting write as a declared range that reaches
          // too far back.
          const recoveryBoundary = consumeBoundaryId(
            typeof ctx.sessionManager?.getBranch === "function"
              ? (ctx.sessionManager.getBranch() ?? [])
              : [],
            (prep as any).firstKeptEntryId,
            "Summary-cap recovery boundary",
          );
          return {
            compaction: {
              summary: withCarriedSummary(chunked.summary, recoveryBoundary.carriedSummary),
              firstKeptEntryId: recoveryBoundary.id ?? (prep as any).firstKeptEntryId,
              tokensBefore: typeof prep.tokensBefore === "number" ? prep.tokensBefore : 0,
              details: { readFiles: [], modifiedFiles: [] },
              ...(chunked.usage ? { usage: chunked.usage } : {}),
            },
          };
        }
        if (chunked.failureClass === "summary-cap") {
          log.error(
            `[context-manager] Summary-cap recovery chunked summary failed (${chunked.error}) — ` +
              `bounded failure, cancelling the cycle (no fall-through to pi-core's unbounded summarizer)`,
          );
          const cmState = getCmState(ctx);
          cmState.cancelSource = "summary-cap";
          cmState.summaryCapCancelError = chunked.error;
          // This cycle IS the retry (the recovery only runs on one), so the
          // ladder ends here: release the guard and take the deterministic
          // cut instead of cancelling into a session that cannot compact.
          cmState.compactionRetryActive = false;
          const cut = buildDeterministicCut(ctx, prep as { tokensBefore?: number });
          if (cut) {
            log.error(
              `[context-manager] Summary-cap recovery failed - persisting the deterministic ` +
                `cut (no LLM summarization)`,
            );
            return cut;
          }
          return { cancel: true };
        }
        log.error(
          `[context-manager] Summary-cap recovery chunked summary failed (${chunked.error}) — ` +
            `falling through to pi-core's default summarization`,
        );
        // Fall through to pi-core's own call — arm the thinking switch.
        armSummarizerThinkingOff(pi, ctx);
      }
    } catch (err) {
      log.error("[context-manager] summary-cap recovery error:", err);
    }
  }
  return undefined;
}

export function finalizeBeforeCompact(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  event: any,
  prep: any,
): void {
  // pi core passes these to the LLM summarization call. The LLM handles all
  // chunking - we just tell it WHAT to preserve.
  // NOTE (pi-core 0.84.2 dead-code gap): event.customInstructions is NOT read
  // back by pi-core (verified agent-session.js:1422/1665) — preparation
  // steering (messagesToSummarize, firstKeptEntryId, turnPrefixMessages,
  // isSplitTurn) is the only channel that takes effect. Kept for forward
  // compatibility with pi-core versions that do read it.
  const audit = analyzeSession(ctx);
  const instructions = buildCompactionInstructions(audit);
  if (instructions.length > 0) {
    event.customInstructions = instructions.join(" ");
  }

  try {
    eventBus.emit({
      type: "memory_evict",
      reason: "context compaction",
      count: prep?.messagesToSummarize?.length ?? 0,
    });
  } catch {
    log.warn("[context-manager] failed to emit memory_evict event");
  }

  // This cycle hands its span to pi-core's summarizer: keep reasoning out
  // of the summary budget (switch helper above).
  if (prep?.messagesToSummarize?.length) {
    armSummarizerThinkingOff(pi, ctx);
  }
}
