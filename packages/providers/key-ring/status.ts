/**
 * Read-only views over a ring's in-memory state: the full-exhaustion check,
 * the serve-now predicate, the health snapshot, and the next-retry status.
 * Nothing here mutates ring state or writes the state file.
 */

import type { RingHealth, RingState } from "./types";
import { countUsable } from "./state";

export function isFullyExhausted(state: RingState): boolean {
  return countUsable(state.entries) === 0;
}

/**
 * The question getActiveKey() answers, without its side effects: a key is
 * available when one is not exhausted, or one is exhausted but its backoff
 * window has elapsed. Same in-memory state and same clock as selection; the
 * disk merge and the re-enable stay getActiveKey's job at selection time.
 */
export function canServeNow(
  state: RingState,
  now: () => number,
  backoffMs: (retryCount: number) => number,
): boolean {
  const at = now();
  return state.entries.some(
    (entry) =>
      !entry.exhausted || at - entry.exhaustedAt >= backoffMs(entry.retryCount),
  );
}

export function health(state: RingState): RingHealth {
  const total = state.entries.length;
  const usable = countUsable(state.entries);
  return {
    total,
    usable,
    exhausted: total - usable,
    activeIndex: state.activeIndex,
  };
}

export function healthSuffix(state: RingState): string {
  const h = health(state);
  return ` (health: ${h.usable}/${h.total} usable, ${h.exhausted} exhausted, active ${h.activeIndex})`;
}

export function getStatus(
  state: RingState,
  now: () => number,
  backoffMs: (retryCount: number) => number,
): {
  usable: number;
  total: number;
  nextRetryMs: number | null;
} {
  const { entries } = state;
  const total = entries.length;
  const usable = countUsable(entries);

  let nextRetryMs: number | null = null;
  for (const e of entries) {
    if (e.exhausted) {
      const remaining = backoffMs(e.retryCount) - (now() - e.exhaustedAt);
      if (remaining > 0 && (nextRetryMs === null || remaining < nextRetryMs)) {
        nextRetryMs = remaining;
      }
    }
  }

  return { usable, total, nextRetryMs };
}
