/**
 * Request resolution for the network-monitor tools and watcher: the real
 * settings-document reader, the disabled refusal text, the refusal payload,
 * the capability-scoped client resolutions and the probe/reconnect option
 * builders.
 *
 * Split out of index.ts; the entry point owns the client selection rule
 * (`pickAdapter`) and the logger, and hands both to `createResolution`.
 */

import { readSettingsFileOutcome } from "pi-braid/lib";
import { reconnectLockFile } from "../state-paths.js";
import {
  missingFacts,
  operableClient,
  probeClient,
  probeRefusal,
  toggleRefusal,
  type Capability,
  type OperableClient,
  type ProbeClient,
  type TunnelClientAdapter,
} from "./clients.js";
import type { NetworkMonitorSettings, SettingsDocument } from "./settings.js";
import type { ProbeOptions, ReconnectOptions } from "./tunnel.js";

/**
 * The real settings reader: pi's settings.json, through core's outcome-typed
 * read so `PI_CODING_AGENT_DIR` relocates it like every other braid setting.
 * Missing means "no saved config" (defaults); unreadable or unparseable
 * throws, and the live source keeps the last good configuration.
 */
export function defaultReadSettingsDocument(): SettingsDocument | null {
  const outcome = readSettingsFileOutcome();
  if (outcome.state === "missing") return null;
  if (outcome.state === "invalid") {
    throw new Error(`${outcome.path}: ${outcome.error.message}`);
  }
  return outcome.settings as SettingsDocument;
}

const DISABLED_TEXT =
  "Network monitor is disabled in settings " +
  "(braid.contrib.networkMonitor: false). Nothing was probed and nothing was " +
  "toggled. Set it back to true (or an object of tunables) and the monitor " +
  "resumes without a restart.";

export type ToolResult = {
  content: { type: "text"; text: string }[];
  details: Record<string, unknown>;
};

/** Refusal payload shared by both tool families. */
export function refusalResult(
  text: string,
  adapter?: TunnelClientAdapter,
  capability?: Capability,
): ToolResult {
  return {
    content: [{ type: "text" as const, text }],
    details: {
      refused: true,
      ...(adapter
        ? {
            client: adapter.id,
            missing_facts: missingFacts(adapter, capability ?? "probe"),
            validation: adapter.validation,
          }
        : {}),
    },
  };
}

export type Resolution<C> =
  | { client: C }
  | {
      refusal: string;
      adapter?: TunnelClientAdapter;
      capability: Capability;
    };

/** Probe options for one client; the settings profile name wins. */
export function probeOptions(
  s: NetworkMonitorSettings,
  c: ProbeClient,
): ProbeOptions {
  return {
    displayName: c.displayName,
    bundleId: c.bundleId,
    profileName: s.profileName || c.profileName,
    appProcess: c.appProcess,
    extensionProcess: c.extensionProcess,
    reachabilityUrl: s.reachabilityUrl,
    curlTimeoutSecs: s.curlTimeoutSecs,
  };
}

export interface ResolutionDeps {
  /** The client selection rule: an explicit parameter wins over the settings. */
  pickAdapter: (
    requested: string | undefined,
    s: NetworkMonitorSettings,
  ) => TunnelClientAdapter | string;
  warn: (msg: string) => void;
}

export interface ResolutionApi {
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
}

/**
 * Build the resolvers bound to one extension load: `pickAdapter` from the
 * entry point and the once-per-load lock-path warning state.
 */
export function createResolution(deps: ResolutionDeps): ResolutionApi {
  const { pickAdapter, warn } = deps;

  // Warned once per extension load: an outage loop must not repeat this line.
  let warnedNoLockPath = false;

  /** Resolve a request to a probe-capable client, or return the refusal text. */
  function resolveProbe(
    requested: string | undefined,
    s: NetworkMonitorSettings,
  ): Resolution<ProbeClient> {
    if (!s.enabled) return { refusal: DISABLED_TEXT, capability: "probe" };
    const picked = pickAdapter(requested, s);
    if (typeof picked === "string") {
      return { refusal: picked, capability: "probe" };
    }
    const client = probeClient(picked);
    if (client === null) {
      return {
        refusal:
          probeRefusal(picked) ??
          `Client "${picked.id}" cannot be probed on this host.`,
        adapter: picked,
        capability: "probe",
      };
    }
    return { client };
  }

  /**
   * Resolve a request to a client that can be probed and toggled. Every
   * refusal - disabled, unknown id, missing facts - is answered before any
   * probe runs: verification is not attempted on an unvalidated arm.
   */
  function resolveToggle(
    requested: string | undefined,
    s: NetworkMonitorSettings,
  ): Resolution<OperableClient> {
    if (!s.enabled) return { refusal: DISABLED_TEXT, capability: "toggle" };
    const picked = pickAdapter(requested, s);
    if (typeof picked === "string") {
      return { refusal: picked, capability: "toggle" };
    }
    const client = operableClient(picked);
    if (client === null) {
      return {
        refusal:
          toggleRefusal(picked) ??
          `Client "${picked.id}" cannot be toggled on this host.`,
        adapter: picked,
        capability: "toggle",
      };
    }
    return { client };
  }

  /**
   * Cross-process lockfile serializing reconnect cycles from every pi process
   * on this machine (one file, one owner; see lock.ts). Resolved per call
   * under the braid root (`state-paths.ts`), so BRAID_HOME relocates it.
   */
  function reconnectOptions(
    s: NetworkMonitorSettings,
    c: OperableClient,
  ): ReconnectOptions | null {
    const lockFile = reconnectLockFile();
    if (lockFile === null) {
      if (!warnedNoLockPath) {
        warnedNoLockPath = true;
        warn(
          "[network-monitor] reconnect lock path is underivable (BRAID_HOME unset and no absolute home); reconnect cycles refuse rather than toggle without the cross-process lock",
        );
      }
      return null;
    }
    return {
      ...probeOptions(s, c),
      toggle: c.toggle,
      disconnectDelayMs: s.disconnectDelayMs,
      connectTimeoutMs: s.connectTimeoutMs,
      pollIntervalMs: s.pollIntervalMs,
      lockFile,
    };
  }

  return { resolveProbe, resolveToggle, reconnectOptions };
}
