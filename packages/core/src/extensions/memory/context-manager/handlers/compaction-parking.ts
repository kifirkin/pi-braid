// The parking stage of session_compact: cycle bookkeeping, the queued owner
// message pre-append and manual-compaction hold, and the curated-context
// reinjection.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  log,
  getCmState,
  setCompactionActive,
  clearCompactionFailsafe,
  settleCompactionRetry,
  settleOverflowRetry,
} from "./shared.js";
import { getSessionIdSafe, getLeafIdSafe } from "../../../../lib/state/extension-state.js";
import { addEvidence } from "../../../../lib/store/evidence-pool.js";
import { clearCompactionWatchdog } from "./compaction-watchdog.js";
import { SESSION_COMPACT } from "../../../../lib/core/event-names.js";
import { parkOwnerTextInSession } from "./compaction-owner-input.js";
import { getInterceptState } from "./compaction-intercept.js";
import { reinjectCuratedContext } from "./compaction-curator.js";
import { restoreSummarizerThinkingLevel } from "./compaction-state.js";

// Session Compact (success only)
// session_compact fires ONLY on successful compaction. pi-core 0.85.1 has no
// `compaction_end` extension event: the post-compaction outcome handling lives
// in registerSessionCompactOutcomeHandler (a second, deliberately separate
// session_compact stage below) and the failure handling in
// registerSessionCompactFailedHandler on session_compact_failed.

export function registerSessionCompactHandler(pi: ExtensionAPI): void {
  pi.on(SESSION_COMPACT, async (event: any, ctx: ExtensionContext) => {
    try {
      // The compaction completed: the cycle's dedup-relevant in-flight phase is
      // over. A later cycle on the same leaf must run (no lifetime block) while
      // the in-cycle double-fire stays deduped — see markCompactProcessed.
      setCompactionActive(false, ctx);
      // Cycle outcome arrived: disarm the stall watchdog.
      clearCompactionWatchdog(ctx);
      // The cycle LANDED an entry: that is progress, so the fail-safe ladder is
      // broken and the retry dispatch (if any) is over. Cleared here, before the
      // parking work below can throw, so a landed compaction can never leave a
      // cut armed against an unrelated later cycle.
      try {
        clearCompactionFailsafe(ctx);
        settleCompactionRetry();
        settleOverflowRetry();
      } catch {
        /* state unavailable - fail-safe bookkeeping degrades to the failure path */
      }

      const entry = event.compactionEntry;

      // Pattern 8: record the compaction-input fingerprint for this leaf so a
      // later auto-compaction with an identical input can be skipped. The
      // fingerprint was stashed at session_before_compact (before the branch
      // was mutated) and is only recorded here, on SUCCESS.
      try {
        const cmState = getCmState(ctx);
        if (cmState.pendingCompactionFingerprint) {
          const key = `${getSessionIdSafe(ctx)}::${getLeafIdSafe(ctx)}`;
          cmState.lastCompactionFingerprints ??= {};
          cmState.lastCompactionFingerprints[key] = cmState.pendingCompactionFingerprint;
          cmState.pendingCompactionFingerprint = undefined;
        }
      } catch {
        /* state unavailable - fingerprint skip degrades to off */
      }

      if (entry) {
        addEvidence(
          ctx,
          "context_compacted",
          "session",
          `Context compressed: ${entry.summary?.slice(0, 80) ?? "no summary"}`,
          0.8,
        );
      }

      // FIX: Pre-append the user's queued message to sessionManager BEFORE
      // compaction_end fires (which triggers TUI's rebuildChatFromMessages).
      // Intercept appendMessage to skip the duplicate from flushCompactionQueue's
      // session.prompt() -> message_end -> appendMessage call.
      const st = getInterceptState(ctx);
      if (st.queuedDuringCompaction) {
        // Delivery through the shared park path: session write + force-persist
        // + the appendMessage wrapper that dedups the flush replay. The text
        // leaves the pending seat here - a landed cycle delivered it.
        const parked = parkOwnerTextInSession(ctx, st.queuedDuringCompaction);
        if (parked) {
          // Manual compaction: full stop. Arm the one-shot hold so the TUI
          // flush's replay prompt is swallowed in the input hook instead of
          // starting a turn from pre-compaction input. Auto reasons keep the
          // flush replay as their resume and are never armed. Snapshot the
          // text so later capture clears cannot retarget the hold.
          if (event?.reason === "manual") {
            st.holdQueuedPrompt = true;
            st.heldQueuedText = st.queuedDuringCompaction;
            log.info(
              "[context-manager] Manual compaction: hold armed - queued message will not resume the turn",
            );
          }
        } else {
          // The cycle landed but the write path was unavailable. The seat keeps
          // the text for the settle flush; it must not be cleared here.
          log.error(
            "[context-manager] Failed to park the queued message - it stays seated for the settle flush",
          );
        }
        // NOTE: st.queuedDuringCompaction stays set after intercept setup.
        // It must survive until flushCompactionQueue's session.prompt()
        // fires AFTER session_compact returns, so skipDuplicateAppend can
        // detect the duplicate user message. Cleared on turn_end or abort.
      }

      // NOTE: Do NOT inject a resume steer here.
      // The queued message's lifecycle after a manual compaction is: parked via
      // the pre-append above, its flush replay swallowed by the input-hook hold
      // (no turn from pre-compaction input; the operator sends the next input
      // themselves). After an auto compaction (threshold/overflow) the flush
      // replay IS the resume: it fires message_start/message_end, is persisted
      // by sessionManager, and renders in the TUI. The steer from agent.steer()
      // is delivered via agent-loop _steeringMessages, never emits message_start/
      // message_end events, never reaches sessionManager.appendMessage(), and is
      // invisible in both the TUI and session tree. Adding it would only add noise
      // to agent context without any user-visible benefit.

      // The instruction text this compaction summarized away goes back to the
      // agent as its own bytes: a summary of a contract is not the contract,
      // and a re-read invitation spends a turn the harness can spend itself.
      // The entry carries the session's read record, so the curated set is what
      // this session actually read, not every instruction file on disk. Silent
      // when the session read none of them, and when the send is suppressed.
      reinjectCuratedContext(pi, ctx, entry as { details?: { readFiles?: string[] } } | undefined);

      // Clear overflow notification flag and retry guards on success.
      const cmState = getCmState(ctx);
      cmState.overflowNotified = false;
      cmState.compactionRetryActive = false;
      cmState.overflowRetryActive = false;
      // A landed compaction consumes the range stash and any armed recovery
      // (normally already consumed by the owning branch), and restores the
      // summarizer thinking switch this cycle armed.
      cmState.pendingRangeArchive = undefined;
      cmState.pendingSummaryCapRecovery = undefined;
      restoreSummarizerThinkingLevel(pi, ctx);
    } catch (err) {
      log.error("session_compact error:", err);
    }
  });
}
