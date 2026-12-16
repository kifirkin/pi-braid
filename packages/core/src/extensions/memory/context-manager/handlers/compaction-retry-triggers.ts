// Compaction Retry Triggers
// Schedules the ladder retries and the fail-safe dispatch, and resets the
// ladders at the turn boundary.

import type {
  CompactOptions,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { TURN_END } from "../../../../lib/core/event-names.js";
import {
  log,
  getCmState,
  isCompactionActive,
  compactionRetryState,
  overflowRetryState,
  resetCompactionRetry,
  resetOverflowRetry,
  getCompactionRetryDelay,
  getOverflowRetryDelay,
} from "./shared.js";

// Retry Trigger Functions
export function triggerCompactionRetry(
  _pi: ExtensionAPI,
  ctx: ExtensionContext,
  attempt: number,
  _errorMessage: string,
): void {
  clearCompactionRetryInternal();
  const delayMs = getCompactionRetryDelay(attempt);

  compactionRetryState.retryTimeout = setTimeout(() => {
    compactionRetryState.retryTimeout = null;
    const cmState = getCmState(ctx);
    if (cmState.compactionRetryActive && isCompactionActive(ctx)) {
      // A real cycle is in flight and will report its own outcome; this retry
      // is a genuine duplicate.
      log.info("[Compaction] Retry skipped - already active");
      resetCompactionRetry();
      return;
    }
    if (cmState.compactionRetryActive) {
      // The guard outlived the cycle it guarded: a cancelled cycle can end
      // without ever firing session_compact, so the flag it set is never
      // cleared (a summary-cap cancel is the observed case, and every later
      // retry then logged "Retry skipped - already active"). A stale guard
      // must never be the
      // terminal state of the summary-cap class: clear it and dispatch, so
      // the armed bounded recovery gets its cycle instead of starving.
      log.warn(
        "[Compaction] Retry guard was stale (no compaction in flight) - clearing it and dispatching",
      );
    }
    cmState.compactionRetryActive = true;
    // Mark the dispatch in flight before the call, and release it at the
    // cycle's outcome: see RetryState.inFlight for why the turn_end this
    // dispatch itself causes must not settle the ladder.
    compactionRetryState.inFlight = true;
    ctx.compact();
  }, delayMs);
}

export function triggerOverflowRetry(
  _pi: ExtensionAPI,
  ctx: ExtensionContext,
  attempt: number,
  _errorMessage: string,
  reducedKeep?: number,
): void {
  clearOverflowRetryInternal();
  const delayMs = getOverflowRetryDelay(attempt);

  overflowRetryState.retryTimeout = setTimeout(() => {
    overflowRetryState.retryTimeout = null;
    const cmState = getCmState(ctx);
    if (cmState.overflowRetryActive) {
      log.info("[Overflow] Retry skipped - already active");
      resetOverflowRetry();
      return;
    }
    cmState.overflowRetryActive = true;
    overflowRetryState.inFlight = true;
    const options: CompactOptions = {};
    if (reducedKeep != null) {
      options.customInstructions = `Keep the most recent ${reducedKeep} messages.`;
    }
    ctx.compact(options);
  }, delayMs);
}

/**
 * Dispatch the cycle that consumes an armed fail-safe cut. Deferred to a
 * macrotask so the handler that armed it returns first: pi-core's manual
 * compact() aborts the in-flight turn, and calling it synchronously from a
 * failure handler would abort the very turn that is reporting the failure.
 *
 * The deferral is also what makes the dispatch safe to schedule blindly: by
 * the time this runs, the failure routing below the arming site has finished,
 * so a retry it armed (a summary-cap recovery, a transient backoff) is visible
 * here and owns this session's next cycle - that cycle consumes the armed cut
 * instead. One no-progress sequence therefore dispatches exactly one cycle.
 */
export function triggerFailsafeCompaction(ctx: ExtensionContext): void {
  setTimeout(() => {
    try {
      const cmState = getCmState(ctx);
      if (compactionRetryState.retryTimeout !== null || cmState.compactionRetryActive) {
        log.info(
          "[Compaction] Fail-safe dispatch deferred - an armed retry cycle owns the next compaction",
        );
        return;
      }
      ctx.compact();
    } catch (e) {
      log.error("[Compaction] Fail-safe dispatch failed - the armed cut stays armed:", e);
    }
  }, 0);
}

function clearCompactionRetryInternal(): void {
  if (compactionRetryState.retryTimeout) clearTimeout(compactionRetryState.retryTimeout);
  compactionRetryState.retryTimeout = null;
}

function clearOverflowRetryInternal(): void {
  if (overflowRetryState.retryTimeout) clearTimeout(overflowRetryState.retryTimeout);
  overflowRetryState.retryTimeout = null;
}

// Turn End Retry Reset
export function registerTurnEndRetryReset(pi: ExtensionAPI): void {
  pi.on(TURN_END, async () => {
    // A dispatched retry's cycle has not reported yet: the ladder is mid-flight
    // and its attempt is progress, not staleness. See RetryState.inFlight.
    if (
      compactionRetryState.attempt > 0 &&
      !compactionRetryState.retryTimeout &&
      !compactionRetryState.inFlight
    ) {
      resetCompactionRetry();
      log.debug("[Compaction] Retry state reset (turn_end)");
    }
    if (
      overflowRetryState.attempt > 0 &&
      !overflowRetryState.retryTimeout &&
      !overflowRetryState.inFlight
    ) {
      resetOverflowRetry();
      log.debug("[Overflow] Retry state reset (turn_end)");
    }
  });
}
