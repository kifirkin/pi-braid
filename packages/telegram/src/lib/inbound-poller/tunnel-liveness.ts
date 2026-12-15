/**
 * Tunnel liveness tracker and its whisper bodies (watchdog canary).
 *
 * The poller owns the consecutive getUpdates failure counter; this module owns
 * the counter's state machine and the two transition bodies it emits.
 */

import type { WatchdogTunnelStatusEvent } from "./types.js";

/** Format the tunnel-down whisper body (watchdog canary). */
export function formatTunnelDownMessage(
  failures: number,
  lastError?: string,
): string {
  const err =
    lastError && lastError.trim() ? lastError.trim() : "unknown error";
  return (
    `Telegram tunnel DOWN: ${failures} consecutive getUpdates failures (${err}). ` +
    `The remote canary is offline — diagnose the tunnel/poller before relying on remote operations.`
  );
}

/** Format the tunnel recovery whisper body (watchdog canary). */
export function formatTunnelRecoveryMessage(priorFailures: number): string {
  return (
    `Telegram tunnel recovered after ${priorFailures} consecutive getUpdates failure` +
    `${priorFailures === 1 ? "" : "s"} — the remote channel is back online.`
  );
}

export interface TunnelLivenessOptions {
  /** Consecutive getUpdates failures that trip the tunnel-down event. */
  threshold: number;
  /** Called on each tunnel liveness transition (down at the threshold, up on recovery). */
  onTunnelStatusChange?: (event: WatchdogTunnelStatusEvent) => void;
}

export interface TunnelLiveness {
  /** Tunnel liveness proven up: reset the counter; emit "up" when a down state was open. */
  markUp(): void;
  /** Record one failed liveness probe; trips "down" once the threshold is reached. */
  recordFailure(lastError: string | undefined): void;
  /** Current tunnel liveness: "unknown" before any poll attempt. */
  getStatus(): { status: "up" | "down" | "unknown"; failures: number };
}

export function createTunnelLiveness(
  options: TunnelLivenessOptions,
): TunnelLiveness {
  const { threshold, onTunnelStatusChange } = options;
  // Tunnel liveness: consecutive getUpdates failure counter independent of the
  // 5-min log throttle (it counts EVERY consecutive failure, reset on success).
  // tunnelDown flips once the counter crosses the threshold and flips back on
  // the first success — the down/up transition fires onTunnelStatusChange.
  let tunnelProbed = false;
  let consecutiveTunnelFailures = 0;
  let tunnelDown = false;
  let lastTunnelError: string | undefined;

  function emitTunnelStatus(
    status: "down" | "up",
    failures: number,
    lastError: string | undefined,
    message: string,
  ): void {
    // Last-writer-wins: the poller is the ONE emitter of tunnel transitions.
    tunnelProbed = true;
    onTunnelStatusChange?.({ status, failures, lastError, message });
  }

  /**
   * Tunnel liveness proven up: reset the failure counter and emit exactly one
   * "up" recovery event when a down state was open (one event per outage).
   * Shared by the successful-poll path and the getMe-liveness path so both
   * recovery sources emit identically.
   */
  function markTunnelUp(): void {
    if (tunnelDown) {
      const priorFailures = consecutiveTunnelFailures;
      const lastErrorSnapshot = lastTunnelError;
      tunnelDown = false;
      consecutiveTunnelFailures = 0;
      lastTunnelError = undefined;
      emitTunnelStatus(
        "up",
        0,
        lastErrorSnapshot,
        formatTunnelRecoveryMessage(priorFailures),
      );
    } else {
      consecutiveTunnelFailures = 0;
      tunnelProbed = true;
    }
  }

  return {
    markUp: markTunnelUp,
    recordFailure(lastError) {
      consecutiveTunnelFailures++;
      if (lastError !== undefined) lastTunnelError = String(lastError);
      if (!tunnelDown && consecutiveTunnelFailures >= threshold) {
        tunnelDown = true;
        emitTunnelStatus(
          "down",
          consecutiveTunnelFailures,
          lastTunnelError,
          formatTunnelDownMessage(consecutiveTunnelFailures, lastTunnelError),
        );
      } else {
        tunnelProbed = true;
      }
    },
    getStatus() {
      if (!tunnelProbed) return { status: "unknown", failures: 0 };
      return tunnelDown
        ? { status: "down", failures: consecutiveTunnelFailures }
        : { status: "up", failures: 0 };
    },
  };
}
