// Compaction entry: the user-input hook (owner-input capture and manual-
// compaction hold) and the session_before_compact stage dispatcher. The stage
// bodies live in the sibling compaction-* modules; this file keeps the event
// wiring and ordering.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { log, isCompactionActive } from "./shared.js";
import { INPUT, SESSION_BEFORE_COMPACT } from "../../../../lib/core/event-names.js";
import { getInterceptState, tryRestoreAppendMessage } from "./compaction-intercept.js";
import { seatOwnerInput } from "./compaction-owner-input.js";
import {
  beginBeforeCompactCycle,
  landArmedFailsafeCut,
  skipUnchangedCompactionInput,
  skipThresholdCompactionInCooldown,
  captureCompactionOriginals,
  resolveOperatorSlide,
} from "./compaction-before-stages.js";
import { resolveRangeArchiveCompaction, RANGE_HANDLED } from "./compaction-range.js";
import { tryOversizedSpanChunkedCompaction } from "./compaction-partial.js";
import {
  applyHighContextGuard,
  prefilterSummarizationSpan,
  compressSummarizationSpan,
} from "./compaction-guards.js";
import { trySummaryCapRecovery, finalizeBeforeCompact } from "./compaction-recovery.js";

// Session before compact: custom instructions before compaction for
// smarter LLM summarization.
//
// The path always uses LLM summarization - it's fast (a few seconds) and
// produces better summaries than hard truncation; pi-core handles its own
// last-resort safety net.
//
// Flow:
//  1. Deduplicate - prevent two compaction entries from manual+auto call sites
//  2. Pre-filter - remove 100%-safe-to-remove items (STEP 1)
//  3. Instruct - inject smart summarization instructions (STEP 2)
//     pi core then calls LLM summarization with our instructions
export function registerBeforeCompactHandler(pi: ExtensionAPI): void {
  // Input hook: capture user's queued message during compaction
  // When the user sends a message while compaction is running, it is queued in
  // TUI's compactionQueuedMessages (not persisted to sessionManager yet).
  // We capture the text here so we can pre-append it to sessionManager in
  // session_compact (before TUI's rebuildChatFromMessages runs).
  pi.on(INPUT, (event: any, ctx: ExtensionContext) => {
    if (!event?.text) return;
    // Durable seat at receipt: text entering a queue this extension cannot
    // verify drains (the compaction capture window, or a steer/follow-up into
    // a run) gets its durable copy before any cycle can consume the capture.
    // An idle prompt is delivered by definition and is not seated.
    // Per-session active read: the ctx-less fallback is a single-session
    // shortcut, and this hook's ctx is the session the text belongs to.
    const compactionActive = isCompactionActive(ctx);
    if (compactionActive || event.streamingBehavior !== undefined) {
      seatOwnerInput(ctx, event.text, compactionActive ? "compaction" : "steer");
    }
    // Guard: only capture messages typed DURING active compaction.
    // Messages typed before compaction starts are already in sessionManager
    // and should NOT be pre-appended (would create a duplicate).
    if (compactionActive) {
      const st = getInterceptState(ctx);
      if (st.queuedDuringCompaction === undefined) {
        st.queuedDuringCompaction = event.text;
      }
    }
    // Manual-compaction hold (armed in session_compact): a manual compaction is
    // a full stop: the TUI's post-compaction flush replays the parked message
    // via session.prompt(text, {streamingBehavior}), which would start a fresh
    // assistant turn from pre-compaction input. The hold is one-shot: the first
    // post-compaction input event spends it. Swallow only the exact replay:
    // held text arriving as a queued prompt (streamingBehavior set, the flush's
    // call shape; a genuinely new idle submit carries no streamingBehavior).
    // Any other input disarms without swallowing. Either way the parked text
    // stays in the session (pre-appended at session_compact) and the intercept
    // wrapper is restored, since the flush it guarded can no longer duplicate.
    const st = getInterceptState(ctx);
    if (st.holdQueuedPrompt) {
      const isFlushReplay =
        event.text === st.heldQueuedText && event.streamingBehavior !== undefined;
      st.holdQueuedPrompt = false;
      st.heldQueuedText = undefined;
      st.queuedDuringCompaction = undefined;
      tryRestoreAppendMessage(ctx);
      if (isFlushReplay) {
        log.info(
          "[context-manager] Manual compaction: flush replay of parked message swallowed - no turn from pre-compaction input",
        );
        return { action: "handled" };
      }
    }
  });

  pi.on(SESSION_BEFORE_COMPACT, async (event: any, ctx: ExtensionContext) => {
    try {
      // Operator Esc/abort before or during compaction: pi-core checks signal
      // again right after this hook, and we never force a cut against it.
      if ((event as { signal?: AbortSignal }).signal?.aborted) {
        return { cancel: true };
      }
      const cycle = beginBeforeCompactCycle(pi, ctx, event);
      if (!cycle) return;
      const { sessionId, leafId, prep, isOperatorSlide } = cycle;

      const failsafeCut = landArmedFailsafeCut(ctx, prep, isOperatorSlide);
      if (failsafeCut) return failsafeCut;

      const unchanged = skipUnchangedCompactionInput(ctx, event, prep, sessionId, leafId);
      if (unchanged) return unchanged;

      const cooldownSkip = skipThresholdCompactionInCooldown(ctx, event, prep);
      if (cooldownSkip) return cooldownSkip;

      captureCompactionOriginals(ctx, prep);

      const slideResult = resolveOperatorSlide(ctx, prep, isOperatorSlide);
      if (slideResult) return slideResult;

      const rangeOutcome = await resolveRangeArchiveCompaction(pi, ctx, event, prep);
      if (rangeOutcome === RANGE_HANDLED) return;
      if (rangeOutcome) return rangeOutcome;

      // Bounded chunked summarization paths run on the RAW prepared span
      // before prefilter/semantic-compress replace message references.
      const recoveryOutcome = await trySummaryCapRecovery(pi, ctx, event, prep);
      if (recoveryOutcome) return recoveryOutcome;

      // Spans exceeding the chunk ceiling summarize a bounded prefix (<=16
      // chunks) and keep the unsummarized remainder verbatim from the new
      // firstKeptEntryId — never failing a cycle on >16 chunks.
      const oversizedOutcome = await tryOversizedSpanChunkedCompaction(pi, ctx, event, prep);
      if (oversizedOutcome) return oversizedOutcome;

      const guardResult = applyHighContextGuard(ctx, prep, event);
      if (guardResult) return guardResult;

      prefilterSummarizationSpan(prep);

      await compressSummarizationSpan(ctx, prep);

      finalizeBeforeCompact(pi, ctx, event, prep);
    } catch (err) {
      log.error("session_before_compact error:", err);
    }
  });
}
