/**
 * Tail-run helpers: how many identical calls, or strictly alternating calls,
 * end a history window.
 */

import type { ToolCallRecord } from "./types.js";

/** Length of the run of one identity at the end of the history. */
export function identityTailRun(
  history: ToolCallRecord[],
): { count: number; call: ToolCallRecord } | null {
  if (history.length === 0) return null;
  const last = history[history.length - 1];
  let count = 1;
  for (let i = history.length - 2; i >= 0; i--) {
    if (history[i].identity === last.identity) count++;
    else break;
  }
  return { count, call: last };
}

/** Length of a strict two-identity oscillation at the end of the history
 *  (A,B,A,B,... - never A,A). Returns null when the last two calls are the
 *  same call, which is the repeat path's case, not this one. */
export function alternationTailRun(
  history: ToolCallRecord[],
): { count: number; a: ToolCallRecord; b: ToolCallRecord } | null {
  if (history.length < 2) return null;
  const a = history[history.length - 1];
  const b = history[history.length - 2];
  if (a.identity === b.identity) return null;
  let count = 2;
  for (let i = history.length - 3; i >= 0; i--) {
    const expected = count % 2 === 0 ? a : b;
    if (history[i].identity === expected.identity) count++;
    else break;
  }
  return { count, a, b };
}
