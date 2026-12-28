// Compaction Retry Triggers
// Schedules the ladder retries and the fail-safe dispatch through the shared
// safe compaction dispatcher: a retry timer NEVER calls ctx.compact() unless
// the session is idle with no active tools and no compaction in flight. When
// not idle the dispatch parks on the per-session pending queue for agent_settled.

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
import { requestCompactionWhenIdle } from "./tools/context-compress/batch-settle.js";

function unrefTimer(timer: ReturnType<typeof setTimeout>): ReturnType<typeof setTimeout> {
  (timer as { unref?: () => void } | null)?.unref?.();
  return timer;
}

export function triggerCompactionRetry(
  _pi: ExtensionAPI,
  ctx: ExtensionContext,
  attempt: number,
  _errorMessage: string,
): void {
  clearCompactionRetryInternal();
  const delayMs = getCompactionRetryDelay(attempt);

  compactionRetryState.retryTimeout = unrefTimer(
    setTimeout(() => {
      compactionRetryState.retryTimeout = null;
      requestCompactionWhenIdle(ctx, {
        kind: "compact",
        dedupKey: "compaction-retry",
        trigger: () => {
          const cmState = getCmState(ctx);
          if (cmState.compactionRetryActive && isCompactionActive(ctx)) {
            log.info("[Compaction] Retry skipped - already active");
            resetCompactionRetry();
            return;
          }
          if (cmState.compactionRetryActive) {
            // Stale guard from a cancelled cycle with no compaction in flight:
            // clear it so the armed recovery cycle gets its dispatch.
            log.warn(
              "[Compaction] Retry guard was stale (no compaction in flight) - clearing it and dispatching",
            );
          }
          cmState.compactionRetryActive = true;
          compactionRetryState.inFlight = true;
          return ctx.compact();
        },
      });
    }, delayMs),
  );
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

  overflowRetryState.retryTimeout = unrefTimer(
    setTimeout(() => {
      overflowRetryState.retryTimeout = null;
      const options: CompactOptions = {};
      if (reducedKeep != null) {
        options.customInstructions = `Keep the most recent ${reducedKeep} messages.`;
      }
      requestCompactionWhenIdle(ctx, {
        kind: "compact",
        dedupKey: "overflow-retry",
        trigger: () => {
          const cmState = getCmState(ctx);
          if (cmState.overflowRetryActive && isCompactionActive(ctx)) {
            log.info("[Overflow] Retry skipped - already active");
            resetOverflowRetry();
            return;
          }
          cmState.overflowRetryActive = true;
          overflowRetryState.inFlight = true;
          return ctx.compact(options);
        },
      });
    }, delayMs),
  );
}

/**
 * Dispatch the cycle that consumes an armed fail-safe cut. Routed through the
 * shared safe dispatcher (idle check + one pending queue + one latch), never
 * a raw setTimeout(0) into a live turn. If a bounded retry already owns the
 * next cycle, the fail-safe stands down and that cycle lands the armed cut.
 */
export function triggerFailsafeCompaction(ctx: ExtensionContext): void {
  try {
    requestCompactionWhenIdle(ctx, {
      kind: "compact",
      dedupKey: "compaction-failsafe",
      trigger: () => {
        const cmState = getCmState(ctx);
        if (compactionRetryState.retryTimeout !== null || cmState.compactionRetryActive) {
          log.info(
            "[Compaction] Fail-safe dispatch deferred - an armed retry cycle owns the next compaction",
          );
          return;
        }
        return ctx.compact();
      },
    });
  } catch (e) {
    log.error("[Compaction] Fail-safe dispatch failed - the armed cut stays armed:", e);
  }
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
