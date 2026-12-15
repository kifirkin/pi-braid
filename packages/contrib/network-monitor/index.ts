/**
 * Network Monitor Extension - rootless tunnel status + reconnect tools for
 * macOS clients (v2RayTun, Happ, Incy) + an autonomous watcher.
 *
 * The client-agnostic mechanism lives in tunnel.ts; the per-client facts
 * (probe facts and the toggle mechanism: deep links or an NE-profile command)
 * live in the adapter table (clients.ts); the settings live in settings.ts.
 * An adapter that cannot do one of the two jobs is refused for that job only
 * (`probeRefusal` / `toggleRefusal`) instead of guessing: a client with no
 * separate extension process is still probed, and a client whose toggle
 * mechanism is unknown is still probed but never toggled.
 *
 * Four tools are registered: the general pair and the two v2RayTun-pinned
 * aliases kept for compatibility.
 *   - tunnel_status      - probe the selected client (NE profile roster,
 *                          probe-URL reachability, app, extension) and report
 *                          up/down.
 *   - tunnel_reconnect   - toggle via the client's mechanism with
 *                          verify-after, guarded by a session cooldown and
 *                          the autoReconnect setting.
 *   - v2raytun_status    - alias of tunnel_status pinned to client v2raytun.
 *   - v2raytun_reconnect - alias of tunnel_reconnect pinned to client v2raytun.
 *
 * Plus an autonomous watcher (autoWatch, default on): probes the selected
 * client on a cadence and only toggles after `outageThreshold` consecutive
 * failed probes (default 3), at most maxAttemptsPerOutage attempts per outage
 * spaced by reconnectCooldownMs, each attempt verified with a fresh probe.
 * Below the threshold a lag is not an outage: the watcher logs the failed
 * probe and does nothing. A provider abort (an aborted agent run) is fed in
 * as a distress signal, and a signal at most opens the confirmation sequence
 * - it never toggles. Persistent failure logs a warning and stands down (no
 * hammering); a reachable probe resets the counters. The timer is unref'd and
 * cleared on session_shutdown.
 *
 * Settings are live: every probe, toggle and watcher tick re-reads them, so
 * `braid.contrib.networkMonitor` edits take effect without a process restart,
 * in both directions (a monitor disabled here refuses and stands down on the
 * next tick; re-enabling it resumes the watcher). A read that fails keeps the
 * last good configuration instead of silently falling back to defaults.
 *
 * Config lives in pi's settings file under braid.contrib.networkMonitor
 * (Pi core philosophy: settings, not process.env):
 *
 *   braid.contrib.networkMonitor: false                      -> disabled
 *   braid.contrib.networkMonitor: true                       -> defaults
 *   braid.contrib.networkMonitor: {
 *     client: "v2raytun",               // v2raytun | happ | incy
 *     profileName: "",                  // NE profile override (empty = adapter's own)
 *     reachabilityUrl: "https://api.telegram.org",
 *     curlTimeoutSecs: 6,
 *     disconnectDelayMs: 2000,          // pause between disconnect and connect
 *     connectTimeoutMs: 30000,          // max wait for the tunnel to come up
 *     pollIntervalMs: 2000,
 *     cooldownMs: 60000,                // min gap between reconnects per session
 *     autoReconnect: true,              // false -> reconnect tool refuses (unless force)
 *     autoWatch: true,                  // background watcher: probe on a cadence, auto-heal
 *     probeIntervalMs: 90000,           // watcher probe cadence (spacing of the confirmation probes)
 *     outageThreshold: 3,               // consecutive failed probes before any toggle
 *     maxAttemptsPerOutage: 3,          // watcher reconnect attempts per outage
 *     reconnectCooldownMs: 60000,       // pause between watcher reconnect attempts
 *     logFile: ""                       // optional append-only file for log lines
 *   }
 *
 * Reconnect cycles (tool and watcher alike) serialize on one cross-process
 * lockfile under ~/.pi/agent/ so two pi processes never double-toggle.
 *
 * Guardrails: probes, deep links, and the client's own NE-profile command
 * only. No killall, no system-extension toggle, no config file edits. Other
 * VPN profiles are never touched.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { createLogger, setLoggerContext } from "../logger.js";
import {
  CLIENT_IDS,
  TUNNEL_CLIENTS,
  isClientId,
  type TunnelClientAdapter,
} from "./clients.js";
import { createLogFileSink } from "./log-file.js";
import { resolveClientParam } from "./tool-inputs.js";
import {
  createLiveSettings,
  type NetworkMonitorSettings,
  type SettingsDocumentReader,
} from "./settings.js";
import {
  defaultExec,
  defaultSleep,
  startTunnelWatcher,
  type ExecFn,
  type SleepFn,
  type TimerDeps,
  type WatcherHandle,
} from "./tunnel.js";
import { createResolution, defaultReadSettingsDocument } from "./resolution.js";
import { createToolFlows } from "./tool-flows.js";
import { createWatchPlan } from "./watch-plan.js";
import { registerNetworkMonitorTools } from "./tool-registration.js";

const log = createLogger("network-monitor");

/** Injectable seams, so the wiring is exercised offline without a host tunnel. */
export interface NetworkMonitorDeps {
  exec?: ExecFn;
  sleep?: SleepFn;
  timers?: TimerDeps;
  /** Settings document reader; defaults to pi's settings.json through core. */
  readSettingsDocument?: SettingsDocumentReader;
}

/** Real timer surface for the watcher's self-rescheduling chain. */
const realTimers: TimerDeps = {
  setTimeout: (cb: () => void, ms: number) => setTimeout(cb, ms),
  clearTimeout: (t: unknown) => clearTimeout(t as NodeJS.Timeout),
};

export default function networkMonitorExtension(
  pi: ExtensionAPI,
  deps: NetworkMonitorDeps = {},
): void {
  const exec = deps.exec ?? defaultExec;
  const sleep = deps.sleep ?? defaultSleep;
  const timers = deps.timers ?? realTimers;
  const execDeps = { exec, sleep };
  const live = createLiveSettings(
    deps.readSettingsDocument ?? defaultReadSettingsDocument,
  );

  let sessionCtx: ExtensionContext | null = null;
  let handle: WatcherHandle | null = null;
  let lastSettingsError: string | null = null;

  /** The log-file sink, rebuilt when the live `logFile` setting changes. */
  let sinkPath: string | null = null;
  let sink: ReturnType<typeof createLogFileSink> = null;
  const emit = (level: "info" | "warn" | "debug", msg: string): void => {
    const s = live.current();
    if (s.logFile !== sinkPath) {
      sinkPath = s.logFile;
      sink = createLogFileSink(s.logFile);
    }
    sink?.append(level, msg);
  };
  const info = (msg: string): void => {
    log.info(msg);
    emit("info", msg);
  };
  const warn = (msg: string): void => {
    log.warn(msg);
    emit("warn", msg);
  };
  const debug = (msg: string): void => {
    log.debug(msg);
    emit("debug", msg);
  };

  /**
   * The live settings, with read failures and refused values reported once per
   * distinct message. `live.current()` already returns the last good
   * configuration, so a broken settings file cannot silently re-enable or
   * re-tune the monitor, and a probe URL naming a Bot API call is reported
   * rather than quietly replaced.
   */
  const settingsNow = (): NetworkMonitorSettings => {
    const s = live.current();
    const error = live.error();
    if (error !== lastSettingsError) {
      lastSettingsError = error;
      if (error !== null) {
        warn(
          "[network-monitor] settings not applied - keeping the last good configuration: " +
            error,
        );
      } else {
        info("[network-monitor] settings read recovered");
      }
    }
    return s;
  };

  /**
   * The client an unqualified call acts on: the `client` parameter wins, and a
   * blank parameter counts as unqualified (see tool-inputs.ts).
   */
  function pickAdapter(
    requested: string | undefined,
    s: NetworkMonitorSettings,
  ): TunnelClientAdapter | string {
    const id = resolveClientParam(requested) ?? s.client;
    if (!isClientId(id)) {
      return (
        `Unknown client "${id}". Valid clients: ${CLIENT_IDS.join(", ")}. ` +
        "Pass client: one of the valid ids, or set braid.contrib.networkMonitor.client."
      );
    }
    return TUNNEL_CLIENTS[id];
  }

  const { resolveProbe, resolveToggle, reconnectOptions } = createResolution({
    pickAdapter,
    warn,
  });
  const { statusForClient, reconnectForClient } = createToolFlows({
    settingsNow,
    resolveProbe,
    resolveToggle,
    reconnectOptions,
    info,
    execDeps,
  });

  // Bind the logger context (and keep it for direct TUI notices) so watcher
  // state changes reach the user instead of a sink that discards them.
  pi.on("session_start", (_event, ctx) => {
    sessionCtx = ctx;
    setLoggerContext(ctx);
  });
  pi.on("session_shutdown", () => {
    if (handle) {
      handle.stop();
      handle = null;
      info("[network-monitor] watcher stopped (session shutdown)");
    }
    sessionCtx = null;
    setLoggerContext(null);
  });

  const watchPlan = createWatchPlan({
    settingsNow,
    pickAdapter,
    reconnectOptions,
    info,
    debug,
    execDeps,
  });

  const initial = settingsNow();
  info(
    `[network-monitor] loaded - client "${initial.client}", ` +
      `profile "${initial.profileName || "(adapter default)"}", ` +
      `autoReconnect=${initial.autoReconnect}, cooldown=${initial.cooldownMs}ms, ` +
      `autoWatch=${initial.autoWatch}` +
      (initial.autoWatch
        ? ` (probe every ${initial.probeIntervalMs}ms, toggle after ` +
          `${initial.outageThreshold} consecutive failed probes, max ` +
          `${initial.maxAttemptsPerOutage} attempts/outage)`
        : "") +
      (initial.logFile ? `, logFile=${initial.logFile}` : ""),
  );
  if (!initial.enabled) {
    warn(
      "[network-monitor] disabled via settings (braid.contrib.networkMonitor: false) - loaded but inert; tools refuse and the watcher stands down until the setting changes.",
    );
  }

  registerNetworkMonitorTools(pi, {
    statusForClient,
    reconnectForClient,
    settingsNow,
  });

  // Autonomous watcher (autoWatch). Started unconditionally: the planner
  // stands it down while settings disable it, so re-enabling is live.
  handle = startTunnelWatcher(
    watchPlan,
    {
      sleep,
      log: (msg: string) => info(`[network-monitor] ${msg}`),
      debug: (msg: string) => debug(`[network-monitor] ${msg}`),
      warn: (msg: string) => warn(`[network-monitor] ${msg}`),
      notify: (msg: string) => {
        sessionCtx?.ui.notify(`[network-monitor] ${msg}`, "warning");
      },
    },
    timers,
  );

  // A provider abort is a hint, not an outage: it only opens the
  // confirmation sequence, and the probe cadence decides from there.
  pi.on("agent_settled", (event) => {
    if (event.aborted) {
      handle?.signalDistress("agent run aborted (provider abort)");
    }
  });
}
