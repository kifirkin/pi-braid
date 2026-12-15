/**
 * Tool registration for the network-monitor extension: the shared `client`
 * parameter and the four tools (the general pair plus the two v2RayTun-pinned
 * compatibility aliases).
 *
 * Split out of index.ts; the entry point hands in the two tool flows and its
 * live settings reader, which the execute callbacks resolve the default
 * client from at call time.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CLIENT_IDS } from "./clients.js";
import type { NetworkMonitorSettings } from "./settings.js";
import type { ToolFlows } from "./tool-flows.js";

export interface ToolRegistrationDeps {
  statusForClient: ToolFlows["statusForClient"];
  reconnectForClient: ToolFlows["reconnectForClient"];
  settingsNow: () => NetworkMonitorSettings;
}

/** Register the network-monitor tools on pi. */
export function registerNetworkMonitorTools(
  pi: ExtensionAPI,
  deps: ToolRegistrationDeps,
): void {
  const { statusForClient, reconnectForClient, settingsNow } = deps;

  const clientParam = Type.Optional(
    Type.String({
      description:
        `Client id: ${CLIENT_IDS.join(" | ")} ` +
        "(default: braid.contrib.networkMonitor.client).",
    }),
  );

  pi.registerTool({
    name: "tunnel_status",
    exposure: "deferred",
    label: "Tunnel status",
    promptSnippet: "Check whether the macOS tunnel client is connected",
    description:
      "Probe one macOS tunnel client rootlessly and report whether it is up. " +
      "The client adapter (v2RayTun, Happ, Incy) comes from the client parameter " +
      "or braid.contrib.networkMonitor.client. Checks the client's network-extension " +
      "profile roster via scutil (primary), reachability of the probe URL via curl, " +
      "and liveness of the app and, when it ships one, its system extension via " +
      "pgrep. Read-only - never toggles anything. A client without validated probe " +
      "facts is refused with the reason (nothing is probed). Use before and after a " +
      "reconnect to confirm the tunnel came back.",
    parameters: Type.Object({ client: clientParam }),
    execute: async (_toolCallId: string, params: any): Promise<any> =>
      statusForClient(params?.client ?? settingsNow().client),
  });

  pi.registerTool({
    name: "tunnel_reconnect",
    exposure: "deferred",
    label: "Tunnel reconnect",
    promptSnippet: "Reconnect the macOS tunnel client via its own mechanism",
    description:
      "Reconnect a macOS tunnel client through its own toggle mechanism (the " +
      "app's deep links, or the client's network-extension profile via scutil) and " +
      "then verify it comes back. The client adapter (v2RayTun, Happ, Incy) is " +
      "selected by the client parameter or braid.contrib.networkMonitor.client. " +
      "No killall, no system-extension toggle, no config edits. Guarded by a session " +
      "cooldown and the autoReconnect setting; pass force: true to bypass both. " +
      "dry_run: true reports what would happen without toggling anything. A client " +
      "without a validated toggle mechanism is refused with the reason (nothing is " +
      "toggled). This is an explicit action: the autonomous watcher instead waits " +
      "for several consecutive failed probes before it toggles.",
    parameters: Type.Object({
      client: clientParam,
      dry_run: Type.Optional(
        Type.Boolean({
          description:
            "Report the plan without toggling the tunnel (default false)",
        }),
      ),
      force: Type.Optional(
        Type.Boolean({
          description:
            "Bypass the cooldown and the autoReconnect setting (default false)",
        }),
      ),
    }),
    execute: async (
      _toolCallId: string,
      params: any,
      _signal: any,
      _onUpdate: any,
      ctx: ExtensionContext,
    ): Promise<any> =>
      reconnectForClient(params?.client ?? settingsNow().client, params, ctx),
  });

  // Compatibility aliases: the shipped v2raytun_* names, pinned to their
  // client regardless of the `client` setting.

  pi.registerTool({
    name: "v2raytun_status",
    exposure: "deferred",
    label: "v2RayTun status (alias of tunnel_status)",
    promptSnippet: "Check whether the v2RayTun tunnel is connected",
    description:
      "Alias of tunnel_status pinned to client v2raytun (kept for compatibility; " +
      "prefer tunnel_status). Probes the v2RayTun tunnel rootlessly and reports " +
      "whether it is up: NE profile via scutil, probe-URL reachability via curl, " +
      "app and system-extension liveness via pgrep. Read-only.",
    parameters: Type.Object({}),
    execute: async (): Promise<any> => statusForClient("v2raytun"),
  });

  pi.registerTool({
    name: "v2raytun_reconnect",
    exposure: "deferred",
    label: "v2RayTun reconnect (alias of tunnel_reconnect)",
    promptSnippet: "Reconnect the v2RayTun tunnel via its deep links",
    description:
      "Alias of tunnel_reconnect pinned to client v2raytun (kept for compatibility; " +
      "prefer tunnel_reconnect). Reconnects via the app's own deep links, then " +
      "verifies it comes back. No killall, no system-extension toggle, no config " +
      "edits. Guarded by a session cooldown and the autoReconnect setting; pass " +
      "force: true to bypass both. dry_run: true reports what would happen without " +
      "toggling anything.",
    parameters: Type.Object({
      dry_run: Type.Optional(
        Type.Boolean({
          description:
            "Report the plan without toggling the tunnel (default false)",
        }),
      ),
      force: Type.Optional(
        Type.Boolean({
          description:
            "Bypass the cooldown and the autoReconnect setting (default false)",
        }),
      ),
    }),
    execute: async (
      _toolCallId: string,
      params: any,
      _signal: any,
      _onUpdate: any,
      ctx: ExtensionContext,
    ): Promise<any> => reconnectForClient("v2raytun", params, ctx),
  });
}
