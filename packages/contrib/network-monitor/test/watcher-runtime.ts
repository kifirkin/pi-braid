/**
 * Watcher runtime tests: a distress signal while stood down, concurrent outage
 * cycles serialized on the lock, the timer loop across stand-down and live
 * settings, the in-flight guard, and a throwing planner.
 */

import * as fs from "node:fs";
import {
  createTunnelWatcher,
  probeTunnel,
  reconnectTunnel,
  startTunnelWatcher,
  type Deps,
  type ReconnectOutcome,
  type WatcherDeps,
} from "../tunnel.ts";
import {
  baseOpts,
  check,
  countCalls,
  countingProbe,
  flush,
  frameOf,
  LINK_TOGGLE,
  lockPath,
  makeDeps,
  mkProbe,
  plannerOf,
  scriptedProbe,
  waitFor,
} from "./harness.ts";

console.log(
  "watcher: a distress signal while stood down is ignored, not a retrigger",
);
{
  const probe = countingProbe(scriptedProbe([true]));
  const w = createTunnelWatcher(
    plannerOf(
      frameOf({
        probe: probe.probe,
        reconnect: async () => ({
          ok: false,
          attempts: 0,
          final: null,
          reason: "injected",
        }),
        settings: {
          outageThreshold: 1,
          maxAttemptsPerOutage: 1,
          reconnectCooldownMs: 1,
        },
      }),
    ),
    { sleep: async () => {}, log: () => {}, warn: () => {} },
  );
  await w.tick(); // outage: one attempt, then stood down
  check("stood down", w.state.stoodDown);
  const before = probe.calls();
  await w.signalDistress("agent run aborted");
  check("the signal probed nothing", probe.calls() === before);
}

console.log(
  "watcher: concurrent outage cycles serialize on the lock; the second logs lock held",
);
{
  const env = makeDeps({
    ncStatus: "Disconnected",
    curlCode: "000",
    appExit: 0,
    extExit: 0,
    connectFlipsProfile: true,
    connectFlipsRoute: true,
  });
  let releaseFirstDisconnect: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => {
    releaseFirstDisconnect = resolve;
  });
  let disconnectCalls = 0;
  const deps: Deps = {
    exec: async (cmd, args) => {
      if (
        cmd === "open" &&
        args[0] === LINK_TOGGLE.disconnect &&
        disconnectCalls++ === 0
      ) {
        await gate;
      }
      return env.deps.exec(cmd, args);
    },
    sleep: env.deps.sleep,
  };
  const opts = {
    ...baseOpts,
    toggle: LINK_TOGGLE,
    disconnectDelayMs: 1,
    connectTimeoutMs: 200,
    pollIntervalMs: 5,
    lockFile: lockPath("watch-serial"),
  };
  const outcomes: ReconnectOutcome[] = [];
  const logB: string[] = [];
  const frame = frameOf({
    probe: () => probeTunnel(baseOpts, deps),
    reconnect: () => reconnectTunnel(opts, deps),
    settings: {
      outageThreshold: 1,
      maxAttemptsPerOutage: 1,
      reconnectCooldownMs: 10,
    },
  });
  const watcherA = createTunnelWatcher(() => frame, {
    sleep: env.deps.sleep,
    log: () => {},
  });
  const watcherB = createTunnelWatcher(
    () =>
      frameOf({
        probe: () => probeTunnel(baseOpts, deps),
        reconnect: async () => {
          const outcome = await reconnectTunnel(opts, deps);
          outcomes.push(outcome);
          return outcome;
        },
        settings: {
          outageThreshold: 1,
          maxAttemptsPerOutage: 1,
          reconnectCooldownMs: 10,
        },
      }),
    {
      sleep: env.deps.sleep,
      log: (m) => logB.push(m),
    },
  );
  const tickA = watcherA.tick(); // holds the lock, parked on the gated disconnect
  await waitFor(() => fs.existsSync(opts.lockFile));
  await watcherB.tick(); // refused: one attempt, capped, stands down
  check(
    "second cycle refused on the lock",
    outcomes.length === 1 && outcomes[0].lockHeld === true,
    JSON.stringify(outcomes),
  );
  check(
    "second cycle logged lock held",
    logB.some((m) => m.includes("lock held")),
    logB.join("|"),
  );
  check(
    "second cycle toggled nothing",
    countCalls(env.calls, `open ${LINK_TOGGLE.disconnect}`) === 0,
    env.calls.join(","),
  );
  const release = releaseFirstDisconnect as unknown as () => void;
  release();
  await tickA;
  check("first cycle recovered", watcherA.state.lastDown === false);
  check(
    "lockfile released after the first cycle",
    !fs.existsSync(opts.lockFile),
  );
}

console.log(
  "watcher timer: a stand-down creates no probe, and live settings resume it",
);
{
  const created: number[] = [];
  const cleared: unknown[] = [];
  let fireCb: (() => void) | undefined;
  const timers = {
    created,
    cleared,
    setTimeout: (cb: () => void, ms: number) => {
      fireCb = cb;
      created.push(ms);
      return {};
    },
    clearTimeout: (t: unknown) => {
      cleared.push(t);
    },
  };
  let mode: "off" | "run" = "off";
  let probeCalls = 0;
  const deps: WatcherDeps = {
    sleep: async () => {},
    log: () => {},
  };
  const planner = () =>
    mode === "off"
      ? {
          standDown: "autoWatch is off in settings",
          probeIntervalMs: 1234,
        }
      : frameOf({
          probe: async () => {
            probeCalls += 1;
            return mkProbe(false);
          },
          reconnect: async () => ({
            ok: true,
            attempts: 0,
            final: null,
            reason: "test",
          }),
        });
  const handle = startTunnelWatcher(planner, deps, timers);
  await flush();
  check("no probe while standing down", probeCalls === 0, String(probeCalls));
  check(
    "timer scheduled at the stand-down cadence",
    created.length === 1 && created[0] === 1234,
  );
  mode = "run";
  (fireCb as unknown as () => void)();
  await flush();
  check("the next fire probes once the setting flips", probeCalls === 1);
  check(
    "timer scheduled at the frame cadence",
    created.length === 2 && created[1] === 90_000,
  );
  handle.signalDistress("test signal");
  await flush();
  check("the handle exposes the distress seam", probeCalls === 2);
  handle.stop();
  check("stop clears the timer", cleared.length === 1);
  const afterStop = created.length;
  (fireCb as unknown as () => void)();
  await flush();
  check(
    "a fired timer after stop does nothing",
    created.length === afterStop && probeCalls === 2,
  );
}

console.log("watcher: in-flight guard skips probe ticks during reconnect");
{
  let probeCalls = 0;
  let reconnectCalls = 0;
  let probeDown = true;
  let releaseReconnect: (() => void) | null = null;
  const info: string[] = [];
  const w = createTunnelWatcher(
    plannerOf(
      frameOf({
        probe: async () => {
          probeCalls += 1;
          return mkProbe(probeDown);
        },
        reconnect: async () => {
          reconnectCalls += 1;
          await new Promise<void>((resolve) => {
            releaseReconnect = resolve;
          });
          return { ok: true, attempts: 1, final: null, reason: "released" };
        },
        settings: { outageThreshold: 1 },
      }),
    ),
    {
      sleep: async () => {},
      log: (m) => info.push(m),
    },
  );
  const first = w.tick(); // down → outage starts, reconnect hangs
  await flush();
  check("reconnect in flight", w.state.inFlight && reconnectCalls === 1);
  await w.tick(); // probe tick while in flight → skipped
  check("skipped tick did not probe", probeCalls === 1, String(probeCalls));
  check("skipped tick did not reconnect", reconnectCalls === 1);
  check(
    "skip logged",
    info.some((m) => m.includes("skipped")),
  );
  probeDown = false;
  const release = releaseReconnect as (() => void) | null; // assigned inside executor; widen past CFA
  release?.();
  await first;
  check("verify-after ran after release", probeCalls === 2, String(probeCalls));
  check(
    "recovered and released inFlight",
    w.state.lastDown === false && !w.state.inFlight,
  );
}

console.log(
  "watcher timer: a planner that throws is logged and retried, never dropped",
);
{
  const created: number[] = [];
  let fireCb: (() => void) | undefined;
  const timers = {
    setTimeout: (cb: () => void, ms: number) => {
      fireCb = cb;
      created.push(ms);
      return {};
    },
    clearTimeout: () => {},
  };
  const warn: string[] = [];
  let planned = 0;
  let probeCalls = 0;
  const handle = startTunnelWatcher(
    () => {
      planned += 1;
      if (planned === 1) throw new Error("planner exploded");
      return frameOf({
        probe: async () => {
          probeCalls += 1;
          return mkProbe(false);
        },
        reconnect: async () => ({
          ok: true,
          attempts: 0,
          final: null,
          reason: "test",
        }),
      });
    },
    { sleep: async () => {}, log: () => {}, warn: (m) => warn.push(m) },
    timers,
  );
  await flush();
  check(
    "the throw is warned about, not swallowed",
    warn.length === 1 && warn[0].includes("planner exploded"),
    warn.join("|"),
  );
  check(
    "the chain reschedules itself",
    created.length === 1 && created[0] === 60_000,
    created.join(","),
  );
  (fireCb as unknown as () => void)();
  await flush();
  check("the next fire probes", probeCalls === 1, String(probeCalls));
  handle.stop();
}
