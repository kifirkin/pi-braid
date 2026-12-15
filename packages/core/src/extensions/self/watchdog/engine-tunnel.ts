/**
 * Watchdog tunnel-down condition: state, gate, and escalation.
 *
 * Owns the tunnel status/failure sink, the shared threshold plus milestone
 * gate that both the detect pass and the push subscription route through,
 * the escalation text, and the push-event handler that seeds state and emits
 * the recovery whisper. One tracker is created per engine instance.
 */

import type {
  ConditionSink,
  TunnelTransitionEvent,
  WatchdogConfig,
  WatchdogEngineDeps,
} from "./engine-types.js";

export interface TunnelTrackerHooks {
  fireEscalation: (text: string, tg: string) => void;
  budgetAllows: (sink: ConditionSink, milestone: number) => boolean;
  crossedRewarnMilestone: (n: number, lastMilestone: number) => number | undefined;
  cooldownMs: number;
  scheduleNextCheck: () => void;
}

export interface TunnelTracker {
  tunnel: ConditionSink & {
    status: "up" | "down" | "unknown";
    failures: number;
    lastMessageEnvelope?: string;
  };
  evaluateTunnel(): void;
  escalateTunnelDownGated(): void;
  handleTunnelEvent(event: TunnelTransitionEvent): void;
}

export function createTunnelTracker(
  config: WatchdogConfig,
  deps: WatchdogEngineDeps,
  hooks: TunnelTrackerHooks,
): TunnelTracker {
  const { now, quietWhisper, getTunnelStatus } = deps;
  const { fireEscalation, budgetAllows, crossedRewarnMilestone, cooldownMs, scheduleNextCheck } =
    hooks;

  const tunnel: ConditionSink & {
    status: "up" | "down" | "unknown";
    failures: number;
    lastMessageEnvelope?: string;
  } = {
    open: false,
    lastEscalatedAt: Number.NEGATIVE_INFINITY,
    lastMilestone: 0,
    escalations: 0,
    status: "unknown",
    failures: 0,
  };

  /**
   * Shared tunnel-down escalation gate — both the scheduled detect pass
   * (evaluateTunnel) and the tunnel push subscription route through here so
   * the milestone throttle cannot be bypassed by either path. Assumes
   * tunnel.status / tunnel.failures already reflect current state.
   */
  function escalateTunnelDownGated(): void {
    if (!tunnel.open) {
      // Threshold crossing: the first escalation for an open condition
      // always fires when the budget allows (first bark = wake-up feature).
      if (!budgetAllows(tunnel, 0)) return;
      tunnel.open = true;
      tunnel.lastMilestone = 0;
      escalateTunnelDown();
      tunnel.escalations++;
      tunnel.lastEscalatedAt = now();
      return;
    }
    // Continuously open: sparse milestone re-warn, with the normal cooldown
    // kept as a second gate (strictly-fewer barks, never more).
    if (now() - tunnel.lastEscalatedAt < cooldownMs) return;
    const m = crossedRewarnMilestone(tunnel.failures, tunnel.lastMilestone);
    if (m === undefined) return;
    if (!budgetAllows(tunnel, m)) return;
    escalateTunnelDown();
    tunnel.escalations++;
    tunnel.lastEscalatedAt = now();
    tunnel.lastMilestone = m;
  }

  function escalateTunnelDown(): void {
    const n = tunnel.failures;
    fireEscalation(
      tunnel.lastMessageEnvelope ??
        `Watchdog: telegram tunnel DOWN (${n} consecutive getUpdates failures). The remote canary is ` +
          `offline — diagnose the tunnel/poller before relying on remote operations.`,
      `[watchdog] tg tunnel down (${n} fetch failures)`,
    );
  }

  function evaluateTunnel(): void {
    // Snapshot-driven seatbelt: covers a down event emitted before we
    // subscribed (the hub preserves the latest status; the push handler emits
    // the primary escalation, this keeps a missed transition from wedging).
    const snap = getTunnelStatus?.();
    if (snap) {
      tunnel.status = snap.status;
      tunnel.failures = snap.failures;
    }
    const down = tunnel.status === "down" && tunnel.failures >= config.tunnelFailures;
    if (down) {
      escalateTunnelDownGated();
    } else if (tunnel.open) {
      // Genuine up transition = explicit success: full re-arm.
      tunnel.open = false;
      tunnel.lastMilestone = 0; // re-arm the ladder for the next outage
    }
  }

  function handleTunnelEvent(event: TunnelTransitionEvent): void {
    // The push handler both seeds state and escalates/reports recovery.
    tunnel.status = event.status;
    tunnel.failures = event.failures;
    if (event.status === "down") {
      if (event.message) tunnel.lastMessageEnvelope = event.message;
      if (event.failures >= config.tunnelFailures) {
        const wasOpen = tunnel.open;
        escalateTunnelDownGated();
        // Fast recheck while the issue is open (design: soft backoff).
        if (!wasOpen) scheduleNextCheck();
      }
    } else {
      // Tunnel recovered: close + one quiet recovery whisper.
      // Genuine up event = explicit success: full ladder re-arm.
      const wasOpen = tunnel.open;
      tunnel.open = false;
      tunnel.lastMilestone = 0; // re-arm the ladder for the next outage
      if (wasOpen) quietWhisper(event.message || "Telegram tunnel recovered.");
    }
  }

  return {
    tunnel,
    evaluateTunnel,
    escalateTunnelDownGated,
    handleTunnelEvent,
  };
}
