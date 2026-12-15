/**
 * The two network-monitor tool flows: `statusForClient` (probe and report) and
 * `reconnectForClient` (refusals, session cooldown, dry run, toggle and
 * verification), each shared by the general tool and its v2RayTun-pinned
 * alias.
 *
 * Split out of index.ts; the factory takes the entry point's live settings
 * reader, the resolvers from resolution.ts and the probe/reconnect seam.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getExtensionState } from "pi-braid/lib";
import {
  describeToggle,
  probeText,
  probeTunnel,
  reconnectTunnel,
  type ExecFn,
  type ReconnectOptions,
  type SleepFn,
} from "./tunnel.js";
import type { OperableClient, ProbeClient } from "./clients.js";
import {
  probeOptions,
  refusalResult,
  type Resolution,
  type ToolResult,
} from "./resolution.js";
import type { NetworkMonitorSettings } from "./settings.js";

// Reconnect cooldown (session-scoped, per client)

interface MonitorState {
  lastReconnectAt: Record<string, number>;
}

function createState(): MonitorState {
  return { lastReconnectAt: {} };
}

export interface ToolFlowDeps {
  settingsNow: () => NetworkMonitorSettings;
  resolveProbe: (
    requested: string | undefined,
    s: NetworkMonitorSettings,
  ) => Resolution<ProbeClient>;
  resolveToggle: (
    requested: string | undefined,
    s: NetworkMonitorSettings,
  ) => Resolution<OperableClient>;
  reconnectOptions: (
    s: NetworkMonitorSettings,
    c: OperableClient,
  ) => ReconnectOptions | null;
  info: (msg: string) => void;
  execDeps: { exec: ExecFn; sleep: SleepFn };
}

export interface ToolFlows {
  statusForClient: (requested: string) => Promise<ToolResult>;
  reconnectForClient: (
    requested: string,
    params: any,
    ctx: ExtensionContext,
  ) => Promise<ToolResult>;
}

/** Build the two tool flows bound to one extension load. */
export function createToolFlows(deps: ToolFlowDeps): ToolFlows {
  const {
    settingsNow,
    resolveProbe,
    resolveToggle,
    reconnectOptions,
    info,
    execDeps,
  } = deps;

  /** The status flow for one client id (shared by the tool and its alias). */
  async function statusForClient(requested: string): Promise<ToolResult> {
    const s = settingsNow();
    const resolved = resolveProbe(requested, s);
    if ("refusal" in resolved) {
      info(`[network-monitor] status refused: ${resolved.refusal}`);
      return refusalResult(
        resolved.refusal,
        resolved.adapter,
        resolved.capability,
      );
    }
    const client = resolved.client;
    const result = await probeTunnel(probeOptions(s, client), execDeps);
    info(`[network-monitor] status (${client.id}): ${result.detail}`);
    return {
      content: [{ type: "text" as const, text: probeText(result) }],
      details: {
        client: client.id,
        profile_status: result.profileStatus,
        profile_name: result.profileName,
        profiles: result.profiles.map((p) => ({
          name: p.name,
          status: p.status,
        })),
        profile_raw: result.profileRaw,
        reachability_code: result.reachabilityCode,
        reachable: result.reachable,
        app_alive: result.appAlive,
        extension_alive: result.extensionAlive,
        down: result.down,
        route_only_drop: result.routeOnlyDrop,
      },
    };
  }

  /** The reconnect flow for one client id (shared by the tool and its alias). */
  async function reconnectForClient(
    requested: string,
    params: any,
    ctx: ExtensionContext,
  ): Promise<ToolResult> {
    const dryRun = params?.dry_run === true;
    const force = params?.force === true;

    const s = settingsNow();
    const resolved = resolveToggle(requested, s);
    if ("refusal" in resolved) {
      info(`[network-monitor] reconnect refused: ${resolved.refusal}`);
      return refusalResult(
        resolved.refusal,
        resolved.adapter,
        resolved.capability,
      );
    }
    const client = resolved.client;

    if (!s.autoReconnect && !force) {
      return {
        content: [
          {
            type: "text" as const,
            text:
              "Reconnect refused: autoReconnect is disabled in settings " +
              "(braid.contrib.networkMonitor.autoReconnect: false). " +
              "Pass force: true to override, or check status with tunnel_status.",
          },
        ],
        details: { refused: true, reason: "autoReconnect disabled" },
      };
    }

    const state = getExtensionState(ctx, "network-monitor", createState);
    const lastReconnectAt = state.lastReconnectAt[client.id] ?? 0;
    const sinceLast = Date.now() - lastReconnectAt;
    if (!force && lastReconnectAt > 0 && sinceLast < s.cooldownMs) {
      const remainingMs = s.cooldownMs - sinceLast;
      return {
        content: [
          {
            type: "text" as const,
            text:
              `Reconnect refused: cooldown active (${Math.ceil(remainingMs / 1000)}s remaining). ` +
              "Pass force: true to override.",
          },
        ],
        details: {
          refused: true,
          reason: "cooldown",
          client: client.id,
          remaining_ms: remainingMs,
        },
      };
    }

    if (dryRun) {
      return {
        content: [
          {
            type: "text" as const,
            text:
              `Dry run: probe first (an up tunnel is never bounced). Otherwise: ` +
              `${describeToggle(client.toggle)}, then verify within ` +
              `${s.connectTimeoutMs}ms (pause ${s.disconnectDelayMs}ms between ` +
              "the two). Nothing was toggled.",
          },
        ],
        details: { dry_run: true, toggled: false, client: client.id },
      };
    }

    info(
      `[network-monitor] reconnect (${client.id}): ${describeToggle(client.toggle)}`,
    );
    const reconnectOpts = reconnectOptions(s, client);
    if (reconnectOpts === null) {
      return {
        content: [
          {
            type: "text" as const,
            text:
              "Reconnect refused: no absolute braid root for the reconnect lock " +
              "(BRAID_HOME is unset and no absolute home resolves). Nothing was toggled.",
          },
        ],
        details: { ok: false, reason: "lock-path-underivable" },
      };
    }
    const outcome = await reconnectTunnel(reconnectOpts, execDeps);
    // Only a real toggle starts the session cooldown; a skip or a refused
    // lock toggled nothing.
    if (!outcome.skipped && !outcome.lockHeld) {
      state.lastReconnectAt[client.id] = Date.now();
    }
    info(
      `[network-monitor] reconnect ${outcome.ok ? "ok" : "failed"}: ${outcome.reason}`,
    );

    const headline = outcome.lockHeld
      ? "Reconnect refused: another process holds the reconnect lock (lock held). Nothing was toggled."
      : outcome.skipped
        ? "Reconnect not needed: the route already answers; the toggle cycle was skipped."
        : outcome.ok
          ? "Reconnect OK."
          : "Reconnect did not confirm within the timeout.";

    return {
      content: [
        {
          type: "text" as const,
          text: [
            headline,
            `Reason: ${outcome.reason}`,
            outcome.final
              ? probeText(outcome.final)
              : "No final probe available.",
          ].join("\n"),
        },
      ],
      details: {
        client: client.id,
        ok: outcome.ok,
        attempts: outcome.attempts,
        reason: outcome.reason,
        lock_held: outcome.lockHeld === true,
        skipped: outcome.skipped === true,
        final: outcome.final
          ? {
              profile_status: outcome.final.profileStatus,
              profile_name: outcome.final.profileName,
              reachability_code: outcome.final.reachabilityCode,
              reachable: outcome.final.reachable,
              app_alive: outcome.final.appAlive,
              extension_alive: outcome.final.extensionAlive,
              down: outcome.final.down,
              route_only_drop: outcome.final.routeOnlyDrop,
            }
          : null,
      },
    };
  }

  return { statusForClient, reconnectForClient };
}
