/**
 * Retry policy for auxiliary LLM calls: retry-ladder and backoff constants,
 * the rate-limit circuit breaker, the per-model concurrency limiter,
 * transient-error classification, backoff delay, abortable sleep and signal
 * combination. Re-exported by ./llm-call.ts.
 */

import { isRateLimitText } from "../errors/llm-error.js";

// ── Constants ──────────────────────────────────────────────────────────────────

/** Default outer retry attempts (each may trigger SDK inner retries). */
export const DEFAULT_MAX_RETRIES = 5;

/** SDK-level retries per attempt. */
export const DEFAULT_SDK_RETRIES = 3;

/** Cooldown after a rate-limit hit before attempting calls again. */
export const RATE_LIMIT_COOLDOWN_MS = 60_000;

/**
 * Hard ceiling on any single retry backoff. During the network
 * outage a retry ladder was observed live sleeping ~9.2 HOURS on one attempt
 * ("Retrying (14/15) in 33033s") — the agent sat wedged silently with no
 * signal that anything was wrong. Whatever the ladder computes (exponential
 * growth, jitter, or future edits that raise the per-step base), the
 * per-attempt backoff must stay bounded, so both retry sites clamp the
 * computed delay to this ceiling. Attempt counts, SDK retries,
 * circuit-breaker logic, and abort handling are intentionally untouched.
 */
export const MAX_RETRY_BACKOFF_MS = 120_000;

// ── Rate-limit circuit breaker ──────────────────────────────────────────────────

/** Track the cooldown expiration deadline. */
let rateLimitCooldownUntil = 0;

/**
 * @internal Test-only: clear the rate-limit circuit-breaker cooldown so
 * behavioral tests don't inherit it from a prior rate-limited stub call
 * (the cooldown is process-global and shared across tests in one file).
 * NOT for production use.
 */
export function __resetRateLimitCooldownForTest(): void {
  rateLimitCooldownUntil = 0;
}

/** Milliseconds left in an active rate-limit cooldown, or 0 when none is active. */
export function rateLimitCooldownRemaining(now: number): number {
  return rateLimitCooldownUntil > 0 && now < rateLimitCooldownUntil
    ? rateLimitCooldownUntil - now
    : 0;
}

/** Arm the circuit-breaker cooldown after a rate-limit hit. */
export function armRateLimitCooldown(): void {
  rateLimitCooldownUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
}

// ── Per-model concurrency limiter ────────────────────────────────────────────

/** Max concurrent in-flight LLM calls per model. Provider-side rate
 *  limits are typically expressed as requests-per-second or concurrent-
 *  connections; serializing bursts through a small pool prevents a
 *  4-way Promise.allSettled batch of classify() calls from triggering
 *  rate-limits. The default of 2 means at most 2 calls
 *  to a given model are in-flight at any time; the rest queue. */
const MAX_CONCURRENT_PER_MODEL = 2;

/** Per-model semaphore: active count + waiters. */
type ModelLock = { active: number; waiters: Array<() => void> };
const _modelLocks = new Map<string, ModelLock>();

export async function acquireModelSlot(modelId: string): Promise<void> {
  let lock = _modelLocks.get(modelId);
  if (!lock) {
    lock = { active: 0, waiters: [] };
    _modelLocks.set(modelId, lock);
  }
  if (lock.active < MAX_CONCURRENT_PER_MODEL) {
    lock.active++;
    return;
  }
  return new Promise<void>((resolve) => {
    lock!.waiters.push(() => {
      lock!.active++;
      resolve();
    });
  });
}

export function releaseModelSlot(modelId: string): void {
  const lock = _modelLocks.get(modelId);
  if (!lock) return;
  lock.active = Math.max(0, lock.active - 1);
  const next = lock.waiters.shift();
  if (next) next();
}

// ── Helpers ────────────────────────────────────────────────────────────────────

/**
 * Combine two AbortSignals into one. When either signal aborts, the combined signal aborts.
 *
 * If either parent signal is already aborted, returns just the *other* signal unmodified
 * rather than creating an immediately-aborted controller. This prevents stale external
 * signals (e.g. from timed-out tool executions) from instant-killing the combined signal
 * on retry.
 *
 * Cleans up event listeners after the combined signal fires to prevent memory leaks
 * across repeated calls (e.g. retry loops creating new combined signals).
 *
 * @internal Exported for behavioral testing (test-call-llm-behavior.mjs).
 * Production code should not call this directly.
 */
export function combineSignals(s1: AbortSignal, s2: AbortSignal): AbortSignal {
  // If either signal is already dead, just return the other - combining into an
  // already-aborted signal is a no-op that would only propagate the stale abort.
  if (s1.aborted) return s2;
  if (s2.aborted) return s1;

  const controller = new AbortController();
  const onAbort = () => {
    controller.abort();
    s1.removeEventListener("abort", onAbort);
    s2.removeEventListener("abort", onAbort);
  };
  s1.addEventListener("abort", onAbort);
  s2.addEventListener("abort", onAbort);
  return controller.signal;
}

/** Detect errors that are worth retrying. */
export function isTransientError(message: string): boolean {
  return isRateLimitError(message) || matchesTransientOnly(message);
}

/**
 * Check if an error message indicates a rate-limit condition specifically.
 * Delegates to the canonical patterns in lib/errors/llm-error.ts (dedupe:
 * the former local substring list had drifted — no "429"-anywhere, no
 * "rate_limit"/"too_many_requests" underscore forms, no "throttle/-ing").
 */
export function isRateLimitError(message: string): boolean {
  return isRateLimitText(message);
}

/** Patterns that indicate transient failure but not rate-limit. */
const TRANSIENT_ONLY_PATTERNS = [
  "overloaded",
  "service unavailable",
  "temporarily",
  "try again later",
  "please retry",
  "network connection lost",
  "upstream connect",
  "connection refused",
] as const;
const TRANSIENT_ONLY_CODES = ["529", "502", "503", "504"] as const;

function matchesTransientOnly(message: string): boolean {
  if (TRANSIENT_ONLY_CODES.some((code) => message.startsWith(code))) return true;
  const lower = message.toLowerCase();
  return TRANSIENT_ONLY_PATTERNS.some((p) => lower.includes(p));
}

/**
 * Compute exponential backoff delay.
 * attempt 1 -> 5s, attempt 2 -> 15s, attempt 3 -> 30s, attempt 4 -> 60s
 * With +/-20% jitter. Capped at 60s.
 */
export function backoffDelay(attempt: number): number {
  const delays = [5_000, 15_000, 30_000, 60_000];
  const base = delays[Math.min(attempt - 1, delays.length - 1)];
  const jitter = Math.round(base * (0.8 + Math.random() * 0.4));
  return Math.min(jitter, 60_000);
}

/**
 * Abortable sleep. Resolves immediately if signal fires during the wait.
 *
 * Without this, pressing ESC during a retry backoff (5-60s) would
 * leave the sleep running -- the retry would fire after the backoff,
 * then hang until the new timeout fires. The signal was only checked
 * at the next combineSignals call, not during the backoff itself.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((r) => setTimeout(r, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
