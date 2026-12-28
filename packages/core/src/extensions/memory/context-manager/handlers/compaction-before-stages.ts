// Early stages of session_before_compact: cycle preamble and dedup, the armed
// fail-safe cut, the unchanged-input fingerprint skip, the raw originals
// capture, and the operator slide resolution.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  log,
  getCmState,
  isCompactionActive,
  setCompactionActive,
  consumeCompactionFailsafeCut,
  clearCompactionFailsafe,
} from "./shared.js";
import { getSessionIdSafe, getLeafIdSafe } from "../../../../lib/state/extension-state.js";
import { armCompactionWatchdog } from "./compaction-watchdog.js";
import { markCompactProcessed } from "./compaction-state.js";
import { getInterceptState } from "./compaction-intercept.js";
import {
  buildDeterministicCut,
  captureDroppedSpanBefore,
  clampedBoundary,
  withCarriedSummary,
} from "./compaction-boundary.js";
import { snapBoundaryOutsideToolBatch } from "./tool-batch-boundary.js";
import { computeCompactionFingerprint } from "./compaction-span.js";
import { analyzeSession } from "../analysis.js";
import { collectCompactionFileDetails } from "./compaction-file-manifest.js";

export interface BeforeCompactPreamble {
  sessionId: string;
  leafId: string;
  prep: any;
  isOperatorSlide: boolean;
}

export function beginBeforeCompactCycle(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  event: any,
): BeforeCompactPreamble | undefined {
  const sessionId = getSessionIdSafe(ctx);
  const leafId = getLeafIdSafe(ctx);
  // Capture whether a compaction is ALREADY in-flight when this firing
  // begins (a same-cycle double-fire), BEFORE we mark this cycle active.
  const wasCompactionInFlight = isCompactionActive(ctx);
  // P2a: carry the in-flight capture to the outcome stage so an abort of
  // this cycle can be tagged with whether another compaction was
  // in-flight. Store before the dedup early-return so even a second
  // (deduped) firing leaves
  // the tag for the abort path.
  try {
    getCmState(ctx).inFlightBeforeCapture = wasCompactionInFlight;
  } catch {
    /* state unavailable - abort tagging degrades to untagged */
  }
  setCompactionActive(true, ctx);
  // Arm the stall watchdog: an in-flight cycle that never reaches an
  // outcome (a summarization stream stalled mid-flight) must not freeze
  // the agent. Re-firings of the same cycle just refresh the deadline.
  armCompactionWatchdog(pi, ctx, { reason: event.reason });
  // Cycle identity for post-hoc pairing: one monotonic counter per
  // session_before_compact firing, written into every trace as `cycleId`
  // so an outcome names the attempt it belongs to rather than being
  // reconstructable only by entry ordering. Mirrors the watchdog's
  // per-arm counter.
  try {
    const cmc = getCmState(ctx);
    cmc.compactionCycleId = (cmc.compactionCycleId ?? 0) + 1;
  } catch {
    /* state unavailable - cycle id degrades to absent in the trace */
  }
  if (!markCompactProcessed(sessionId, leafId, ctx, wasCompactionInFlight)) {
    log.info("[context-manager] session_before_compact duplicate - skipping");
    return undefined;
  }
  // Fresh cycle: the previous cycle's capture and manual-compaction hold
  // are spent. Clearing here keeps the capture keyed to THIS cycle (a stale
  // text would be pre-appended as a duplicate at this cycle's session_compact
  // and would arm the hold against the wrong message), and disarms a hold
  // that survived its flush window unspent (e.g. a queue replayed entirely
  // as commands/steers produced no input event). The new cycle re-arms at
  // session_compact if it parks a message. The stale cancel source is
  // cleared too: an unattributed abort of THIS cycle must not inherit the
  // previous cycle's attribution.
  try {
    const ist = getInterceptState(ctx);
    ist.queuedDuringCompaction = undefined;
    ist.holdQueuedPrompt = false;
    ist.heldQueuedText = undefined;
    // The replay suppression is cycle-scoped: a text parked by the cycle
    // that just closed must not suppress a seat for the same text typed
    // into a later cycle.
    ist.deliveredOwnerInputs = [];
  } catch {
    /* intercept state unavailable - fresh-cycle hygiene degrades to no-op */
  }
  try {
    getCmState(ctx).cancelSource = undefined;
    getCmState(ctx).summaryCapCancelError = undefined;
  } catch {
    /* state unavailable - abort attribution degrades to untagged */
  }
  // Reset the pre-compaction usage capture so a stale
  // value from a previous cycle can never trigger a false budget failure at
  // the outcome stage. A fresh value is stashed below wherever an existing
  // analyzeSession runs (fingerprint block + STEP 0.75 guard).
  try {
    getCmState(ctx).preCompactionUsagePercent = undefined;
  } catch {
    /* state unavailable - budget verify degrades to coherence-only */
  }
  const prep = event.preparation;
  // Read once, before any branch that may rewrite event.customInstructions:
  // the SLIDE_MODE marker decides whether this cycle is the operator's own
  // deterministic cut (below).
  const customInstructions: string | undefined = event.customInstructions;
  const isOperatorSlide =
    typeof customInstructions === "string" && customInstructions.includes("SLIDE_MODE");
  return { sessionId, leafId, prep, isOperatorSlide };
}

export function landArmedFailsafeCut(
  ctx: ExtensionContext,
  prep: any,
  isOperatorSlide: boolean,
): any {
  // Fail-safe rung: the previous cycles each ended with no landed entry
  // while this session sat above the critical usage band, and the failure
  // routing armed a deterministic cut rather than trying the summarizer
  // again. Land it here, BEFORE the blocks below can cancel or hand a span
  // to a summarizer: pi-core consumes an extension compaction result
  // verbatim and skips its own call, so this cycle compacts with no LLM
  // request at all. An operator's own slide keeps precedence and leaves the
  // cut armed for the next cycle.
  if (prep && !isOperatorSlide) {
    const armed = consumeCompactionFailsafeCut(ctx);
    if (armed) {
      const cut = buildDeterministicCut(ctx, prep as { tokensBefore?: number }, {
        reason: armed.reason,
        detail: "(no summarizer call was attempted for this cut)",
      });
      if (cut) {
        log.error(
          `[context-manager] Fail-safe cut landing: ${armed.reason} - persisting the ` +
            `deterministic cut (no LLM summarization)`,
        );
        return cut;
      }
      // No cut point resolves (branch too short to drop anything). Reset the
      // ladder instead of re-dispatching per failure, so the next arm needs
      // a fresh sequence of no-progress cycles.
      log.error(
        `[context-manager] Fail-safe cut armed but no cut point resolves ` +
          `(branch has nothing to drop) - continuing with the normal path`,
      );
      clearCompactionFailsafe(ctx);
    }
  }
  return undefined;
}

export function skipUnchangedCompactionInput(
  ctx: ExtensionContext,
  event: any,
  prep: any,
  sessionId: string,
  leafId: string,
): any {
  // If the compaction INPUT is identical to the last SUCCESSFUL compaction
  // on this leaf, re-summarizing it is pure waste ("silent re-prime
  // starvation"): the agent keeps receiving the same summary and the
  // redundant steering (pre-filter, semantic compression, summarization)
  // burns tokens for zero new value.
  //
  // pi-core 0.83.0 (installed) cancel contract — verified:
  //   runner.js:570/586-588 — a session-before handler returning an object
  //     with a truthy `.cancel` short-circuits the event emit.
  //   agent-session.js:1396/1400-1402 (manual compact()) — event.reason ===
  //     "manual"; result?.cancel throws "Compaction cancelled".
  //   agent-session.js:1615-1629 (_runAutoCompaction) — event.reason is the
  //     auto reason ("threshold"|"overflow"); extensionResult?.cancel emits
  //     the internal compaction_end(aborted) plus the extension-visible
  //     session_compact_failed, and returns false (clean no-op, no branch
  //     mutation). So auto vs manual IS distinguishable and the cancel path
  //     is safe for auto.
  //
  // Decision rule: cancel ONLY the auto path (reason !== "manual"), and
  // ONLY when usage < 85 — critical pressure must still compact to avoid
  // overflow, and manual/agent-initiated compaction is explicit intent that
  // is never skipped.
  if (prep?.messagesToSummarize?.length) {
    const cmState = getCmState(ctx);
    const leafKey = `${sessionId}::${leafId}`;
    const branch =
      typeof ctx.sessionManager?.getBranch === "function"
        ? (ctx.sessionManager.getBranch() ?? [])
        : [];
    const currentFp = computeCompactionFingerprint(
      branch,
      prep.messagesToSummarize,
      (prep as any).firstKeptEntryId,
    );
    if (cmState.lastCompactionFingerprints?.[leafKey] === currentFp) {
      let usagePercent = 0;
      try {
        usagePercent = analyzeSession(ctx).usage.percent;
        // Capture pre-compaction usage for the
        // outcome-stage budget verify — reuses this analyzeSession (
        // code path). The STEP 0.75 guard below re-stashes the same value
        // for the standard path.
        cmState.preCompactionUsagePercent = usagePercent;
      } catch {
        /* non-fatal - analysis unavailable */
      }
      const isManual = event.reason === "manual";
      if (!isManual && usagePercent < 85) {
        log.info(
          `[context-manager] Input unchanged since last compaction — skipping ` +
            `(leaf ${leafKey}, usage ${usagePercent.toFixed(1)}%)`,
        );
        // Cancel the auto-compaction: pi-core emits the internal
        // compaction_end(aborted) plus the extension-visible
        // session_compact_failed, and returns false — a clean no-op that
        // leaves the branch untouched. Attribute the cancel so the failed
        // handler records a deliberate skip, not an unexplained abort.
        try {
          getCmState(ctx).cancelSource = "extension";
        } catch {
          /* state unavailable - cancel attribution degrades to untagged */
        }
        return { cancel: true, reason: "input unchanged since last compaction" };
      }
      log.info(
        `[context-manager] Input unchanged since last compaction but NOT skipping: ` +
          `${isManual ? "manual intent" : `critical usage ${usagePercent.toFixed(1)}%`}`,
      );
    }
    // Stash the current input fingerprint so session_compact can record it
    // on success — the branch is mutated by then, so it can't be recomputed.
    cmState.pendingCompactionFingerprint = currentFp;
  }
  return undefined;
}

export function captureCompactionOriginals(ctx: ExtensionContext, prep: any): void {
  // Capture the RAW originals for the recovery
  // archive. Placed AFTER the fingerprint block (which may cancel) and
  // BEFORE the semantic-compression block (STEP 1.5 replaces
  // prep.messagesToSummarize in place — capture must see the RAW originals,
  // byte-exact, independent of later in-place mutation). Serialized to JSON
  // so the snapshot is immutable; serialization failure degrades the
  // archive to off and never breaks the compaction path.
  if (prep?.messagesToSummarize?.length) {
    try {
      getCmState(ctx).pendingCompactionOriginals = JSON.stringify(prep.messagesToSummarize);
    } catch {
      log.warn("[context-manager] Failed to capture compaction originals for recovery archive");
    }
  }
}

export function resolveOperatorSlide(
  ctx: ExtensionContext,
  prep: any,
  isOperatorSlide: boolean,
): any {
  // Slide mode arrives via customInstructions, set by context_compress action="slide".
  // When slide mode is active, respond with pi-core's extension-compaction
  // result: compact() skips the default LLM summarization entirely and
  // appends this result verbatim (fromExtension=true). Steering
  // prep.messagesToSummarize=[] alone would still route the stale summary
  // through the UPDATE prompt — an LLM call re-rendering old content from
  // an empty conversation, costing output tokens and minutes for zero new
  // value.
  if (isOperatorSlide && prep) {
    const cmState = getCmState(ctx);
    const slide = cmState.slideMode;
    if (slide?.active && slide.cutEntryId) {
      // The stored cut is a supplied boundary: re-snap it against the
      // branch as it stands at consumption (the armer may have read the
      // branch before the batch's later results landed). HTTP 400: a kept
      // slice that opens with a tool result has no preceding tool_calls.
      const slideBranch =
        typeof ctx.sessionManager?.getBranch === "function"
          ? (ctx.sessionManager.getBranch() ?? [])
          : [];
      // Two invariants on the consumed cut: out of any tool batch (HTTP
      // 400: a kept slice that opens with a tool result has no preceding
      // tool_calls), and in front of the branch's most recent compaction.
      const storedIndex = slideBranch.findIndex(
        (entry) => (entry as { id?: string })?.id === slide.cutEntryId,
      );
      const cut =
        storedIndex >= 0
          ? clampedBoundary(
              slideBranch,
              snapBoundaryOutsideToolBatch(slideBranch, storedIndex),
              "Slide boundary",
            )
          : undefined;
      const cutIndex = cut ? cut.index : -1;
      const cutEntryId =
        cutIndex >= 0
          ? ((slideBranch[cutIndex] as { id?: string })?.id ?? slide.cutEntryId)
          : slide.cutEntryId;
      const droppedCount = cutIndex >= 0 ? cutIndex : slide.droppedCount;
      const keptCount = cutIndex >= 0 ? slideBranch.length - cutIndex : slide.keepCount;
      log.info(
        `[context-manager] Slide mode: keeping last ${keptCount} entries, ` +
          `dropping ${droppedCount}`,
      );

      // Telemetry honesty: the originals capture above snapshotted
      // pi-core's DEFAULT token-cut summarize set, not the deterministic
      // span this cycle actually drops. Replace it with the dropped span
      // so the compacted/kept counters and the originals archive describe
      // THIS cut, not the token-budget cut pi-core would have made.
      captureDroppedSpanBefore(ctx, cutEntryId);

      // One-shot consumption so a later normal compaction is unaffected.
      cmState.slideMode = null;

      return {
        compaction: {
          summary: withCarriedSummary(
            `Sliding window compaction: dropped the ${droppedCount} entries before the ` +
              `cut; the last ${keptCount} entries remain live. Deterministic entry cut — ` +
              `dropped content is preserved in the append-only session file and the originals archive.`,
            cut?.carriedSummary,
          ),
          firstKeptEntryId: cutEntryId,
          tokensBefore: typeof prep.tokensBefore === "number" ? prep.tokensBefore : 0,
          details: collectCompactionFileDetails(
            slideBranch,
            cutIndex >= 0
              ? slideBranch
                  .slice(0, cutIndex)
                  .map((entry) => (entry as { message?: unknown })?.message ?? entry)
              : [],
            { fileOps: prep?.fileOps, extraMessages: prep?.turnPrefixMessages },
          ),
        },
      };
    } else {
      log.warn("[context-manager] SLIDE_MODE marker found but slide state is missing or inactive");
    }
  }
  return undefined;
}
