/**
 * The autonomous watcher's planner: the reconnect flow bound to one settings
 * snapshot and client, and the plan for one watcher step (stand-down reasons
 * first, then the frame the probe and toggle are bound to).
 *
 * Split out of index.ts; the factory takes the entry point's live settings
 * reader, the client selection rule and the shared probe/reconnect seam.
 */

import {
  operableClient,
  probeClient,
  probeRefusal,
  toggleRefusal,
  type OperableClient,
  type TunnelClientAdapter,
} from "./clients.js";
import { probeOptions } from "./resolution.js";
import type { NetworkMonitorSettings } from "./settings.js";
import {
  describeToggle,
  probeTunnel,
  reconnectTunnel,
  type ExecFn,
  type ReconnectOptions,
  type ReconnectOutcome,
  type SleepFn,
  type WatchFrame,
  type WatchPlan,
} from "./tunnel.js";

export interface WatchPlanDeps {
  settingsNow: () => NetworkMonitorSettings;
  pickAdapter: (
    requested: string | undefined,
    s: NetworkMonitorSettings,
  ) => TunnelClientAdapter | string;
  reconnectOptions: (
    s: NetworkMonitorSettings,
    c: OperableClient,
  ) => ReconnectOptions | null;
  info: (msg: string) => void;
  debug: (msg: string) => void;
  execDeps: { exec: ExecFn; sleep: SleepFn };
}

/** Build the watcher planner bound to one extension load. */
export function createWatchPlan(deps: WatchPlanDeps): () => WatchPlan {
  const { settingsNow, pickAdapter, reconnectOptions, info, debug, execDeps } =
    deps;

  /** The reconnect flow bound to one settings snapshot and client. */
  function reconnectBound(
    s: NetworkMonitorSettings,
    client: OperableClient,
  ): () => Promise<ReconnectOutcome> {
    return async () => {
      info(
        `[network-monitor] watcher: reconnect flow starting (${client.id}, ${describeToggle(client.toggle)})`,
      );
      const reconnectOpts = reconnectOptions(s, client);
      if (reconnectOpts === null) {
        return {
          ok: false,
          attempts: 0,
          final: null,
          reason:
            "reconnect lock path is underivable (BRAID_HOME unset and no absolute home)",
        };
      }
      return reconnectTunnel(reconnectOpts, execDeps);
    };
  }

  /**
   * Plan one watcher step from a single settings snapshot: the stand-down
   * reasons first, then the frame the probe and toggle are bound to.
   */
  const watchPlan = (): WatchPlan => {
    const s = settingsNow();
    const standDown = !s.enabled
      ? "disabled in settings (braid.contrib.networkMonitor: false)"
      : !s.autoWatch
        ? "autoWatch is off in settings"
        : null;
    if (standDown !== null) {
      return { standDown, probeIntervalMs: s.probeIntervalMs };
    }
    const picked = pickAdapter(undefined, s);
    if (typeof picked === "string") {
      return { standDown: picked, probeIntervalMs: s.probeIntervalMs };
    }
    const client = probeClient(picked);
    if (client === null) {
      return {
        standDown:
          probeRefusal(picked) ?? `Client "${picked.id}" cannot be probed.`,
        probeIntervalMs: s.probeIntervalMs,
      };
    }
    const frame: WatchFrame = {
      probeIntervalMs: s.probeIntervalMs,
      settings: {
        autoReconnect: s.autoReconnect,
        maxAttemptsPerOutage: s.maxAttemptsPerOutage,
        reconnectCooldownMs: s.reconnectCooldownMs,
        outageThreshold: s.outageThreshold,
      },
      probe: async () => {
        const r = await probeTunnel(probeOptions(s, client), execDeps);
        debug(`[network-monitor] watcher probe (${client.id}): ${r.detail}`);
        return r;
      },
    };
    // A probe-only client still watches: it can confirm an outage and report
    // it, but it has no toggle mechanism to drive, so the frame carries the
    // refusal instead of a reconnect flow.
    const operable = operableClient(picked);
    if (operable === null) {
      frame.toggleRefusal =
        toggleRefusal(picked) ??
        `Client "${picked.id}" has no toggle mechanism on this host.`;
    } else {
      frame.reconnect = reconnectBound(s, operable);
    }
    return frame;
  };

  return watchPlan;
}
