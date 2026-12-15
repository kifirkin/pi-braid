/**
 * Tunnel reconnect (rung 1): run the client's own toggle mechanism under
 * the cross-process lockfile, then poll until the probe URL answers.
 *
 * Split out of tunnel.ts; the entry re-exports every symbol named here.
 */

import { acquireLock } from "./lock.ts";
import type { ToggleMechanism } from "./clients.ts";
import {
  probeTunnel,
  togglePlan,
  type Deps,
  type ProbeOptions,
  type ProbeResult,
} from "./tunnel-probe.ts";

// Reconnect (rung 1: the client's own mechanism, no kill)

export interface ReconnectOptions extends ProbeOptions {
  /** Data-carried toggle mechanism: deep links or an NE-profile command. */
  toggle: ToggleMechanism;
  disconnectDelayMs: number;
  connectTimeoutMs: number;
  pollIntervalMs: number;
  /** Cross-process lockfile serializing concurrent reconnect cycles. */
  lockFile: string;
  /** Age after which a lock left by a dead process may be stolen. */
  lockTtlMs?: number;
}

export interface ReconnectOutcome {
  ok: boolean;
  attempts: number;
  final: ProbeResult | null;
  reason: string;
  /** Another process held the reconnect lock; nothing was toggled. */
  lockHeld?: boolean;
  /** The pre-toggle probe found the route up; the toggle cycle was skipped. */
  skipped?: boolean;
}

/**
 * Reconnect via the client's own toggle mechanism, then poll until the probe
 * URL answers (or the connect timeout elapses).
 *
 * - Probe before toggling: an up tunnel is never bounced.
 * - The toggle cycle runs under a cross-process lockfile, so concurrent pi
 *   processes serialize instead of double-toggling; a refused call reports
 *   `lock held` and toggles nothing.
 * - Success requires a reachable route. A profile that reports Connected
 *   while the route is still dead is a route-only drop, not a heal.
 */
export async function reconnectTunnel(
  opts: ReconnectOptions,
  deps: Deps,
): Promise<ReconnectOutcome> {
  const before = await probeTunnel(opts, deps);
  if (!before.down) {
    return {
      ok: true,
      attempts: 0,
      final: before,
      skipped: true,
      reason: "route already reachable - toggle skipped",
    };
  }

  const lock = acquireLock(opts.lockFile, { ttlMs: opts.lockTtlMs });
  if (!lock.acquired) {
    return {
      ok: false,
      attempts: 0,
      final: before,
      lockHeld: true,
      reason: `lock held: ${lock.reason}`,
    };
  }

  const toggle = togglePlan(opts.toggle);
  try {
    await deps.exec(toggle.disconnect.cmd, toggle.disconnect.args);
    await deps.sleep(opts.disconnectDelayMs);
    await deps.exec(toggle.connect.cmd, toggle.connect.args);

    const deadline = Date.now() + opts.connectTimeoutMs;
    let attempts = 0;
    let final: ProbeResult = before;

    while (Date.now() < deadline) {
      attempts += 1;
      final = await probeTunnel(opts, deps);
      if (!final.down) {
        return {
          ok: true,
          attempts,
          final,
          reason: `route reachable after ${attempts} probe(s)`,
        };
      }
      await deps.sleep(opts.pollIntervalMs);
    }

    return {
      ok: false,
      attempts,
      final,
      reason: final.routeOnlyDrop
        ? `route still unreachable after ${attempts} probe(s) (NE profile Connected)`
        : `not connected within ${opts.connectTimeoutMs}ms (${attempts} probe(s))`,
    };
  } finally {
    lock.release();
  }
}
