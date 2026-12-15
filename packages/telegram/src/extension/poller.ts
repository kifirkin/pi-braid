/**
 * Singleton background poller: the module-level ownership state (active
 * poller, starter label, reload intent), start/stop gates and machine-wide
 * lock handling.
 */
import {
  createInboundPoller,
  type IncomingOwnerMessage,
  type InboundPoller,
  type PauseStateReader,
} from "../lib/inbound-poller.js";
import { publishWatchdogTunnel } from "../lib/watchdog-tunnel.js";
import type { SttConfig } from "../lib/transcribe.js";
import type { TelegramFetch, TelegramUpdate } from "../lib/telegram-client.js";
import {
  acquirePollerLock,
  defaultPollerLockPath,
  describeLockHolder,
  describeLockReason,
  releasePollerLock,
  startPollerHeartbeat,
  stopPollerHeartbeat,
  type PollerLockInfo,
  type PollerLockRefusalReason,
  type PollerLockTakeoverReason,
  type PollerLockWriteFailure,
} from "../lib/poller-lock.js";
import { isWorkerRole, resolveSessionRole } from "../lib/session-role.js";
import { getPauseState as readPauseState } from "../lib/pause-control.js";
import { warnUnderivableRoot } from "../lib/state-paths.js";
import { env, ENV_POLLER_LOCK_FILE, log } from "./env.js";

// Singleton background poller (OFF by default)

/** The single active background poller, if any. At most one per process. */
let activePoller: InboundPoller | undefined;
/** Which extension started it (for diagnostics). */
let pollerStartedBy: string | undefined;
/**
 * Poller intent across agent-session reloads: pi-core emits
 * session_shutdown on EVERY reload (agent-session.js reload() → emit
 * session_shutdown), and the rebuilt runtime re-runs this factory with the
 * default-off branch — so a plain reload would otherwise strand the inbound
 * channel silently. When true, the session_start re-arm restarts the poller
 * with fresh bindings. Explicit disables clear it.
 */
let pollerWanted = false;

/**
 * Why a start attempt did not start: `already-running` (this process's own
 * singleton), `role-forbidden` (worker session — the seat owns the poller),
 * `lock-held` (another process owns the machine-wide lock; `holder` names it,
 * `refusalReason` says which kind of holder it is, and `path` is the file an
 * operator inspects), `lock-write-failed` (the lock file could not be written,
 * so no acquisition happened; `failure` carries the errno and the file), or
 * `lock-path-underivable` (no absolute braid root, so the ownership lock has no
 * home). Callers render the reason for their own surface.
 */
export type PollerStartRefusal =
  | { started: false; reason: "already-running" }
  | { started: false; reason: "role-forbidden" }
  | {
      started: false;
      reason: "lock-held";
      holder: PollerLockInfo;
      refusalReason: PollerLockRefusalReason;
      path: string;
    }
  | {
      started: false;
      reason: "lock-write-failed";
      path: string;
      failure: PollerLockWriteFailure;
    }
  | { started: false; reason: "lock-path-underivable" };
export type PollerStartOutcome =
  | {
      started: true;
      /** How the lock was won: an operator reads a takeover, not a silent start. */
      lock: { tookOver: boolean; reason: PollerLockTakeoverReason };
    }
  | PollerStartRefusal;

/** Refusal body call sites append to their own surface-specific prefix. */
export function describePollerStartRefusal(
  outcome: PollerStartRefusal,
): string {
  if (outcome.reason === "lock-held") {
    return `ownership lock held by ${describeLockHolder(outcome.holder)}: ${describeLockReason(outcome.refusalReason, outcome.path)}`;
  }
  if (outcome.reason === "lock-write-failed") {
    return `${outcome.failure.message} — the ownership lock was not taken, so this process does not poll`;
  }
  if (outcome.reason === "role-forbidden") {
    return "worker role — the orchestrator seat owns the Telegram poller";
  }
  if (outcome.reason === "lock-path-underivable") {
    return "no absolute braid root for the ownership lock (set BRAID_HOME)";
  }
  return `already running (started by ${pollerStartedBy ?? "unknown"})`;
}

/**
 * Start the singleton background poller. Idempotent — if one is already
 * running this is a no-op. Gates, in order: the per-process singleton, the
 * session role, then the machine-wide ownership lock.
 */
export function startSingletonPoller(opts: {
  token: string;
  allowedUsers: Array<number | string>;
  stateFile: string;
  fetchFn: TelegramFetch;
  intervalMs: number;
  mediaDir?: string;
  stt?: SttConfig;
  onOwnerMessage: (msg: IncomingOwnerMessage) => void;
  onCallbackQuery?: (update: TelegramUpdate) => void | Promise<void>;
  /**
   * Pause-gate reader: the poller gates NON-callback
   * Owner delivery on this. Defaults to the real getPauseState() (resolves the
   * same settings/default state file the callback handler uses), so the gate
   * is ON in production whenever the flag is paused — no new config keys.
   */
  getPauseState?: PauseStateReader;
  startedBy: string;
  /**
   * Post-start hook: invoked once AFTER the poller is
   * running. This is the lifecycle seam where the orchestrator (index.ts)
   * places the ⏸/▶️/📊 control keyboard into the owner chat — the factory
   * supplies a closure that reads the pause flag and sendControlKeyboard's, so
   * the keyboard actually appears on every poller start (boot env auto-start,
   * /telegram enable, telegram_poller enable).
   */
  onStart?: () => void;
  /** Live-pid probe for the ownership lock (tests inject; default isPidAlive). */
  pidAlive?: (pid: number) => boolean;
}): PollerStartOutcome {
  if (activePoller?.isRunning()) {
    log(
      "info",
      `telegram poller already running (started by ${pollerStartedBy ?? "unknown"}) — not starting another`,
    );
    return { started: false, reason: "already-running" };
  }
  // Role gate: a worker session never owns the channel — the poller is the
  // orchestrator seat's machine-wide singleton, so every start path stops
  // here in the worker role.
  if (isWorkerRole()) {
    log(
      "info",
      "telegram poller not started: worker role — the orchestrator seat owns the poller",
    );
    return { started: false, reason: "role-forbidden" };
  }
  // Machine-wide ownership lock: refuse while a live foreign pid holds the
  // getUpdates singleton; our own pid (reload cycles) and stale locks (dead
  // pid, unreadable file) are taken over silently. An underivable lock path
  // refuses the start: without the lock two processes could poll the same bot.
  const lockPath = pollerLockFile();
  if (lockPath === null) {
    warnUnderivableRoot("poller lock refused");
    log(
      "warn",
      "telegram poller not started: the ownership lock path cannot be derived " +
        "(BRAID_HOME is unset and no absolute home resolves)",
    );
    return { started: false, reason: "lock-path-underivable" };
  }
  const acquired = acquirePollerLock(
    lockPath,
    {
      pid: process.pid,
      startedAt: Date.now(),
      role: resolveSessionRole(),
      startedBy: opts.startedBy,
    },
    { pidAlive: opts.pidAlive },
  );
  if (!acquired.ok) {
    // A write that never landed is not a verdict about a holder: the channel may
    // be free and still unreachable, so the reason names the file and the errno.
    if (acquired.reason === "write-failed") {
      log(
        "warn",
        `telegram poller not started: ${acquired.failure.message} — the ownership lock was not taken, so this process does not poll`,
      );
      return {
        started: false,
        reason: "lock-write-failed",
        path: acquired.path,
        failure: acquired.failure,
      };
    }
    log(
      "warn",
      `telegram poller not started: ${describeLockHolder(acquired.holder)} holds the ownership lock — ${describeLockReason(acquired.reason, acquired.path)}`,
    );
    return {
      started: false,
      reason: "lock-held",
      holder: acquired.holder,
      refusalReason: acquired.reason,
      path: acquired.path,
    };
  }
  // The heartbeat is what makes this lock's liveness checkable by a process in
  // another namespace: without it the pid is the only evidence, and the pid is
  // the part that does not travel between namespaces.
  startPollerHeartbeat(lockPath);
  if (acquired.tookOver) {
    log(
      "info",
      `telegram poller ownership lock taken over by ${opts.startedBy}: ${describeLockReason(acquired.reason, lockPath)}${acquired.previous ? `; previous holder ${describeLockHolder(acquired.previous)}` : ""}`,
    );
  }
  activePoller = createInboundPoller({
    token: opts.token,
    allowedUsers: opts.allowedUsers,
    stateFile: opts.stateFile,
    fetchFn: opts.fetchFn,
    mediaDir: opts.mediaDir,
    stt: opts.stt,
    intervalMs: opts.intervalMs,
    bootstrap: true,
    onOwnerMessage: opts.onOwnerMessage,
    onCallbackQuery: opts.onCallbackQuery,
    // Pause gate: real reader by default → inbound is held + acked once per
    // paused period while the flag is paused (callbacks stay ungated).
    getPauseState: opts.getPauseState ?? readPauseState,
    onError: (error) => log("warn", `inbound poll error: ${String(error)}`),
    // Watchdog canary: relay the poller's tunnel liveness transitions into
    // the process-global watchdog hub the core watchdog subscribes to. One
    // emitter (the poller) -> one relay -> one consumer (core watchdog).
    onTunnelStatusChange: (event) => publishWatchdogTunnel(event),
    log,
  });
  activePoller.start();
  pollerStartedBy = opts.startedBy;
  pollerWanted = true;
  log(
    "info",
    `telegram poller started by ${opts.startedBy} (allow-list: ${JSON.stringify(opts.allowedUsers.length)}, state: ${opts.stateFile})`,
  );
  // Post-start seam: the orchestrator places the control keyboard now that the
  // poller is live — deferred to the first owner
  // message when the owner chat is not yet known.
  opts.onStart?.();
  return {
    started: true,
    lock: { tookOver: acquired.tookOver, reason: acquired.reason },
  };
}

/** Lock file path: explicit env override first, then the braid-home default.
 *  Null when the default root cannot be derived. */
function pollerLockFile(): string | null {
  return env(ENV_POLLER_LOCK_FILE) ?? defaultPollerLockPath();
}

/** Stop the singleton background poller if running. */
export function stopSingletonPoller(): boolean {
  if (!activePoller?.isRunning()) return false;
  pollerWanted = false;
  activePoller.stop();
  activePoller = undefined;
  pollerStartedBy = undefined;
  // An explicit disable gives the channel up machine-wide; the reload-path
  // shutdown does NOT release — the session_start re-arm re-acquires our own
  // pid's lock without a window where another process could claim it. The
  // heartbeat stops with the release, so a released lock cannot keep being
  // stamped fresh.
  const lockPath = pollerLockFile();
  if (lockPath !== null) {
    stopPollerHeartbeat(lockPath);
    releasePollerLock(lockPath);
  }
  log("info", "telegram poller stopped");
  return true;
}

export function isPollerRunning(): boolean {
  return activePoller?.isRunning() ?? false;
}

/** Which extension started the active poller (diagnostics). */
export function getPollerStartedBy(): string | undefined {
  return pollerStartedBy;
}

/** Whether the poller is wanted across an agent-session reload. */
export function isPollerWanted(): boolean {
  return pollerWanted;
}

/**
 * Reload-path shutdown: stop the active poller while keeping the intent flag
 * so the next session_start re-arms it with fresh bindings.
 */
export function suspendPollerForReload(): void {
  pollerWanted = Boolean(activePoller?.isRunning());
  if (activePoller) {
    activePoller.stop();
    activePoller = undefined;
    pollerStartedBy = "auto-restart pending (post-reload)";
  }
}
