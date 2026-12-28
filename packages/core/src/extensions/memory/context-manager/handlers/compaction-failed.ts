// session_compact_failed handling: failure/abort cleanup, durable trace,
// fail-safe accounting, and the failure routing into the retry machinery.
// Also owns the session shutdown cleanup for the compaction registry.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { onEvent } from "../../../../lib/events/event-types.js";
import { SESSION_COMPACT_FAILED, SESSION_SHUTDOWN } from "../../../../lib/core/event-names.js";
import { recordAdvice } from "../../../../lib/reasoning/advice-tracker.js";
import { getSessionIdSafe, getLeafIdSafe } from "../../../../lib/state/extension-state.js";
import { USAGE_WHISPER_CRITICAL } from "../../../../lib/detection/context-thresholds.js";
import {
  log,
  getCmState,
  setCompactionActive,
  isTransientCompactionError,
  isContextWindowError,
  recordCompactionOutcome,
  compactionRetryState,
  overflowRetryState,
  noteCompactionNoProgress,
  clearCompactionFailsafe,
  armCompactionFailsafeCut,
  settleCompactionRetry,
  settleOverflowRetry,
  resetCompactionRetry,
  resetOverflowRetry,
  COMPACTION_NO_PROGRESS_LIMIT,
} from "./shared.js";
import {
  restoreSummarizerThinkingLevel,
  clearProcessedCompacts,
  clearAllProcessedCompacts,
} from "./compaction-state.js";
import { tryRestoreAppendMessage, clearInterceptState } from "./compaction-intercept.js";
import { flushPendingOwnerInputs } from "./compaction-owner-input.js";
import {
  classifyCompactionFailure,
  countSpanMessages,
  writeCompactionTrace,
} from "./compaction-trace.js";
import {
  handleOverflowFailure,
  handleTransientError,
  handleContextWindowError,
  handleThresholdFailure,
  handleSummaryCapFailure,
  triggerFailsafeCompaction,
} from "./compaction-retry.js";
import {
  COMPACTION_STALL_THRESHOLD_MS,
  clearCompactionWatchdog,
  getCompactionWatchdogArmedAt,
  handleSummaryCapAbort,
} from "./compaction-watchdog.js";

// Session Compact Failed (failure + abort)
// session_compact_failed fires when a compaction cycle does not land an entry:
// the model call failed, the fingerprint skip cancelled the cycle, or the user
// aborted. Owns the failure/abort cleanup the previous (never-fired)
// compaction_end registration carried: dedup guard reset, stale capture clear,
// intercept restore, and the failure routing into the retry machinery
// (compaction-retry.ts) that schedules ctx.compact() retries.

interface SessionCompactFailedShape {
  reason?: string;
  errorMessage?: string;
  aborted?: boolean;
  /**
   * pi's retry flag. On 1.0.1 it is ALWAYS false on session_compact_failed:
   * all three emit sites pass it literally (a returned compaction snapshot is
   * the only setter, and a returned compaction never fails). Kept in the shape
   * and the trace because it is pi's contract and may return.
   */
  willRetry?: boolean;
  /**
   * Whether the failed content came from this extension's own
   * session_before_compact result (pi-core's fromExtension flag).
   */
  fromExtension?: boolean;
}

export function registerSessionCompactFailedHandler(pi: ExtensionAPI): void {
  onEvent(
    pi,
    SESSION_COMPACT_FAILED,
    async (event: SessionCompactFailedShape, _ctx: ExtensionContext) => {
      try {
        setCompactionActive(false, _ctx);
        // Cycle outcome arrived: restore the summarizer thinking switch this
        // cycle may have armed, and disarm the stall watchdog. Read the armed
        // timestamp and the cycle id BEFORE clearing the watchdog: the failure
        // trace below carries both (only the watchdog stall path
        // populates durationMs).
        restoreSummarizerThinkingLevel(pi, _ctx);
        let cycleId: number | undefined;
        try {
          cycleId = getCmState(_ctx).compactionCycleId;
        } catch {
          /* state unavailable - cycle id degrades to absent */
        }
        let durationMs: number | undefined;
        try {
          const armedAt = getCompactionWatchdogArmedAt(_ctx);
          if (typeof armedAt === "number") durationMs = Date.now() - armedAt;
        } catch {
          /* state unavailable - duration degrades to absent */
        }
        clearCompactionWatchdog(_ctx);
        // The cycle never landed an entry: clear the dedup guard so the next
        // compaction can run, and drop the pending fingerprint (the input was
        // never compacted, so it must not be recorded as processed).
        clearProcessedCompacts(getSessionIdSafe(_ctx), getLeafIdSafe(_ctx));
        try {
          getCmState(_ctx).pendingCompactionFingerprint = undefined;
        } catch {
          /* state unavailable */
        }
        // Span size for the trace: read the pending originals capture BEFORE
        // the clear below consumes it. Degrades to absent, never wrong.
        let spanMessages: number | undefined;
        try {
          spanMessages = countSpanMessages(getCmState(_ctx).pendingCompactionOriginals);
        } catch {
          /* state unavailable - span degrades to absent */
        }
        // Resolve who cancelled the cycle (extension skip vs watchdog vs
        // external), then consume the marker so it never leaks into a later
        // cycle's abort attribution.
        let cancelSource: string | undefined;
        let cancelSummaryCapError: string | undefined;
        try {
          cancelSource = getCmState(_ctx).cancelSource;
          getCmState(_ctx).cancelSource = undefined;
          // Carried with the "summary-cap" cancel: the bounded path's real
          // error text (names the capped chunk). Consumed with the source so
          // it never outlives the cycle.
          cancelSummaryCapError = getCmState(_ctx).summaryCapCancelError;
          getCmState(_ctx).summaryCapCancelError = undefined;
        } catch {
          /* state unavailable - untagged */
        }
        // Non-destructive failure: a cycle that landed no entry must not
        // consume parked owner text. It is delivered now when the session is
        // idle (re-queued through the same session write the success path
        // uses) or kept pending for the settle boundary; the durable seat
        // already holds it either way. clearInterceptState drops only the
        // intercept window - the seat list survives it.
        flushPendingOwnerInputs(_ctx, "failure");
        // Restore intercept state: flushCompactionQueue won't fire on failure,
        // so message_end won't trigger the normal restoration path. If we
        // don't clean up here, the wrapper stays in place and a future message
        // with matching text would be incorrectly skipped.
        tryRestoreAppendMessage(_ctx);
        clearInterceptState(_ctx);
        // A stale originals capture must never leak into a later cycle. The
        // compaction failed, so the branch still carries the originals -
        // there is nothing to archive, just clear the capture.
        try {
          getCmState(_ctx).pendingCompactionOriginals = undefined;
        } catch {
          /* state unavailable */
        }

        // Durable trace on EVERY failed/aborted/cancelled firing. On 1.0.1
        // pi sends willRetry:false on all three emit sites, so this is the
        // final outcome of a cycle, never an intermediate retry; the field
        // stays recorded because it is pi's contract. The post-mortem triad
        // (failure class, span size, retry count) plus fromExtension and the
        // cycle id are only reconstructable from the entry sequence. The entry
        // is a plain custom entry: it lands in the session file and never
        // participates in the LLM context.
        // A "summary-cap" cancelSource is an extension cancel (no
        // errorMessage, aborted=true by pi-core's shape), which classifies as
        // "aborted"; the honest class is the one that caused the cancel.
        let failureClass = classifyCompactionFailure(event);
        if (failureClass === "aborted" && cancelSource === "summary-cap") {
          failureClass = "summary-cap";
        }
        writeCompactionTrace(pi, _ctx, {
          event: event.aborted ? "aborted" : "failure",
          reason: event.reason,
          failureClass,
          errorMessage:
            event.errorMessage ??
            (failureClass === "summary-cap" ? cancelSummaryCapError : undefined),
          spanMessages,
          retryAttempt:
            event.reason === "overflow" ? overflowRetryState.attempt : compactionRetryState.attempt,
          willRetry: event.willRetry,
          fromExtension: event.fromExtension,
          cycleId,
          cancelSource,
          durationMs,
        });

        // pi core is retrying - nothing to do, let pi handle it. On 1.0.1
        // willRetry is always false here (a returned compaction snapshot is
        // the only setter, and a returned compaction does not fail), so this
        // branch is unreachable today; it stays because it is pi's contract.
        if (event.willRetry) return;

        // This cycle is over and it landed no entry. Release the dispatch
        // guards the cycle held: they exist to stop a second compaction being
        // dispatched INTO a live cycle; releasing them only on success leaves
        // the first failed retry guarding the session for good - every later
        // dispatch then logs "already active"
        // and reset the ladder, so the exhausted rungs were unreachable.
        settleCompactionRetry();
        settleOverflowRetry();
        try {
          const cmState = getCmState(_ctx);
          cmState.compactionRetryActive = false;
          cmState.overflowRetryActive = false;
        } catch {
          /* state unavailable - the next dispatch's own guard check decides */
        }

        // Fail-safe accounting: a cycle that lands no entry while the session
        // sits above the critical band is one turn of a loop, not an incident.
        // Count it and, once the loop is established, arm the deterministic cut
        // for the next cycle - the per-cycle routing below has no view of the
        // repetition, and at this usage every rung it can reach either asks the
        // operator to act (emergency rotation) or tries a summarizer that has
        // just failed. An extension cancel is the operator's own decision to
        // skip (unchanged input), so it is not counted as no progress.
        if (cancelSource !== "extension") {
          try {
            const noProgress = noteCompactionNoProgress(_ctx);
            if (noProgress >= COMPACTION_NO_PROGRESS_LIMIT) {
              const usagePercent = getCmState(_ctx).preCompactionUsagePercent;
              if (typeof usagePercent === "number" && usagePercent >= USAGE_WHISPER_CRITICAL) {
                const failSafeReason =
                  `fail-safe after ${noProgress} consecutive compaction cycles landed no entry ` +
                  `at ${usagePercent.toFixed(0)}% context`;
                if (armCompactionFailsafeCut(_ctx, failSafeReason)) {
                  log.error(
                    `[context-manager] Compaction fail-safe armed: ${failSafeReason} - the next cycle ` +
                      `compacts deterministically (no LLM summarization)`,
                  );
                  triggerFailsafeCompaction(_ctx);
                }
              }
            }
          } catch {
            /* state unavailable - a session without fail-safe bookkeeping keeps
               the pre-existing per-cycle routing */
          }
        }

        const { reason, aborted, errorMessage } = event;

        // Aborted - user cancelled. Record the abort in loss telemetry, tagged
        // with whether a compaction was in-flight when the aborted cycle began
        // (the inFlightBefore capture from session_before_compact). Aborts are
        // counted distinctly from failures and successes.
        if (aborted) {
          // A watchdog cancel is a stall, not an operator abort: the cycle
          // died on a hung summarization stream and was killed by the stall
          // watchdog's ctx.abort(). Record it as a failure and re-issue a
          // bounded retry through the existing machinery, so a recoverable
          // stream cut does not leave the context uncompacted and the turn
          // stuck above its threshold.
          if (cancelSource === "watchdog") {
            const watchdogMessage =
              errorMessage ??
              `watchdog: compaction stalled >${Math.round(COMPACTION_STALL_THRESHOLD_MS / 1000)}s`;
            recordCompactionOutcome("failure", { errorMessage: watchdogMessage });
            recordAdvice("compaction", "failure", 0);
            if (reason === "overflow") {
              handleOverflowFailure(pi, event, _ctx, watchdogMessage);
            } else {
              handleThresholdFailure(pi, event, _ctx, watchdogMessage);
            }
            return;
          }
          // A summary-cap cancel came from this extension's bounded path
          // (chunked split failed with the summary-cap class and the cycle was
          // cancelled instead of falling through to pi-core's unbounded
          // summarizer). Route it exactly like a pi-core summary-cap failure:
          // the bounded recovery re-arms (with the range stash folded in) and
          // the retry ladder advances. A cancel is not a user abort — the
          // agent never pressed ESC here.
          if (cancelSource === "summary-cap") {
            recordCompactionOutcome("failure", { errorMessage: cancelSummaryCapError });
            recordAdvice("compaction", "failure", 0);
            // Watchdog rule: a summary-cap abort at the critical band lands one
            // deterministic slide, so the class can never be terminal (the
            // bounded retry can wedge on "already active"). Runs before the
            // retry arms, so the armed cut is visible to that retry cycle.
            handleSummaryCapAbort(pi, _ctx, {
              errorMessage: cancelSummaryCapError,
              spanMessages,
            });
            handleSummaryCapFailure(pi, event, _ctx, cancelSummaryCapError);
            return;
          }
          let inFlightBeforeAbort = false;
          try {
            inFlightBeforeAbort = getCmState(_ctx).inFlightBeforeCapture ?? false;
          } catch {
            /* state unavailable - untagged abort */
          }
          recordCompactionOutcome("aborted", { inFlight: inFlightBeforeAbort });
          return;
        }

        // Summary token-cap failure: the generation hit its output budget
        // before the summary completed (class "summary-cap"). Not a context
        // emergency — recover with a
        // bounded chunked summary on the retry cycle. Checked before the
        // context-window branch: a cap failure is about the OUTPUT budget,
        // not the input fit, and must not be routed into window-error advice.
        if (classifyCompactionFailure(event) === "summary-cap") {
          recordCompactionOutcome("failure", { errorMessage });
          recordAdvice("compaction", "failure", 0);
          // Native threshold/overflow summary failure: ONE recovery actor
          // (bounded chunked retry on the safe idle dispatcher). Do not also
          // arm the watchdog's deterministic slide beside it. Manual retries
          // keep the watchdog backstop (it stands down to an armed retry).
          if (event.reason !== "threshold" && event.reason !== "overflow") {
            handleSummaryCapAbort(pi, _ctx, { errorMessage, spanMessages });
          }
          handleSummaryCapFailure(pi, event, _ctx, errorMessage);
          return;
        }

        // Context window error - context too large even for LLM summarization
        if (isContextWindowError(errorMessage)) {
          recordCompactionOutcome("failure", { errorMessage });
          // Feed outcome into advice-tracker for retry strategy adjustment
          recordAdvice("compaction", "failure", 0);
          handleContextWindowError(pi, event, _ctx, errorMessage);
          return;
        }

        // Threshold/manual compaction failure
        if (reason === "threshold" || reason === "manual") {
          handleThresholdFailure(pi, event, _ctx, errorMessage);
          return;
        }

        // Overflow recovery failure
        if (reason === "overflow") {
          handleOverflowFailure(pi, event, _ctx, errorMessage);
          return;
        }

        // Transient server error (529, 500, network)
        if (isTransientCompactionError(errorMessage)) {
          handleTransientError(pi, event, _ctx, errorMessage);
          return;
        }

        // The failed cycle's range stash was consumed by the summary-cap
        // routing (re-armed as range mode) or is stale — never outlive the
        // cycle.
        try {
          getCmState(_ctx).pendingRangeArchive = undefined;
        } catch {
          /* state unavailable */
        }
      } catch (err) {
        log.error("session_compact_failed error:", err);
      }
    },
  );

  // Session lifecycle cleanup
  // Prevents _processedCompacts memory leak across sessions. Module-level state
  // must be explicitly cleared; LRU eviction alone is insufficient for
  // long-running agent processes with many session rotations.
  onEvent(pi, SESSION_SHUTDOWN, (_event, ctx) => {
    clearAllProcessedCompacts();
    // The retry ladders and the fail-safe are module-level and session-scoped
    // respectively: neither may outlive the session that armed it. A stale
    // in-flight marker would block the next session's turn-end resets, and an
    // armed cut belongs to the session that earned it.
    resetCompactionRetry();
    resetOverflowRetry();
    // A shutdown must not leave a stall timer holding a dying session's ctx,
    // nor a switched summarizer thinking level armed across the crash.
    try {
      clearCompactionWatchdog(ctx);
      clearCompactionFailsafe(ctx);
      restoreSummarizerThinkingLevel(pi, ctx);
    } catch {
      /* state unavailable */
    }
  });
}
