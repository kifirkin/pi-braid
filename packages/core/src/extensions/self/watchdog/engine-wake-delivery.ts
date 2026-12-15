/**
 * Watchdog wake-delivery condition: the timer-to-watchdog dead-wake feed.
 *
 * Owns the wake-delivery episode latch and the three fact sinks the timer's
 * wake-retry queue forwards through the global-state seam: repeated outcome
 * timeouts, an exhausted drop, and a delivered settle that closes the episode
 * with one recovery line. Event-driven: the retry queue's own drain ticks are
 * the detection cadence, so no detect-pass polling is needed.
 */

import type { WatchdogEngineDeps } from "./engine-types.js";

export interface WakeDeliveryTrackerHooks {
  isEnabled: () => boolean;
  fireEscalation: (text: string, tg: string) => void;
}

export interface WakeDeliveryTracker {
  wakeDelivery: { open: boolean };
  recordWakeOutcomeTimeout(timerId: string, reason: string, timeouts: number): void;
  recordWakeUndelivered(timerId: string, reason: string, attempts: number): void;
  recordWakeDelivered(timerId: string): void;
}

export function createWakeDeliveryTracker(
  deps: WatchdogEngineDeps,
  hooks: WakeDeliveryTrackerHooks,
): WakeDeliveryTracker {
  const { quietWhisper, tgSignal } = deps;
  const { isEnabled, fireEscalation } = hooks;

  /**
   * Wake-delivery episode (fed by the timer's wake-retry queue via the
   * global-state feed seam — see WATCHDOG_WAKE_DELIVERY_FEED_KEY). Event-
   * driven: the retry queue's own drain ticks are the detection cadence, so
   * this condition needs no detect-pass polling. Dedupe is the episode latch:
   * the FIRST threshold event (repeated outcome timeouts for one fire, or an
   * exhausted drop — whichever comes first) opens the episode and barks once;
   * every later event of the same dead-delivery episode is absorbed. Recovery
   * (a tracked wake settling delivered) closes it with one quiet line.
   */
  const wakeDelivery = { open: false };

  /** Bounded timer-reason rendering for the wake-delivery bark text. */
  function boundReason(reason: string): string {
    return reason.length > 120 ? `${reason.slice(0, 117)}…` : reason;
  }

  // Wake-delivery feed (timer → watchdog)

  /** Repeated outcome timeouts for one fire: the loop is not settling wake
   *  turns. The queue only arms (and forwards) an outcome timeout when NO
   *  agent run is active for the fire — a merely-long run never reaches
   *  here (drainDue's long-run grace), and a wedged ACTIVE run pages via
   *  turn-stall instead. What reaches this function is a dead delivery:
   *  consecutive windows with no settle and no run. One bark per episode;
   *  later timeouts of the same episode are absorbed (a wedged loop must
   *  not page per retry). */
  function recordWakeOutcomeTimeout(timerId: string, reason: string, timeouts: number): void {
    if (!isEnabled() || wakeDelivery.open) return;
    wakeDelivery.open = true;
    fireEscalation(
      `Watchdog: wake delivery stalling — timer ${timerId} ("${boundReason(reason)}") has ` +
        `${timeouts} consecutive wake outcome timeouts with no turn settle and no agent run active. ` +
        `The wake send likely never started a turn (a pre-flight abort never settles wakes). ` +
        `Check for lost timer fires before relying on timer wakes.`,
      `[watchdog] timer wake not settling (${timeouts}× outcome timeout, no active run) — wake send lost?`,
    );
  }

  /** A fire dropped after exhausting its redelivery bound: the scheduled
   *  content is permanently lost. Barks only when it is the episode's first
   *  event — if outcome timeouts already paged, the episode stays one bark. */
  function recordWakeUndelivered(timerId: string, reason: string, attempts: number): void {
    if (!isEnabled() || wakeDelivery.open) return;
    wakeDelivery.open = true;
    fireEscalation(
      `Watchdog: wake delivery died — timer ${timerId} ("${boundReason(reason)}") was permanently ` +
        `undelivered after ${attempts} redeliveries; the scheduled content never reached a turn. ` +
        `Check the agent loop / provider health before relying on timer wakes.`,
      `[watchdog] wake fire permanently undelivered after ${attempts} retries: ${boundReason(reason)}`,
    );
  }

  /** A tracked wake settled delivered — the loop runs again. Closes the
   *  episode with one recovery line. The tunnel recovery precedent only
   *  whispers because tg itself was down; here tg is the channel that WORKED
   *  (the wedge was the loop, not the tunnel), so the owner who got the tg
   *  bark also gets the tg all-clear. */
  function recordWakeDelivered(timerId: string): void {
    if (!isEnabled() || !wakeDelivery.open) return;
    wakeDelivery.open = false;
    quietWhisper(
      `Watchdog: wake delivery recovered — timer wakes are settling again (confirmed by timer ${timerId}).`,
    );
    try {
      tgSignal?.("[watchdog] wake delivery recovered — timer wakes settling again");
    } catch {
      // optional — never fatal
    }
  }

  return {
    wakeDelivery,
    recordWakeOutcomeTimeout,
    recordWakeUndelivered,
    recordWakeDelivered,
  };
}
