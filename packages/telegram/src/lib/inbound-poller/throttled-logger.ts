/**
 * Repeated-error throttle shared by the poll loop: one loud line per window,
 * total silence on the repeats in between.
 */

import { ERROR_THROTTLE_MS } from "./types.js";

// Repeated-error throttle
//
// The poll loop re-poll every ~1.5s, so a persistent getUpdates failure (e.g.
// a conflicting consumer holding the only long-poll slot, or a transient
// network blip) would log a fresh console.error every cycle and wreck the TUI.
// After the first loud warn (full detail), repeats produce NO log call at all
// (zero per-cycle output, no counter line, no partial re-render) — even a
// per-cycle `debug` line renders in the live pi TUI, and its cursor-escape
// sequences corrupt the user input field with artifacts. The error
// re-promotes to warn at most once per window, and a successful poll later
// emits one info recovery line. The `onError` sink is gated on the SAME loud
// occurrences so the consumer's own error log (e.g. `inbound poll error: ...`)
// does not fire per cycle either.

/** Poller log callback shape (matches InboundPollerOptions.log). */
export type PollLogLevel = "debug" | "info" | "warn" | "error";
export type PollLog = (
  level: PollLogLevel,
  message: string,
  ...rest: unknown[]
) => void;

export interface ThrottledLogger {
  /**
   * Record one occurrence of a repeating error. The first occurrence is
   * emitted at `level` with full detail; consecutive repeats within `windowMs`
   * produce NO log output at all (zero per-cycle lines), until
   * `windowMs` has elapsed since the last loud emission — then the error
   * re-promotes to `level` exactly once. Returns true when this occurrence
   * was the LOUD one; callers use the return value to gate side-effecting
   * sinks (e.g. `onError`) so they stay quiet too.
   */
  occurrence(level: PollLogLevel, message: string): boolean;
  /** Consecutive occurrences in the current burst (0 when clean/reset). */
  streak(): number;
  /** Clear the error state after a successful poll (recovery). */
  reset(): void;
}

/**
 * Build a small per-source rate limiter. `windowMs` and `now` are injectable
 * so tests can shrink the window and advance a fake clock instead of waiting
 * out five real minutes. At most ONE line is ever emitted per `windowMs`: the
 * first occurrence is loud with full detail, repeats inside the window are
 * completely silent (no debug, no counter) so per-cycle output
 * cannot corrupt the TUI, and a still-failing source re-warns once when the
 * window elapses. `streak()` exposes the consecutive-error count so a caller
 * can emit a single recovery line once the error clears; `reset()` clears the
 * state after recovery. State resets itself once no occurrence has been seen
 * for a full window, so a later burst starts loud again.
 */
export function createThrottledLogger(
  log: PollLog,
  windowMs: number = ERROR_THROTTLE_MS,
  now: () => number = Date.now,
): ThrottledLogger {
  let seen = false;
  let lastAt = 0;
  let lastLoudAt = 0;
  let streak = 0;

  return {
    occurrence(level, message) {
      const t = now();
      const burstAgedOut = !seen || t - lastAt >= windowMs;
      const windowSinceLoud = !seen || t - lastLoudAt >= windowMs;
      streak = burstAgedOut ? 1 : streak + 1;
      lastAt = t;
      if (burstAgedOut || windowSinceLoud) {
        seen = true;
        lastLoudAt = t;
        log(level, message);
        return true;
      }
      // Quiet repeat: ZERO log output — the first loud warn stands and
      // the TUI gets no per-cycle line, counter, or partial re-render.
      return false;
    },
    streak() {
      return streak;
    },
    reset() {
      seen = false;
      lastAt = 0;
      lastLoudAt = 0;
      streak = 0;
    },
  };
}
