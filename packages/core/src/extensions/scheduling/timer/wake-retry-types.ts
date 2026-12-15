/**
 * Wake-retry types, constants and retryable-error classification.
 *
 * Owns the exported shapes and thresholds shared by the queue core, the
 * queue drain layer and the entry module (which re-exports them all from
 * ./wake-retry.ts), plus the pi-core retryable/non-retryable error mirror
 * behind isRetryableWakeError.
 */

import type { ScheduledTimer } from "../../../lib/events/timer-types.js";
import { MAX_WAKE_ATTEMPTS_DEFAULT } from "../../../lib/config/braid-settings.js";

/** A wake fire awaiting its turn outcome (delivery -> agent_end/agent_settled). */
export interface OutstandingWake {
  timer: ScheduledTimer;
  /** 0 = original fire; N = the Nth redelivery. */
  attempt: number;
  sentAt: number;
  /** A retry is already armed for this delivery — by the outcome timeout
   *  (the window elapsed with no settle; the entry is KEPT, not deleted, so
   *  the eventual settle of this delivery still resolves it: a success
   *  clears the armed retry, a failure re-arms at the same tier) or by a
   *  busy deferral (deferBusyWake). Cleared when the retry is popped
   *  (re-tracked fresh) or when the chain exhausts. */
  timedOut?: boolean;
  /** The send was deferred: the session was busy at send time, so no turn
   *  has run for this wake. Settles must not resolve it as delivered —
   *  the pending redelivery chain owns its liveness. */
  busyDeferred?: boolean;
  /** When the FIRST busy deferral of this delivery chain happened — the
   *  holder for the "held while the session was busy for X" late-delivery
   *  text. Survives re-tracking (trackWake) within the same fire's delivery
   *  chain so the reported hold is the whole held window, not just the last
   *  rung; a newer fire of the same timer id starts its own origin (see
   *  trackWake). */
  heldSince?: number;
  /** The busy ladder is spent; the fire waits for one late delivery at the
   *  next idle drain (drainParkedBusy) instead of being dropped. */
  parkedBusy?: boolean;
  /** A parked fire already handed to the late-delivery path; guards the
   *  in-flight window between the drain tick and the deferred send so one
   *  parked fire is handed off exactly once. */
  parkedDelivering?: boolean;
}

/** Why a redelivery was armed: the wake's turn failed at its settle, its
 *  send was deferred because the session was busy at send time, or its
 *  outcome window elapsed with no settle and no run in flight. The cause is
 *  rendered verbatim in the redelivery text — a timeout-armed retry must
 *  never claim a failed turn (the turn may simply have never started). */
export type WakeRetryCause = "failed" | "busy" | "timeout";

/** A scheduled redelivery of a wake fire whose turn failed (or whose send
 *  was deferred — see WakeRetryCause). */
export interface RetryEntry {
  timer: ScheduledTimer;
  attempt: number;
  nextAttemptAt: number;
  cause: WakeRetryCause;
}

/** An expired persisted timer parked by recoverPersistedTimers (fix 3). */
export interface RecoveredFire {
  id: string;
  sessionId?: string;
  reason: string;
  tag?: string;
  createdAt?: number;
  firesAt?: number;
  wake: boolean;
}

/** Outcome window: a wake with no agent_end/agent_settled within this window
 *  (e.g. pi-core pre-flight abort — no extension event on that path) is
 *  re-armed for retry. 240s comfortably exceeds a normal long turn (babysit
 *  wake turns run 2-4min); a shorter window arms a spurious retry mid-run.
 *  A genuinely hung run is rarer than a long one. */
export const WAKE_OUTCOME_TIMEOUT_MS = 240_000;

/** Backoff tiers between redelivery attempts (index = attempt - 1). */
export const WAKE_RETRY_BACKOFF_MS = [5_000, 15_000, 45_000, 120_000, 300_000];

/** Redelivery bound. Attempt > the effective cap (WAKE_RETRY_MAX_ATTEMPTS
 *  default, owner-tunable via braid.timers.maxWakeAttempts) exhausts the
 *  fire — a deep ladder on a flaky provider out-floods the session. */
export const WAKE_RETRY_MAX_ATTEMPTS = MAX_WAKE_ATTEMPTS_DEFAULT;

// retryable-failure classification (pi-core mirror)

/** Quota/billing-class failures pi-ai never retries: the same literals pi-ai
 *  builds NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN from
 *  (pi-ai/dist/utils/retry.js). Checked first: pi-ai refuses to retry these, so
 *  the run's outcome is final and the wake must never be held for an auto-retry
 *  that will not come. The bare phrase "usage limit" is deliberately absent: it
 *  also vetoes texts pi-ai DOES retry (a 429 whose body mentions a usage limit),
 *  which suppresses the hold that retry needs.
 *
 *  Pinned by test/runtime/lib/test-wake-retry-nonretryable-mirror.mjs, which
 *  reads the token array out of the installed pi-ai module and requires each
 *  entry to be vetoed here - including the one pi-ai declares as a pattern
 *  rather than a literal (Zhipu/Z.ai's plan-limit code, matched as a JSON body
 *  so the bare number does not veto the turn). The retryable side below is NOT
 *  pinned: it is a hand-written subset of pi-ai's retryable classes, so a
 *  failure pi-ai retries but this mirror does not match settles with no hold. */
const WAKE_NON_RETRYABLE_ERROR_PATTERN = new RegExp(
  [
    "GoUsageLimitError",
    "FreeUsageLimitError",
    "Monthly usage limit reached",
    "available balance",
    "insufficient_quota",
    "out of budget",
    "quota exceeded",
    "billing",
    "subscription_sharing_usage_limit_exceeded",
    "subscription_sharing_workplace_individual_usage_limit_exceeded",
    // Zhipu/Z.ai plan-limit code, matched as the JSON body pi-ai matches; the
    // digit guard keeps a longer number from matching a 1308 prefix.
    '"code"\\s*:\\s*"?1308(?![0-9])',
    // pi-ai 1.9.0's Google monthly-limit sentence, matched as pi-ai matches
    // it: the sentence with two alternation sites (whose prefix and suffix
    // are sampled separately by the mirror test, one probe per combination).
    "reached (?:your monthly|today's) .*?(?:allowance|limit)",
    // pi-ai 1.9.0's Google AI Ultra plan walls.
    "Monthly Google AI Ultra allowance reached",
    "is not available on the Google AI Ultra plan",
  ].join("|"),
  "i",
);

/** The retryable classes braid mirrors from pi-core's
 *  RETRYABLE_PROVIDER_ERROR_PATTERN (pi-ai/dist/utils/retry.js): transport
 *  failures, premature stream endings, timeouts, HTTP 5xx/429. A failed
 *  agent_end matching this means pi-core will auto-retry inside the SAME
 *  run — the run's outcome is not final yet (see the hold in
 *  onAgentEnd/drainDue). */
const WAKE_RETRYABLE_ERROR_PATTERN = new RegExp(
  [
    "overloaded",
    "rate.?limit",
    "too many requests",
    "\\b429\\b",
    "\\b5\\d\\d\\b",
    "service.?unavailable",
    "server.?error",
    "network.?error",
    "connection.?error",
    "connection.?refused",
    "other side closed",
    "fetch failed",
    "upstream.?connect",
    "socket hang up",
    "timed? out",
    "timeout",
    "terminated",
    "ended without",
    "stream ended before",
  ].join("|"),
  "i",
);

/** Whether an agent_end errorMessage belongs to a failure class pi-core
 *  auto-retries (hold the wake outcome); quota/auth-class errors never hold. */
export function isRetryableWakeError(errorMessage?: string): boolean {
  if (!errorMessage) return false;
  if (WAKE_NON_RETRYABLE_ERROR_PATTERN.test(errorMessage)) return false;
  return WAKE_RETRYABLE_ERROR_PATTERN.test(errorMessage);
}

/**
 * Liveness observer for the wake-delivery watchdog feed. Production wiring
 * lives in timer/index.ts: it forwards threshold-crossing facts to the
 * watchdog's wake-delivery condition (published via the global-state seam),
 * which owns the episode latch + out-of-band escalation. The queue itself
 * stays notification-agnostic — the observer changes nothing about delivery
 * (retry budgets, backoff, caps are untouched), and a throwing observer must
 * never break redelivery (call sites guard).
 */
export interface WakeRetryObserver {
  /** The outcome window elapsed with no settle for this timer — `timeouts`
   *  is the cumulative count for the timer id across its redelivery chain. */
  onOutcomeTimeout?(timer: ScheduledTimer, timeouts: number): void;
  /** A tracked wake resolved as delivered (its turn settled non-failed or
   *  its message landed) — the signal that wakes resumed. */
  onWakeDelivered?(timer: ScheduledTimer): void;
  /** A wake turn settled WITHOUT a failure outcome — a real clean turn, as
   *  opposed to an internal LLM call. The terminal-error breaker resets its
   *  counter here so only completed turns close it. */
  onCleanTurn?(): void;
}

export interface WakeRetryStats {
  /** Wake fires tracked (originals + redeliveries). */
  tracked: number;
  /** Wake fires resolved as delivered (successful or aborted run). */
  succeeded: number;
  /** Outstanding wakes that hit the outcome timeout. */
  timedOut: number;
  /** Fires dropped after exceeding WAKE_RETRY_MAX_ATTEMPTS. */
  exhausted: number;
  /** Busy-held fires parked for one late delivery (never dropped).
   *  Test-only today: no production reader consumes WakeRetryStats — the
   *  park logs its own line at park time — so this field is kept for the
   *  busy-hold tests and a future status surface to publish. */
  heldBusy: number;
}

/** A retry due for redelivery (returned by drainDue). */
export interface DueRetry {
  timer: ScheduledTimer;
  attempt: number;
  cause: WakeRetryCause;
}

/** A busy-held fire whose bounded ladder is spent and that is due for its
 *  one honest late delivery (returned by drainParkedBusy). */
export interface ParkedBusyDelivery {
  timer: ScheduledTimer;
  /** How long the send was held while the session was busy. */
  heldMs: number;
}
