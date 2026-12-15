/**
 * Wake-retry queue: drain, read-only queries, cancel retirement and the
 * process-wide wakeRetryQueue singleton.
 *
 * WakeRetryQueue extends WakeRetryQueueCore (./wake-retry-queue-core.ts) with
 * the tick-drain methods (drainParkedBusy, drainDue), recovered-fire parking
 * (deferRecoveredFire/takeRecoveredFires), query accessors, retireTimer/
 * retireTimersWhere, getStats and resetForTests. Every module that needs the
 * shared queue imports wakeRetryQueue from here; the entry re-exports it.
 */

import type { ScheduledTimer } from "../../../lib/events/timer-types.js";
import { createLogger } from "../../../lib/core/logger.js";
import { WakeRetryQueueCore } from "./wake-retry-queue-core.js";
import {
  WAKE_OUTCOME_TIMEOUT_MS,
  type DueRetry,
  type ParkedBusyDelivery,
  type RecoveredFire,
  type RetryEntry,
  type WakeRetryStats,
} from "./wake-retry-types.js";

const log = createLogger("timer-wake-retry");

export class WakeRetryQueue extends WakeRetryQueueCore {
  /**
   * Hand off parked busy-held fires that can be delivered now: the session is
   * not positively busy (an active run / pre-flight / compaction keeps them
   * parked — the send's own onBusy hook would only hold the fire again, so
   * waiting keeps this to one handoff per settle rather than one attempt per
   * poll tick). Each handed-off fire is marked in-flight so a concurrent tick
   * cannot hand it off twice; the caller re-tracks it (trackWake) and a send
   * that is deferred again is held again — one fresh rung, then a re-park once
   * the cap is hit again.
   */
  drainParkedBusy(): ParkedBusyDelivery[] {
    if (this.isFireTurnRunning()) return [];
    const now = this.now();
    const out: ParkedBusyDelivery[] = [];
    for (const [, w] of this.outstanding) {
      if (!w.parkedBusy || w.parkedDelivering) continue;
      w.parkedDelivering = true;
      out.push({ timer: w.timer, heldMs: Math.max(0, now - (w.heldSince ?? w.sentAt)) });
    }
    return out;
  }

  /** Forget a parked busy-held fire without a late delivery — its content was
   *  shown non-waking (terminal-error breaker) or the caller withdrew it. */
  forgetParkedBusy(timerId: string): void {
    if (this.outstanding.get(timerId)?.parkedBusy) this.outstanding.delete(timerId);
  }

  /**
   * Called on every poll tick / TOOL_EXECUTION_END / TURN_END (the same
   * ticks that fire expired timers). First re-arms outstanding wakes that
   * never got an outcome (timeout fallback), then returns retries whose
   * backoff has elapsed. The CALLER performs the redelivery (deferred via
   * setTimeout(0), like every fire-path send) and re-tracks the outcome via
   * trackWake(timer, attempt).
   */
  drainDue(): DueRetry[] {
    const now = this.now();
    // A retryable failure may still be inside pi-core's auto-retry
    // cycle — the run's final outcome is undecided, so the outcome timeout
    // must NOT arm a mid-cycle redelivery (the flood source). After the hold
    // expires the normal timeout math applies (bounded re-check); a settle
    // in the meantime clears the hold entirely.
    const holdActive = this.retryHoldUntil !== null && now < this.retryHoldUntil;
    // Long-run grace: an outcome window that elapses while a run is active
    // for a wake whose send was NOT busy-deferred is a merely-long turn, not
    // a lost send. Do not arm (and do not count it toward the repeated-
    // timeout stall signal): the run's own settle resolves the wake. The
    // 240s window keeps its job for the send that never started a turn
    // (pre-flight abort — no run is active then, so the timeout arms with
    // the honest "timeout" cause and the recovery path survives).
    const runActive = !holdActive && this.isFireTurnRunning();
    for (const [id, w] of this.outstanding) {
      if (w.timedOut) continue; // A retry is already armed for this delivery
      if (holdActive) continue;
      if (runActive && !w.busyDeferred) continue; // long-run grace
      if (now - w.sentAt < WAKE_OUTCOME_TIMEOUT_MS) continue;
      this.stats.timedOut++;
      const timeouts = (this.timeoutCounts.get(id) ?? 0) + 1;
      this.timeoutCounts.set(id, timeouts);
      log.warn(
        `[timer] wake outcome timeout (${WAKE_OUTCOME_TIMEOUT_MS}ms, #${timeouts} for this fire) for ${id} — re-arming for retry`,
      );
      try {
        this.wakeObserver?.onOutcomeTimeout?.(w.timer, timeouts);
      } catch {
        // alerting must never break the retry arming
      }
      const armed = this.scheduleRetry(
        w.timer,
        w.attempt + 1,
        now,
        w.busyDeferred ? "busy" : "timeout",
      );
      if (armed) {
        // Keep the entry (marked) so the eventual settle of this
        // delivery — success OR failure — still resolves it. Deleting here
        //  orphaned the chain: the later successful settle found
        // an empty outstanding map and the armed retry kept firing.
        w.timedOut = true;
      } else {
        // Exhausted (pre-flight-abort chain): nothing left to resolve.
        this.outstanding.delete(id);
      }
    }
    const due: DueRetry[] = [];
    const remaining: RetryEntry[] = [];
    for (const r of this.retries) {
      if (r.nextAttemptAt <= now) {
        due.push({ timer: r.timer, attempt: r.attempt, cause: r.cause });
      } else {
        remaining.push(r);
      }
    }
    this.retries = remaining;
    return due;
  }

  /** Fires dropped after exceeding the redelivery bound (for a final notice). */
  takeExhausted(): ScheduledTimer[] {
    const out = this.exhaustedFires;
    this.exhaustedFires = [];
    return out;
  }

  /** Park a recovered persisted fire for post-settle delivery (fix 3). */
  deferRecoveredFire(fire: RecoveredFire): void {
    this.deferredRecovered.push(fire);
  }

  /** Drain parked recovered fires (one-shot; re-park on delivery failure). */
  takeRecoveredFires(): RecoveredFire[] {
    const out = this.deferredRecovered;
    this.deferredRecovered = [];
    return out;
  }

  deferredRecoveredCount(): number {
    return this.deferredRecovered.length;
  }

  outstandingCount(): number {
    return this.outstanding.size;
  }

  /**
   * Whether any OUTSTANDING wake is a redelivery
   * (attempt >= 1 — re-tracked via trackWake(timer, attempt) by the
   * redelivery path). While true, a wake fire re-delivered after a failed
   * turn is in flight and its outcome has not settled. Read-only query —
   * NO redelivery behavior change (redelivery logic itself is out of scope
   * for callers of this accessor).
   *
   * Precision note: if the wake-gate rewrote the retry into a queued steer
   * inside an active run, this stays true until that run settles, so one
   * unrelated mid-run judge opportunity may be skipped. A skipped judge is
   * merely delayed (next non-redelivery turn judges); a false FAIL audit of
   * a fragment turn is the failure mode this gate exists to prevent.
   */
  hasOutstandingRedelivery(): boolean {
    for (const w of this.outstanding.values()) {
      if (w.attempt >= 1) return true;
    }
    return false;
  }

  pendingRetryCount(): number {
    return this.retries.length;
  }

  /**
   * Retire a cancelled timer's fire: drop its outstanding wake (if any), its
   * armed ladder, any parked recovered fire for the id, and the repeated-
   * timeout bookkeeping. Marks the id retired so an in-flight send is
   * suppressed (see `retired`). Called from cancelTimer — including when the
   * timer is no longer in the manager map (a fired one-shot is deleted from
   * it at expiry, but its wake ladder may still be armed; the cancel must
   * reach it). Retirement is a WITHDRAWAL, not a delivery: stats.succeeded
   * stays untouched.
   */
  retireTimer(timerId: string): void {
    const hadOutstanding = this.outstanding.delete(timerId);
    const retriesBefore = this.retries.length;
    this.retries = this.retries.filter((r) => r.timer.id !== timerId);
    const droppedRetries = retriesBefore - this.retries.length;
    const recoveredBefore = this.deferredRecovered.length;
    this.deferredRecovered = this.deferredRecovered.filter((f) => f.id !== timerId);
    const droppedRecovered = recoveredBefore - this.deferredRecovered.length;
    this.timeoutCounts.delete(timerId);
    this.retired.add(timerId);
    if (hadOutstanding || droppedRetries > 0 || droppedRecovered > 0) {
      log.info(
        `[timer] timer cancelled — retired its fire ` +
          `(outstanding wake: ${hadOutstanding ? "cleared" : "none"}, ` +
          `pending retries: ${droppedRetries}, parked recovered fires: ${droppedRecovered}): ${timerId}`,
      );
    }
  }

  /**
   * Retire every fire matching the predicate (tag/session-scoped cancels).
   * Walks the queue's own records — the outstanding wakes, the armed
   * ladders, and the parked recovered fires — so it also reaches fires that
   * already left the manager map (fired one-shots; delete-on-detection).
   * Returns the retired timer ids.
   */
  retireTimersWhere(predicate: (t: ScheduledTimer) => boolean): string[] {
    const ids = new Set<string>();
    for (const [, w] of this.outstanding) if (predicate(w.timer)) ids.add(w.timer.id);
    for (const r of this.retries) if (predicate(r.timer)) ids.add(r.timer.id);
    for (const f of this.deferredRecovered) {
      if (f.wake && f.sessionId) {
        const asTimer: ScheduledTimer = {
          id: f.id,
          sessionId: f.sessionId,
          firesAt: f.firesAt ?? 0,
          reason: f.reason,
          tag: f.tag,
          createdAt: f.createdAt ?? 0,
          wake: true,
        };
        if (predicate(asTimer)) ids.add(f.id);
      }
    }
    const out = [...ids];
    for (const id of out) this.retireTimer(id);
    return out;
  }

  /** Whether the id is retired (cancel guard for in-flight sends). */
  isRetired(timerId: string): boolean {
    return this.retired.has(timerId);
  }

  /** Whether any live wake state exists for the id (outstanding wake, armed
   *  ladder, parked recovered fire). Read BEFORE a cancel so the caller can
   *  distinguish "nothing to cancel" from "the fire already left the timer
   *  map but its ladder was retired". */
  hasWakeFireState(timerId: string): boolean {
    if (this.outstanding.has(timerId)) return true;
    if (this.retries.some((r) => r.timer.id === timerId)) return true;
    return this.deferredRecovered.some((f) => f.id === timerId);
  }

  getStats(): WakeRetryStats {
    return { ...this.stats };
  }

  /** Reset all state. Test helper (process-lifetime singleton). */
  resetForTests(): void {
    this.outstanding.clear();
    this.retries = [];
    this.exhaustedFires = [];
    this.deferredRecovered = [];
    this.lastRunFailed = null;
    this.landedTimerIds = null;
    this.retryHoldUntil = null;
    this.retryHoldOverrideMs = null;
    this.maxAttemptsOverride = null;
    this.timeoutCounts.clear();
    this.retired.clear();
    // setWakeObserver wiring deliberately survives: it is production wiring,
    // not per-test outcome state (the timer extension sets it once at load).
    // The active-run predicate survives the same way.
    this.stats = { tracked: 0, succeeded: 0, timedOut: 0, exhausted: 0, heldBusy: 0 };
  }
}

/** The process-wide queue (single pi session per process). */
export const wakeRetryQueue = new WakeRetryQueue();
