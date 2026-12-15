// Context-Manager Retry & Failure Routing Helpers
// Retry-ladder reset/settle, the compaction fail-safe ladder, retry delays and
// error classification shared by the compaction handlers.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { FailsafeCutState } from "./shared-state.js";
import { getCmState, compactionRetryState, overflowRetryState } from "./shared-state.js";

// Retry helpers
export function resetCompactionRetry(): void {
  if (compactionRetryState.retryTimeout) clearTimeout(compactionRetryState.retryTimeout);
  compactionRetryState.attempt = 0;
  compactionRetryState.lastError = "";
  compactionRetryState.lastReason = "";
  compactionRetryState.retryTimeout = null;
  compactionRetryState.inFlight = false;
}

export function resetOverflowRetry(): void {
  if (overflowRetryState.retryTimeout) clearTimeout(overflowRetryState.retryTimeout);
  overflowRetryState.attempt = 0;
  overflowRetryState.lastError = "";
  overflowRetryState.lastReason = "";
  overflowRetryState.retryTimeout = null;
  overflowRetryState.inFlight = false;
}

/**
 * The dispatched cycle reported an outcome: the dispatch is over. Only the
 * in-flight marker is cleared - the attempt counter is the ladder's progress
 * and survives until the ladder itself settles.
 */
export function settleCompactionRetry(): void {
  compactionRetryState.inFlight = false;
}

export function settleOverflowRetry(): void {
  overflowRetryState.inFlight = false;
}

// Compaction Fail-Safe Ladder
// The ladder above bounds how many times a cycle may fail before it is
// declared exhausted. It cannot bound the case that motivated this state: at
// or above the critical usage band pi-core re-fires threshold compaction on
// every turn, and a cycle that ends with no entry (an aborted cycle carries no
// error text at all) leaves the session exactly as full as it was. Nothing in
// the per-cycle routing can see that repetition, so the repetition itself is
// the signal: N consecutive cycles with no landed entry while the session is
// over the threshold means no summarizer run is going to land, and the next
// cycle must compact deterministically instead.

/**
 * Consecutive no-progress cycles tolerated above the critical band before the
 * deterministic cut is armed. One abort is an operator Escape and two can be a
 * coincidence; three cycles that each leave the session over its threshold is
 * a loop.
 */
export const COMPACTION_NO_PROGRESS_LIMIT = 3;

/**
 * Count one cycle that landed no compaction entry. Returns the running count
 * for this session, so the caller decides on the value it just produced.
 */
export function noteCompactionNoProgress(ctx: ExtensionContext): number {
  const cmState = getCmState(ctx);
  cmState.compactionNoProgress = (cmState.compactionNoProgress ?? 0) + 1;
  return cmState.compactionNoProgress;
}

/**
 * A compaction landed: the no-progress ladder is broken, so neither the count
 * nor an armed cut outlives it.
 */
export function clearCompactionFailsafe(ctx: ExtensionContext): void {
  const cmState = getCmState(ctx);
  cmState.compactionNoProgress = 0;
  cmState.compactionFailsafeCut = undefined;
}

/**
 * Arm the deterministic cut for the next cycle. Idempotent: returns true only
 * for the call that armed it, so one no-progress sequence dispatches exactly
 * one compaction.
 */
export function armCompactionFailsafeCut(ctx: ExtensionContext, reason: string): boolean {
  const cmState = getCmState(ctx);
  if (cmState.compactionFailsafeCut) return false;
  cmState.compactionFailsafeCut = { reason, armedAt: Date.now() };
  return true;
}

/**
 * Take the armed cut, if any, for the cycle that is starting. The cut is
 * one-shot: the consuming cycle owns the outcome, and a landed compaction
 * clears the whole fail-safe state.
 */
export function consumeCompactionFailsafeCut(ctx: ExtensionContext): FailsafeCutState | undefined {
  const cmState = getCmState(ctx);
  const armed = cmState.compactionFailsafeCut;
  cmState.compactionFailsafeCut = undefined;
  return armed;
}

export function getCompactionRetryDelay(attempt: number): number {
  return 3000 * Math.pow(2, attempt - 1); // 3s, 6s, 12s
}

export function getOverflowRetryDelay(attempt: number): number {
  return 2000 * Math.pow(2, attempt - 1); // 2s, 4s, 8s
}

export function isTransientCompactionError(errorMessage?: string): boolean {
  if (!errorMessage) return false;
  const transientPatterns = [
    /529/,
    /overloaded/i,
    /rate.?limit/i,
    /too many requests/i,
    /server error/i,
    /service unavailable/i,
    /503/,
    /502/,
    /network/i,
    /timeout/i,
    /ECONNRESET/i,
  ];
  return transientPatterns.some((p) => p.test(errorMessage));
}

export function isContextWindowError(errorMessage?: string): boolean {
  if (!errorMessage) return false;
  const contextWindowPatterns = [
    /context window exceeds limit/i,
    /context length exceeded/i,
    /maximum context length/i,
    /token limit exceeded/i,
    /too many tokens/i,
    /invalid_request_error.*context/i,
  ];
  return contextWindowPatterns.some((p) => p.test(errorMessage));
}
