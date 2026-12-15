/**
 * Autonomous tunnel watcher: the confirmation-sequence state machine and
 * the self-rescheduling timer loop over the shared probe/reconnect logic.
 *
 * Split out of tunnel.ts; the entry re-exports every symbol named here.
 */

import type { ProbeResult, SleepFn } from "./tunnel-probe.ts";
import type { ReconnectOutcome } from "./tunnel-reconnect.ts";

// Autonomous watcher (autoWatch)

/** The watcher's own knobs, re-read from the live settings on every plan. */
export interface WatcherSettings {
  /** false -> an outage is confirmed and reported but never reconnected. */
  autoReconnect: boolean;
  /** Reconnect attempts per outage before standing down. */
  maxAttemptsPerOutage: number;
  /** Pause between reconnect attempts within one outage. */
  reconnectCooldownMs: number;
  /** Consecutive failed probes required before any toggle. */
  outageThreshold: number;
}

/**
 * A coherent snapshot: the knobs plus probe/reconnect bound to the same
 * settings values and the same client, so one tick cannot probe one client
 * and toggle another.
 */
export interface WatchFrame {
  settings: WatcherSettings;
  probeIntervalMs: number;
  probe: () => Promise<ProbeResult>;
  /** Absent when the selected client has no toggle mechanism on this host. */
  reconnect?: () => Promise<ReconnectOutcome>;
  /** Why this frame cannot toggle; set when `reconnect` is absent. */
  toggleRefusal?: string;
}

/** What the watcher should do right now: run on a frame, or stand down. */
export type WatchPlan =
  | WatchFrame
  | { standDown: string; probeIntervalMs: number };

export type WatchPlanner = () => WatchPlan;

export interface WatcherDeps {
  sleep: SleepFn;
  log?: (msg: string) => void;
  debug?: (msg: string) => void;
  warn?: (msg: string) => void;
  /** Owner-visible TUI notice for failure modes (stand-down). */
  notify?: (msg: string) => void;
}

export interface WatcherState {
  /** Verdict of the last completed probe; null until the first probe lands. */
  lastDown: boolean | null;
  /** Consecutive failed probes since the last reachable probe. */
  failures: number;
  /** True while a failure streak is open below the outage threshold. */
  confirming: boolean;
  /** Reconnect attempts burned on the current outage. */
  attempts: number;
  /** No further action until the route is reachable again. */
  stoodDown: boolean;
  /** True while a reconnect attempt loop is running. */
  inFlight: boolean;
}

export interface TunnelWatcher {
  /** One probe cycle: confirmation sequence + guarded auto-reconnect. */
  tick(frame?: WatchFrame): Promise<void>;
  /** Open the confirmation sequence on an external (provider/watchdog) signal. */
  signalDistress(reason: string): Promise<void>;
  state: WatcherState;
}

const noop = (): void => {};

/**
 * Confirmation-sequence watcher over the shared probe/reconnect logic.
 *
 * - A failed probe only counts toward `outageThreshold`; below it the watcher
 *   logs and does nothing, so a lag is not an outage. A reachable probe resets
 *   the streak and the attempt counter.
 * - At the threshold the outage runs at most maxAttemptsPerOutage reconnect
 *   attempts spaced by reconnectCooldownMs, each verified with a fresh probe.
 *   After the cap it warns, notifies the TUI, and stands down until the route
 *   is reachable again. A reconnect refused by the cross-process lock (lock
 *   held) is logged and does not toggle anything.
 * - `signalDistress` (a provider abort or a watchdog observation) only opens
 *   the confirmation sequence: it probes immediately and a signal alone never
 *   toggles.
 * - inFlight guard: ticks and signals that land while a reconnect loop is
 *   running are skipped, so reconnects never overlap.
 */
export function createTunnelWatcher(
  plan: WatchPlanner,
  deps: WatcherDeps,
): TunnelWatcher {
  const state: WatcherState = {
    lastDown: null,
    failures: 0,
    confirming: false,
    attempts: 0,
    stoodDown: false,
    inFlight: false,
  };
  const info = deps.log ?? noop;
  const warn = deps.warn ?? noop;
  const debug = deps.debug ?? noop;

  async function runOutage(frame: WatchFrame, failures: number): Promise<void> {
    state.inFlight = true;
    try {
      let max = frame.settings.maxAttemptsPerOutage;
      for (let attempt = 1; attempt <= max; attempt += 1) {
        const current = plan();
        if ("standDown" in current) {
          state.stoodDown = true;
          info(`watcher: standing down mid-outage (${current.standDown})`);
          return;
        }
        if (!current.settings.autoReconnect) {
          state.stoodDown = true;
          info(
            "watcher: standing down mid-outage (autoReconnect disabled in settings)",
          );
          return;
        }
        if (current.reconnect === undefined) {
          state.stoodDown = true;
          info(
            `watcher: cannot toggle - ${current.toggleRefusal ?? "the selected client has no toggle mechanism"}; ` +
              "standing down until the route is reachable again",
          );
          return;
        }
        max = current.settings.maxAttemptsPerOutage;
        state.attempts = attempt;
        info(
          `watcher: outage confirmed after ${failures} consecutive failed probes - ` +
            `reconnect attempt ${attempt}/${max}`,
        );
        const outcome = await current.reconnect();
        if (outcome.lockHeld) {
          info("watcher: reconnect skipped - lock held by another process");
        }
        // Verify-after with a fresh probe; do not trust the reconnect flow's
        // own last poll as the verdict.
        const verify = await current.probe();
        if (!verify.down) {
          info(
            `watcher: tunnel recovered after reconnect (attempt ${attempt}/${max})`,
          );
          state.lastDown = false;
          state.attempts = 0;
          state.failures = 0;
          state.stoodDown = false;
          return;
        }
        if (attempt < max) {
          await deps.sleep(current.settings.reconnectCooldownMs);
        }
      }
      state.stoodDown = true;
      const standDown =
        `watcher: outage persists after ${max} reconnect attempts - ` +
        "standing down until the tunnel is reachable again; continuing to watch";
      warn(standDown);
      deps.notify?.(standDown);
    } finally {
      state.inFlight = false;
    }
  }

  /** Probe once and fold the verdict into the confirmation state machine. */
  async function observe(
    frame: WatchFrame,
    source: "tick" | "signal",
  ): Promise<void> {
    const result = await frame.probe();
    const prevDown = state.lastDown;
    state.lastDown = result.down;

    if (!result.down) {
      if (state.failures > 0 || prevDown === true || state.stoodDown) {
        info(
          `watcher: route reachable again - failure streak reset ` +
            `(was ${state.failures} consecutive failed probe(s))`,
        );
      }
      state.failures = 0;
      state.confirming = false;
      state.attempts = 0;
      state.stoodDown = false;
      return;
    }

    if (state.stoodDown) {
      debug(
        "watcher: still down - standing down until the route is reachable again",
      );
      return;
    }

    const threshold = frame.settings.outageThreshold;
    state.failures += 1;
    if (state.failures < threshold) {
      state.confirming = true;
      info(
        `watcher: failed probe ${state.failures}/${threshold}` +
          (source === "signal"
            ? " (confirmation sequence opened by a distress signal)"
            : "") +
          ` - no toggle yet`,
      );
      return;
    }

    state.confirming = false;
    if (!frame.settings.autoReconnect) {
      state.stoodDown = true;
      info(
        `watcher: outage confirmed after ${state.failures} consecutive failed probes - ` +
          "autoReconnect disabled, no reconnect attempted",
      );
      return;
    }
    if (frame.reconnect === undefined) {
      state.stoodDown = true;
      const cannot = `watcher: outage confirmed after ${state.failures} consecutive failed probes - cannot toggle (${frame.toggleRefusal ?? "the selected client has no toggle mechanism"}); standing down until the route is reachable again`;
      warn(cannot);
      deps.notify?.(cannot);
      return;
    }
    await runOutage(frame, state.failures);
  }

  async function tick(frame?: WatchFrame): Promise<void> {
    if (state.inFlight) {
      info("watcher: probe tick skipped - reconnect already in flight");
      return;
    }
    const current = frame ?? plan();
    if ("standDown" in current) {
      debug(`watcher: probe tick skipped - ${current.standDown}`);
      return;
    }
    await observe(current, "tick");
  }

  async function signalDistress(reason: string): Promise<void> {
    if (state.inFlight) {
      info(
        `watcher: distress signal (${reason}) ignored - a reconnect attempt is already in flight`,
      );
      return;
    }
    const current = plan();
    if ("standDown" in current) {
      debug(
        `watcher: distress signal (${reason}) ignored - ${current.standDown}`,
      );
      return;
    }
    if (state.stoodDown) {
      info(
        `watcher: distress signal (${reason}) ignored - standing down until the tunnel is reachable again`,
      );
      return;
    }
    info(
      `watcher: distress signal (${reason}) - probing now; a signal alone never toggles`,
    );
    await observe(current, "signal");
  }

  return { tick, signalDistress, state };
}

/** Minimal timer surface so tests can fake scheduling. */
export interface TimerDeps {
  setTimeout: (cb: () => void, ms: number) => { unref?: () => void };
  clearTimeout: (timer: unknown) => void;
}

/**
 * Retry delay when planning itself throws (a programming error, not a
 * settings read - the live source already swallows those). The watcher must
 * survive an unexpected throw in a planner instead of dying silently with no
 * timer left.
 */
const PLAN_FAILURE_RETRY_MS = 60_000;

export interface WatcherHandle {
  stop(): void;
  /** Open the confirmation sequence on an external distress signal. */
  signalDistress(reason: string): void;
}

/**
 * Wire the watcher to a self-rescheduling timer. Every fire re-plans: a
 * stand-down (extension disabled, autoWatch off, client not probe-capable)
 * logs once and reschedules instead of stopping, so re-enabling the monitor
 * takes effect on the next fire without a process restart; a changed probe
 * cadence is picked up on the next schedule. The timer is unref'd when the
 * runtime supports it so it never keeps the process alive by itself; stop()
 * clears it (call from session_shutdown).
 */
export function startTunnelWatcher(
  plan: WatchPlanner,
  deps: WatcherDeps,
  timers: TimerDeps,
): WatcherHandle {
  const watcher = createTunnelWatcher(plan, deps);
  const info = deps.log ?? noop;
  const warn = deps.warn ?? noop;
  const failed = (err: unknown): void => {
    warn(
      `watcher: probe tick failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  };
  let stopped = false;
  let timer: unknown = null;
  let standDownLogged: string | null = null;

  const schedule = (ms: number): void => {
    if (stopped) return;
    const t = timers.setTimeout(fire, ms);
    timer = t;
    if (typeof t.unref === "function") t.unref();
  };

  const fire = (): void => {
    if (stopped) return;
    let current: WatchPlan;
    try {
      current = plan();
    } catch (err) {
      warn(
        `watcher: plan failed: ${err instanceof Error ? err.message : String(err)} - retrying`,
      );
      schedule(PLAN_FAILURE_RETRY_MS);
      return;
    }
    if ("standDown" in current) {
      if (current.standDown !== standDownLogged) {
        standDownLogged = current.standDown;
        info(`watcher: standing down (${current.standDown})`);
      }
      schedule(current.probeIntervalMs);
      return;
    }
    standDownLogged = null;
    schedule(current.probeIntervalMs);
    void watcher.tick(current).catch(failed);
  };

  // Initial probe: establishes the baseline, and a tunnel that was already
  // down when the extension loaded heals once the sequence confirms.
  fire();

  return {
    stop: () => {
      stopped = true;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
    },
    signalDistress: (reason: string) => {
      if (stopped) return;
      void watcher.signalDistress(reason).catch(failed);
    },
  };
}
