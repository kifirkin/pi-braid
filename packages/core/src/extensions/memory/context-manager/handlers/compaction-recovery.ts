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
import {
  buildChunkedCompactionResult,
  isNativeAutoCompactionReason,
} from "./compaction-partial.js";
import { armSummarizerThinkingOff } from "./compaction-state.js";
import { collectCompactionFileDetails } from "./compaction-file-manifest.js";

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
    "After compaction: keep session-local state in scratchpad (goal, plan, notes); " +
      "store in memory only reusable cross-session facts and patterns, and pass " +
      "supersedes when replacing an existing memory.",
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
        const branch =
          typeof ctx.sessionManager?.getBranch === "function"
            ? (ctx.sessionManager.getBranch() ?? [])
            : [];
        if (!("error" in chunked)) {
          // Honor pi-core's prepared boundary clamped to the monotonic floor;
          // when partial, move boundary to the first unsummarized entry instead.
          let fallbackFirstKeptId: string | undefined;
          let carriedSummary: string | undefined;
          if (!chunked.partial) {
            const recoveryBoundary = consumeBoundaryId(
              branch,
              (prep as any).firstKeptEntryId,
              "Summary-cap recovery boundary",
            );
            fallbackFirstKeptId = recoveryBoundary.id;
            carriedSummary = recoveryBoundary.carriedSummary;
          }
          if (!chunked.partial) {
            // Keep exact non-partial boundary path (monotonic clamp + one carry).
            return {
              compaction: {
                summary: withCarriedSummary(chunked.summary, carriedSummary),
                firstKeptEntryId: fallbackFirstKeptId ?? (prep as any).firstKeptEntryId,
                tokensBefore: typeof prep.tokensBefore === "number" ? prep.tokensBefore : 0,
                details: collectCompactionFileDetails(
                  branch,
                  prep.messagesToSummarize as unknown[],
                  { fileOps: prep.fileOps, extraMessages: prep.turnPrefixMessages },
                ),
                ...(chunked.usage ? { usage: chunked.usage } : {}),
              },
            };
          }
          return buildChunkedCompactionResult({
            ctx,
            branch,
            prep,
            chunked,
            summarizedSpan: prep.messagesToSummarize as unknown[],
            fallbackFirstKeptId,
            explicitCarriedSummary: carriedSummary,
            logPrefix: "Summary-cap recovery",
          });
        }
        if ((event as { signal?: AbortSignal }).signal?.aborted) {
          // Operator Esc / abort during compaction: respect it cleanly.
          return { cancel: true };
        }
        log.error(
          `[context-manager] Summary-cap recovery chunked summary failed (${chunked.error}) — ` +
            `landing non-lossy deterministic cut instead of another cancel/retry`,
        );
        const failCmState = getCmState(ctx);
        failCmState.compactionRetryActive = false;
        failCmState.cancelSource = undefined;
        const cut = buildDeterministicCut(ctx, prep as { tokensBefore?: number }, {
          reason: chunked.failureClass ?? "summary unavailable",
          detail: chunked.error,
        });
        if (cut) return cut;
        if (isNativeAutoCompactionReason(event.reason)) {
          // Non-looping skip once when boundary cannot move forward.
          failCmState.cancelSource = "extension";
          return { cancel: true, reason: "nothing new to compact past prior boundary" };
        }
        return { cancel: true };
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
