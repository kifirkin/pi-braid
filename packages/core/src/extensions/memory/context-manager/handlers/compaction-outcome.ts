// The outcome stage of session_compact, plus the message_end delivery
// confirmation and the agent_settled flush for the owner-input seat and the
// compaction outcome (verify, telemetry, originals archive).

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { onEvent } from "../../../../lib/events/event-types.js";
import { SESSION_COMPACT, MESSAGE_END, AGENT_SETTLED } from "../../../../lib/core/event-names.js";
import { recordAdvice } from "../../../../lib/reasoning/advice-tracker.js";
import { log, getCmState, recordCompactionOutcome, recordCompactionHealth } from "./shared.js";
import { restoreSummarizerThinkingLevel } from "./compaction-state.js";
import { writeCompactionTrace } from "./compaction-trace.js";
import {
  countSummarizedMessages,
  countKeptMessages,
  verifyCompactionResult,
} from "./compaction-span.js";
import { writeOriginalsArchive } from "./compaction-archive.js";
import { getInterceptState, tryRestoreAppendMessage } from "./compaction-intercept.js";
import {
  markOwnerInputDelivered,
  supersedeNearOwnerInputs,
  flushPendingOwnerInputs,
} from "./compaction-owner-input.js";

/**
 * Concatenated text of a user message's content parts ("" when none). Used as
 * the delivery proof for a seated owner input, so the comparison is exact.
 */
function userMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part): part is { type?: string; text?: string } => typeof part === "object" && part !== null,
    )
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("");
}

// Session Compact Outcome (success shape on session_compact)
// pi-core 1.0.1 has no `compaction_end` extension event. The post-compaction
// outcome (verify + telemetry + the always-on originals archive) rides
// session_compact, fired ONCE per landed compaction entry, after
// registerSessionCompactHandler's parking stage above. The event still carries
// willRetry, but on 1.0.1 it means "pi will retry the aborted turn after this
// compaction" (overflow recovery) - not "this is an intermediate firing". The
// overflow-recovery compaction IS the one that rescued the session, so its
// outcome must be verified and archived exactly like any other; skipping it
// silently lost both the verify stage and the originals archive for that path.
// session_compact_failed is the only failure signal (see the handler below).

interface SessionCompactOutcomeEvent {
  compactionEntry?: {
    id?: string;
    summary?: string;
    firstKeptEntryId?: string;
    tokensBefore?: number;
  };
  /** Cycle trigger: manual | threshold | overflow. */
  reason?: string;
  willRetry?: boolean;
}

export function registerSessionCompactOutcomeHandler(pi: ExtensionAPI): void {
  onEvent(
    pi,
    SESSION_COMPACT,
    async (event: SessionCompactOutcomeEvent, _ctx: ExtensionContext) => {
      try {
        // Cycle outcome (intermediate or final): restore the summarizer
        // thinking switch this cycle may have armed. Idempotent no-op when
        // the switch was never armed.
        restoreSummarizerThinkingLevel(pi, _ctx);

        const entry = event.compactionEntry;
        if (!entry) return;

        // A stale originals capture must never leak into a later cycle. Snapshot it into a local for the always-on archive
        // write below, then clear the session state; the archive write
        // consumes and clears it in finally.
        let pendingCompactionOriginals: string | undefined;
        try {
          const cmState = getCmState(_ctx);
          pendingCompactionOriginals = cmState.pendingCompactionOriginals;
          cmState.pendingCompactionOriginals = undefined;
        } catch {
          /* state unavailable - archive write degrades to off */
        }
        // Compacted-vs-kept message counter, snapped once per cycle so
        // post-hoc loss questions are answerable from telemetry. compacted =
        // this cycle's raw summarization input (the originals capture — what
        // the summary replaced); kept = messages still live from the
        // firstKeptEntryId anchor to the branch end. Both degrade to undefined
        // — absent, never wrong.
        const compactedMessages = countSummarizedMessages(pendingCompactionOriginals);
        let keptMessages: number | undefined;
        try {
          const sm = _ctx.sessionManager as {
            getBranch?: () => Array<{ id: string; type?: string; message?: any }>;
          };
          const branch = typeof sm?.getBranch === "function" ? (sm.getBranch() ?? []) : [];
          keptMessages = countKeptMessages(branch, entry.firstKeptEntryId);
        } catch {
          /* branch unavailable - kept count degrades to absent */
        }

        // Verify the completed compaction BEFORE recording success. Coherence
        // (non-empty summary + first-kept anchor) and budget (post-compaction
        // usage dropped below pre-compaction usage) must both pass; otherwise
        // the "success" is a silent context destroyer and must be reported
        // honestly as a failure. No destructive rollback — originals remain in
        // the append-only branch and are recoverable via context_navigate/archive.
        let preCompactionUsagePercent: number | undefined;
        try {
          preCompactionUsagePercent = getCmState(_ctx).preCompactionUsagePercent;
        } catch {
          /* state unavailable - budget verify degrades to coherence-only */
        }
        let cycleId: number | undefined;
        try {
          cycleId = getCmState(_ctx).compactionCycleId;
        } catch {
          /* state unavailable - cycle id degrades to absent */
        }
        const verify = verifyCompactionResult(
          { compactionEntry: entry, firstKeptEntryId: entry.firstKeptEntryId },
          _ctx,
          preCompactionUsagePercent,
        );
        if (!verify.ok) {
          recordCompactionOutcome("failure", {
            errorMessage: `verify: ${verify.reason}`,
          });
          // Feed outcome into advice-tracker for retry strategy adjustment
          recordAdvice("compaction", "failure", 0);
          log.error(
            `[context-manager] Compaction verify FAILED — ${verify.reason}; ` +
              `originals preserved in branch, use context_navigate/archive to recover`,
          );
          // Durable trace: the session file gains one entry naming the
          // verify class (coherence/budget), the span size, and the retry
          // count, so the rollback is visible after the fact.
          writeCompactionTrace(pi, _ctx, {
            event: "verify-failed",
            reason: event.reason,
            failureClass: String(verify.reason).startsWith("coherence:")
              ? "verify-coherence"
              : "verify-budget",
            errorMessage: `verify: ${verify.reason}`,
            spanMessages: compactedMessages,
            retryAttempt: 0,
            willRetry: false,
            cycleId,
          });
          try {
            const cmState = getCmState(_ctx);
            cmState.verifyFailed = true;
            // A verify rejection is a rollback (loss) — count it distinctly
            // from generic failures so the telemetry can measure the
            // verify/rollback stage.
            recordCompactionHealth("totalVerifyFailures");
            // The append-only originals archive also writes on the
            // verify-failure path (always-on / lossless default), with the
            // verify rejection as the reason. WriteOriginalsArchive clears
            // verifyFailed + pendingCompactionOriginals in finally.
            writeOriginalsArchive(_ctx, verify.reason, pendingCompactionOriginals, {
              compactedMessages,
              keptMessages,
            });
          } catch {
            /* state unavailable - archive write degrades to off */
          }
          return;
        }
        log.info("[context-manager] Compaction completed successfully");
        // The outcome carries the compacted-vs-kept message counter.
        // entriesRemoved (existing CompactionHealth field) records the
        // compacted side cumulatively; the kept side + both counts land in the
        // per-compaction archive line below. The same counters also surface as
        // the lastCompactedMessages/lastKeptMessages health fields, rendered by
        // formatCompactionLossLine in context_inspect.
        recordCompactionOutcome("success", {
          entriesRemoved: compactedMessages,
          compactedMessages,
          keptMessages,
        });
        log.info(
          `[context-manager] Compaction outcome: ` +
            `${compactedMessages ?? "?"} message(s) compacted into summary, ` +
            `${keptMessages ?? "?"} kept live (anchor ${entry.firstKeptEntryId ?? "none"})`,
        );
        // Always-on append-only originals archive on the healthy path too:
        // the raw originals this compaction replaced are preserved
        // even when verification passes (lossless default). reason="compact"
        // (the healthy path has no verify reason).
        writeOriginalsArchive(_ctx, "compact", pendingCompactionOriginals, {
          compactedMessages,
          keptMessages,
        });
        // Feed outcome into advice-tracker for retry strategy adjustment
        recordAdvice("compaction", "success", 0);
      } catch (err) {
        log.error("session_compact outcome error:", err);
      }
    },
  );

  // message_end backup cleanup
  // Catches edge cases where turn_end is missed (no tools called that turn).
  // Ensures intercept state is always cleaned up before the next assistant turn.
  onEvent(pi, MESSAGE_END, async (_event, _ctx) => {
    // Delivery proof for a seated owner input: a consumed steer and a flush
    // replay both land as user messages, while text pi never consumed never
    // appears.
    const message = (_event as { message?: { role?: string; content?: unknown } } | null)?.message;
    if (message?.role === "user") {
      const text = userMessageText(message.content);
      if (text) {
        let confirmed = false;
        let parked = false;
        try {
          const st = getInterceptState(_ctx);
          confirmed = st.pendingOwnerInputs.some((i) => i.text === text);
          parked = st.deliveredOwnerInputs.includes(text);
          if (confirmed) markOwnerInputDelivered(_ctx, text);
          else supersedeNearOwnerInputs(_ctx, text); // a delivered text edited in place supersedes its seat
        } catch {
          /* state unavailable - confirmation degrades to the settle flush */
        }
        // Do NOT unwrap on the delivery of a text this extension parked: pi
        // persists this message right after extension handlers run, and the
        // wrapper is what skips the duplicate entry. The next unrelated
        // message_end (or input) restores it.
        if (confirmed || parked) return;
      }
    }
    tryRestoreAppendMessage(_ctx);
  });

  // Settle reconciliation
  // The run has settled: deliver seated owner input that no queue will carry
  // any further. pi's own queue is checked first, so an unconsumed steer
  // (drained by the next run's start) is never double-delivered.
  onEvent(pi, AGENT_SETTLED, async (_event, _ctx) => {
    try {
      flushPendingOwnerInputs(_ctx, "settle");
    } catch (err) {
      log.error("session settle owner-input flush error:", err);
    }
  });
}
