/**
 * Wake-retry queue core: instance state, wake tracking, outcome resolution,
 * busy deferral and retry arming.
 *
 * Holds the WakeRetryQueueCore class that WakeRetryQueue (./wake-retry-queue.ts)
 * extends: the maps, counters, test hooks and setters, trackWake, onAgentEnd,
 * onAgentSettled, deferBusyWake, parkBusyFire, cancelPendingRetries and
 * scheduleRetry.
 */

import type { ScheduledTimer } from "../../../lib/events/timer-types.js";
import { createLogger } from "../../../lib/core/logger.js";
import { getMaxWakeAttempts, getWakeRetryHoldMs } from "../../../lib/config/braid-settings.js";
import {
  WAKE_RETRY_BACKOFF_MS,
  isRetryableWakeError,
  type OutstandingWake,
  type RecoveredFire,
  type RetryEntry,
  type WakeRetryCause,
  type WakeRetryObserver,
  type WakeRetryStats,
} from "./wake-retry-types.js";

const log = createLogger("timer-wake-retry");

export class WakeRetryQueueCore {
  protected outstanding = new Map<string, OutstandingWake>();
  protected retries: RetryEntry[] = [];
  protected exhaustedFires: ScheduledTimer[] = [];
  protected deferredRecovered: RecoveredFire[] = [];
  protected lastRunFailed: boolean | null = null;
  /** Timer ids whose injected messages were present in the just-ended run's
   *  messages (extracted from agent_end by the timer extension). A fire on
   *  this list was DELIVERED — a later run failure is the agent's own work
   *  failing, not the delivery, and must not re-arm it. */
  protected landedTimerIds: Set<string> | null = null;
  protected stats: WakeRetryStats = {
    tracked: 0,
    succeeded: 0,
    timedOut: 0,
    exhausted: 0,
    heldBusy: 0,
  };
  protected now: () => number = () => Date.now();
  /** While set and not expired, the outcome timeout must not arm —
   *  pi-core may still be auto-retrying the run (outcome undecided). */
  protected retryHoldUntil: number | null = null;
  /** Test hooks: pin the hold window / redelivery cap. null restores the
   *  settings-derived values (getWakeRetryHoldMs / braid.timers
   *  .maxWakeAttempts). */
  protected retryHoldOverrideMs: number | null = null;
  protected maxAttemptsOverride: number | null = null;
  /** Cumulative outcome-timeout count per timer id, across the fire's whole
   *  redelivery chain (original + redeliveries). Feeds the repeated-timeout
   *  stall signal: one 240s window is a normal long turn, a SECOND one for
   *  the same fire is a wedged loop. Cleared when the fire resolves delivered
   *  or exhausts. Factory/instance state — never a module-level let. */
  protected timeoutCounts = new Map<string, number>();
  /** Optional liveness observer (timer/index.ts wires the watchdog feed). */
  protected wakeObserver: WakeRetryObserver | null = null;
  /** Live read-only predicate: is an agent run (or its pre-flight /
   *  compaction tail) active right now? Wired by timer/index.ts from the
   *  captured session ctx. Absent or throwing = not active — the arming
   *  behavior degrades to the pre-grace form (a wake is never silently
   *  lost, so a broken reader must not suppress retries). */
  protected activeRunCheck: (() => boolean) | null = null;
  /** Timer ids retired by a cancel (the fire and its ladder withdrawn by
   *  the owner). Guards the in-flight windows: a fire deferred inside the
   *  poller (checkExpired -> setTimeout(0)) and a redelivery popped from
   *  the ladder (drainDue -> setTimeout(0)) both re-check this mark at
   *  send time, so a cancel landing inside either window suppresses the
   *  send. Cleared by trackWake — a fresh fire of the same id (recovered
   *  after a restart, say) re-arms its own chain. */
  protected retired = new Set<string>();

  /** Set (or clear with null) the wake-liveness observer. Invoked at the
   *  timeout-arming and delivered-resolve points only; never on the send
   *  path. */
  setWakeObserver(observer: WakeRetryObserver | null): void {
    this.wakeObserver = observer;
  }

  /** Test hook: pin the clock (backoff/timeout math). null restores Date.now(). */
  _setClockForTests(fn: (() => number) | null): void {
    this.now = fn ?? (() => Date.now());
  }

  /** Test hook: pin the retryable-failure hold window (ms). */
  _setRetryHoldForTests(ms: number | null): void {
    this.retryHoldOverrideMs = ms;
  }

  /** Test hook: pin the redelivery cap. */
  _setMaxAttemptsForTests(n: number | null): void {
    this.maxAttemptsOverride = n;
  }

  /** Wire (or clear with null) the live active-run predicate. Consulted by
   *  drainDue's outcome-timeout path: while a run is active for a wake whose
   *  send was NOT busy-deferred, the run is plausibly the wake's own turn —
   *  a merely-long run must not arm a redelivery (and via the observer, a
   *  page). See the long-run grace contract in the module header. */
  setActiveRunCheck(fn: (() => boolean) | null): void {
    this.activeRunCheck = fn;
  }

  protected isFireTurnRunning(): boolean {
    const fn = this.activeRunCheck;
    if (!fn) return false;
    try {
      return fn() === true;
    } catch {
      return false;
    }
  }

  /** Effective redelivery cap: braid.timers.maxWakeAttempts (default 3). */
  getMaxAttempts(): number {
    return this.maxAttemptsOverride ?? getMaxWakeAttempts();
  }

  protected holdWindowMs(): number {
    return this.retryHoldOverrideMs ?? getWakeRetryHoldMs();
  }

  /**
   * Track a wake fire BEFORE (or at) delivery so its turn outcome can be
   * resolved. `attempt` 0 = original fire; the redelivery path re-tracks with
   * the drained attempt number. Re-tracking the same timer id refreshes the
   * outcome window (the newest delivery is the one whose outcome matters).
   *
   * `continueHold` marks an attempt-0 re-track that continues the SAME fire's
   * delivery chain (the parked handoff in deliverParkedBusyFire) instead of
   * starting a newer fire's. Only a chain continuation keeps a busy-deferred
   * predecessor's hold origin; a numbered re-track (attempt >= 1) is one by
   * construction, since the ladder redelivers the fire that armed it.
   */
  trackWake(timer: ScheduledTimer, attempt = 0, options?: { continueHold?: boolean }): void {
    // A newer delivery of the same timer supersedes any pending redelivery of
    // an older instance (recurring overlap): letting it fire alongside the
    // newer delivery duplicates the reason content. Safe for the redelivery
    // path itself — it re-tracks only after its retry was popped from the
    // list by drainDue.
    this.cancelPendingRetries(timer.id);
    // A fresh fire of a previously-cancelled id re-arms its own chain.
    this.retired.delete(timer.id);
    // A re-track of a busy-deferred delivery keeps the original hold start —
    // the late-delivery text must state the WHOLE held window, not just the
    // last ladder rung. Only a chain continuation keeps it: a NEWER fire of
    // the same id (a recurring cadence) supersedes the parked predecessor and
    // starts its own hold origin, so its late-delivery text reports its own
    // hold and not the predecessor chain's.
    const prev = this.outstanding.get(timer.id);
    const continuesChain = attempt >= 1 || options?.continueHold === true;
    const heldSince = continuesChain && prev?.busyDeferred ? prev.heldSince : undefined;
    this.outstanding.set(timer.id, { timer, attempt, sentAt: this.now(), heldSince });
    this.stats.tracked++;
  }

  /**
   * Record the outcome of the run that just ended. Called from agent_end.
   * A retryable errorMessage (transport/timeout/5xx — pi-core
   * auto-retries inside the SAME run) starts a hold window that defers the
   * outcome-timeout arming in drainUntil the retry cycle resolves; the hold
   * is refreshed on every retryable failure so a long multi-attempt cycle
   * stays covered. Non-retryable failures (auth/quota) arm at settle
   * immediately, as before.
   */
  onAgentEnd(failed: boolean, errorMessage?: string, landedTimerIds?: ReadonlySet<string>): void {
    this.lastRunFailed = failed;
    // Accumulate across the run's agent_end events: pi-core emits one per
    // loop (main run + every continuation), each carrying only its own
    // messages — the settled landed set is their union. Consumed and cleared
    // at settle.
    if (landedTimerIds) {
      this.landedTimerIds ??= new Set();
      for (const id of landedTimerIds) this.landedTimerIds.add(id);
    }
    if (failed && isRetryableWakeError(errorMessage)) {
      this.retryHoldUntil = this.now() + this.holdWindowMs();
    }
  }

  /**
   * Resolve outstanding wakes at the settle boundary (agent_settled — fired
   * after retries/compaction/continuations are done, even for failed runs).
   * A failed run re-arms every outstanding wake; anything else (success or
   * user abort) counts as delivered. Idempotent: a second call with no
   * outstanding wakes is a no-op, so multiple settle listeners cannot
   * double-schedule.
   *
   * A SUCCESSFUL wake turn also clears the pending retry chain for its
   * timer id. Without this, the outcome-timeout path (drainDue) can arm a
   * retry for a fire whose turn is merely LONG (>60s), the turn then settles
   * successfully, the armed retry still fires, and the chain re-delivers a
   * fire whose failure no longer exists — burning the retry cap on
   * duplicates. Only genuinely-failed fires keep retrying to the cap.
   */
  onAgentSettled(): void {
    const failed = this.lastRunFailed === true;
    const landed = this.landedTimerIds;
    this.lastRunFailed = null;
    this.landedTimerIds = null;
    // The settle fires after pi-core's retry loop is done (it lives in
    // _runAgentPrompt's finally) — the outcome is final, any hold is void.
    this.retryHoldUntil = null;
    const now = this.now();
    for (const [id, w] of this.outstanding) {
      if (w.busyDeferred) {
        // No turn ran for this wake (send deferred: session busy at send
        // time). This settle belongs to an unrelated run — it must neither
        // resolve the wake as delivered nor clear its armed retry, and the
        // entry is KEPT: the pending busy rung, or the parked late delivery,
        // owns its liveness past this settle.
        continue;
      }
      if (failed && !landed?.has(w.timer.id)) {
        this.scheduleRetry(w.timer, w.attempt + 1, now);
      } else {
        this.stats.succeeded++;
        this.timeoutCounts.delete(w.timer.id);
        this.cancelPendingRetries(w.timer.id);
        try {
          this.wakeObserver?.onWakeDelivered?.(w.timer);
        } catch {
          // alerting must never break outcome resolution
        }
        try {
          // The wake path is the layer that knows a TURN completed cleanly —
          // an internal LLM call cannot distinguish itself — so the breaker's
          // clean-turn reset lives here, not in the raw success counter.
          this.wakeObserver?.onCleanTurn?.();
        } catch {
          // a throwing observer must never break settlement
        }
      }
      this.outstanding.delete(id);
    }
  }

  /**
   * Arm a redelivery for a wake whose SEND was deferred: the session was
   * busy at send time (ctx.signal undefined while ctx.isIdle() is false —
   * compaction / run bookkeeping; a raw triggerTurn there would start a
   * competing agent run). Rides the same bounded backoff ladder and cap as
   * failed-turn redeliveries; the redelivery text says "held while the
   * session was busy" instead of claiming a failed turn. The outstanding
   * entry is marked busy-deferred so a settle of an unrelated run that
   * overlaps the deferral window cannot resolve the wake as delivered.
   *
   * When the ladder is spent the fire is PARKED, never dropped: nothing
   * failed, so the exhausted path (and the watchdog's undelivered page) does
   * not apply. drainParkedBusy() then hands it to one late delivery once the
   * session is idle, with the full hold duration in the text.
   */
  deferBusyWake(timer: ScheduledTimer, attempt: number): void {
    const now = this.now();
    const w = this.outstanding.get(timer.id);
    if (w) {
      w.busyDeferred = true;
      if (w.heldSince === undefined) w.heldSince = now;
    }
    if (attempt + 1 > this.getMaxAttempts()) {
      this.parkBusyFire(timer, w, attempt, now);
      return;
    }
    const armed = this.scheduleRetry(timer, attempt + 1, now, "busy");
    if (armed && w) {
      // The deferral armed the ladder itself: mark the entry so the outcome
      // window neither re-arms it (which would only push the redelivery
      // back out) nor feeds the repeated-timeout stall signal. The ladder
      // drains at its own backoff; the wake resolves delivered when its
      // eventual turn settles.
      w.timedOut = true;
    }
  }

  /** Park a busy-held fire whose bounded ladder is spent. The fire is NOT
   *  dropped and NOT counted as exhausted: it waits for one late delivery at
   *  the next idle drain. An untracked deferral (a wiring defect — every wake
   *  path tracks before sending) is parked on a fresh entry so a held wake
   *  can never be lost here. */
  protected parkBusyFire(
    timer: ScheduledTimer,
    w: OutstandingWake | undefined,
    attempt: number,
    now: number,
  ): void {
    if (w) {
      w.parkedBusy = true;
      w.timedOut = true;
    } else {
      this.outstanding.set(timer.id, {
        timer,
        attempt,
        sentAt: now,
        busyDeferred: true,
        heldSince: now,
        parkedBusy: true,
        timedOut: true,
      });
      log.warn(`[timer] busy deferral for an untracked fire — parked it directly: ${timer.id}`);
    }
    this.timeoutCounts.delete(timer.id);
    this.stats.heldBusy++;
    log.info(
      `[timer] wake fire held while the session was busy — ` +
        `${this.getMaxAttempts()} attempt(s) spent, parked for one late delivery: ${timer.id}`,
    );
  }

  /** Drop pending redeliveries for a timer id (success clears the chain). */
  private cancelPendingRetries(timerId: string): void {
    const before = this.retries.length;
    this.retries = this.retries.filter((r) => r.timer.id !== timerId);
    if (this.retries.length < before) {
      log.info(
        `[timer] wake turn succeeded — cleared ${before - this.retries.length} pending retry(ies) for ${timerId}`,
      );
    }
  }

  /**
   * Arm (or replace) the pending redelivery for a fire. Replace-by-id —
   * the outcome-timeout path may already have armed a retry while the failed
   * turn was still running; a genuine settle-failure must escalate that entry
   * in place, never stack a second redelivery for the same fire.
   * Returns true if armed, false if the bound is exhausted.
   */
  protected scheduleRetry(
    timer: ScheduledTimer,
    attempt: number,
    now: number,
    cause: WakeRetryCause = "failed",
  ): boolean {
    const maxAttempts = this.getMaxAttempts();
    if (attempt > maxAttempts) {
      this.stats.exhausted++;
      this.timeoutCounts.delete(timer.id);
      this.exhaustedFires.push(timer);
      log.error(
        `[timer] wake fire permanently undelivered after ${maxAttempts} redeliveries: ` +
          `${timer.id} (${timer.reason})`,
      );
      return false;
    }
    const backoff = WAKE_RETRY_BACKOFF_MS[Math.min(attempt - 1, WAKE_RETRY_BACKOFF_MS.length - 1)];
    this.retries = this.retries.filter((r) => r.timer.id !== timer.id);
    this.retries.push({ timer, attempt, nextAttemptAt: now + backoff, cause });
    log.info(
      `[timer] wake fire undelivered (attempt ${attempt}/${maxAttempts}, ${cause}) — retry in ${backoff}ms: ${timer.id}`,
    );
    return true;
  }
}
