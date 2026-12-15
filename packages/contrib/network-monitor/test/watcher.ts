/**
 * Watcher tests: the outage state machine over scripted probes - hysteresis at
 * K, the lag reset, cooldown and attempt cap, recovery, route-only drops,
 * route-dead reconnects, probe-only stand-down, and the distress signal.
 */

import {
  createTunnelWatcher,
  probeTunnel,
  reconnectTunnel,
} from "../tunnel.ts";
import {
  baseOpts,
  check,
  countCalls,
  frameOf,
  LINK_TOGGLE,
  lockPath,
  makeDeps,
  mkProbe,
  plannerOf,
  scriptedProbe,
} from "./harness.ts";

// Watcher (autoWatch) tests

console.log("watcher: no toggle at K-1 consecutive failed probes; toggle at K");
{
  const probe = scriptedProbe([false, true, true, true, false]);
  let toggles = 0;
  const w = createTunnelWatcher(
    plannerOf(
      frameOf({
        probe,
        reconnect: async () => {
          toggles += 1;
          return { ok: true, attempts: 1, final: null, reason: "injected" };
        },
        settings: {
          outageThreshold: 3,
          maxAttemptsPerOutage: 1,
          reconnectCooldownMs: 1,
        },
      }),
    ),
    { sleep: async () => {}, log: () => {} },
  );
  await w.tick(); // baseline up
  await w.tick(); // failure 1/3
  check("one failed probe does not toggle", toggles === 0, String(toggles));
  check("the streak is open", w.state.failures === 1 && w.state.confirming);
  await w.tick(); // failure 2/3
  check("two failed probes do not toggle", toggles === 0, String(toggles));
  check(
    "still below the threshold",
    w.state.failures === 2 && w.state.confirming,
  );
  await w.tick(); // failure 3/3 -> toggle
  check("the K-th failed probe toggles", toggles === 1, String(toggles));
  check(
    "verified recovery resets the streak",
    w.state.failures === 0 && !w.state.confirming && !w.state.lastDown,
  );
}

console.log(
  "watcher: a lag (a reachable probe) resets the streak; the second outage starts over",
);
{
  const probe = scriptedProbe([true, true, false, true, true, true, false]);
  let toggles = 0;
  const w = createTunnelWatcher(
    plannerOf(
      frameOf({
        probe,
        reconnect: async () => {
          toggles += 1;
          return { ok: true, attempts: 1, final: null, reason: "injected" };
        },
        settings: { maxAttemptsPerOutage: 1, reconnectCooldownMs: 1 },
      }),
    ),
    { sleep: async () => {}, log: () => {} },
  );
  await w.tick(); // failure 1
  await w.tick(); // failure 2
  await w.tick(); // reachable again: the lag was not an outage
  check("the streak reset on the reachable probe", w.state.failures === 0);
  check("nothing toggled through the lag", toggles === 0, String(toggles));
  await w.tick(); // failure 1 of the next streak
  await w.tick(); // failure 2
  check(
    "the previous streak does not count toward the new one",
    toggles === 1 ? false : w.state.failures === 2,
    `toggles=${toggles} failures=${w.state.failures}`,
  );
  await w.tick(); // failure 3 -> toggle
  check("the new outage toggles at K", toggles === 1, String(toggles));
}

console.log(
  "watcher: cooldown between attempts, attempt cap, warn after cap, no hammering",
);
{
  const env = makeDeps({
    ncStatus: "Disconnected",
    curlCode: "000",
    appExit: 0,
    extExit: 0,
  });
  const warn: string[] = [];
  const notices: string[] = [];
  const w = createTunnelWatcher(
    plannerOf(
      frameOf({
        probe: () => probeTunnel(baseOpts, env.deps),
        reconnect: () =>
          reconnectTunnel(
            {
              ...baseOpts,
              toggle: LINK_TOGGLE,
              disconnectDelayMs: 1,
              connectTimeoutMs: 0,
              pollIntervalMs: 5,
              lockFile: lockPath("watch-cap"),
            },
            env.deps,
          ),
        settings: {
          outageThreshold: 1,
          maxAttemptsPerOutage: 3,
          reconnectCooldownMs: 500,
        },
      }),
    ),
    {
      sleep: env.deps.sleep,
      log: () => {},
      warn: (m) => warn.push(m),
      notify: (m) => notices.push(m),
    },
  );
  await w.tick(); // baseline down at threshold 1 -> outage, 3 attempts
  check(
    "exactly maxAttempts reconnect flows",
    countCalls(env.calls, `open ${LINK_TOGGLE.disconnect}`) === 3,
  );
  check(
    "cooldown sleep between attempts",
    env.sleeps.filter((s) => s === 500).length === 2,
  );
  check(
    "warn logged after cap",
    warn.length === 1 && /persists after 3/.test(warn[0]),
    warn.join("|"),
  );
  check(
    "attempts capped and stood down",
    w.state.attempts === 3 && w.state.lastDown === true && w.state.stoodDown,
  );
  await w.tick(); // still down, no transition -> no action
  check(
    "no hammering on later down probes",
    countCalls(env.calls, `open ${LINK_TOGGLE.disconnect}`) === 3,
  );
  check("no second warn", warn.length === 1);
  check(
    "stand-down surfaced to the TUI",
    notices.length === 1 && /standing down/.test(notices[0]),
    notices.join("|"),
  );
}

console.log(
  "watcher: DOWN->UP resets attempt counter; second outage re-attempts",
);
{
  const env = makeDeps({
    ncStatus: "Disconnected",
    curlCode: "000",
    appExit: 0,
    extExit: 0,
  });
  const warn: string[] = [];
  let reconnectCalls = 0;
  const w = createTunnelWatcher(
    plannerOf(
      frameOf({
        probe: () => probeTunnel(baseOpts, env.deps),
        reconnect: async () => {
          reconnectCalls += 1;
          return {
            ok: false,
            attempts: 0,
            final: null,
            reason: "injected failure",
          };
        },
        settings: {
          outageThreshold: 1,
          maxAttemptsPerOutage: 2,
          reconnectCooldownMs: 10,
        },
      }),
    ),
    {
      sleep: env.deps.sleep,
      log: () => {},
      warn: (m) => warn.push(m),
    },
  );
  await w.tick(); // baseline down -> outage: 2 attempts
  check("first outage attempts", reconnectCalls === 2, String(reconnectCalls));
  env.setNcStatus("Connected");
  env.setCurlCode("302"); // recovery means the route answers again
  await w.tick(); // DOWN->UP -> recovery, reset
  check(
    "attempts reset on recovery",
    w.state.attempts === 0 && w.state.lastDown === false && !w.state.stoodDown,
  );
  env.setNcStatus("Disconnected");
  env.setCurlCode("000");
  await w.tick(); // UP->DOWN -> fresh outage
  check(
    "second outage re-attempts",
    reconnectCalls === 4,
    String(reconnectCalls),
  );
  check(
    "second outage capped again",
    w.state.attempts === 2 && warn.length === 2,
  );
}

console.log(
  "watcher: route-only drop triggers the outage path; recovery resets it",
);
{
  const env = makeDeps({
    ncStatus: "Connected",
    curlCode: "000",
    appExit: 0,
    extExit: 0,
  });
  let reconnectCalls = 0;
  const w = createTunnelWatcher(
    plannerOf(
      frameOf({
        probe: () => probeTunnel(baseOpts, env.deps),
        reconnect: async () => {
          reconnectCalls += 1;
          env.setCurlCode("302"); // the toggle cycle restored the route
          return { ok: true, attempts: 1, final: null, reason: "test" };
        },
        settings: {
          outageThreshold: 1,
          maxAttemptsPerOutage: 1,
          reconnectCooldownMs: 10,
        },
      }),
    ),
    { sleep: env.deps.sleep, log: () => {} },
  );
  const baseline = await probeTunnel(baseOpts, env.deps);
  check(
    "probe is a route-only drop",
    baseline.routeOnlyDrop &&
      baseline.down &&
      baseline.profileStatus === "Connected",
  );
  await w.tick();
  check("route-only drop triggered the outage path", reconnectCalls === 1);
  check(
    "recovered when the route returned",
    w.state.lastDown === false && w.state.attempts === 0,
  );
}

console.log(
  "watcher: a route-dead reconnect is not success; stand-down reaches the TUI",
);
{
  const env = makeDeps({
    ncStatus: "Disconnected",
    curlCode: "000",
    appExit: 0,
    extExit: 0,
    connectFlipsProfile: true, // the profile heals, the route stays dead
  });
  const warn: string[] = [];
  const notices: string[] = [];
  const w = createTunnelWatcher(
    plannerOf(
      frameOf({
        probe: () => probeTunnel(baseOpts, env.deps),
        reconnect: () =>
          reconnectTunnel(
            {
              ...baseOpts,
              toggle: LINK_TOGGLE,
              disconnectDelayMs: 1,
              connectTimeoutMs: 20,
              pollIntervalMs: 5,
              lockFile: lockPath("watch-routedeadd"),
            },
            env.deps,
          ),
        settings: {
          outageThreshold: 1,
          maxAttemptsPerOutage: 1,
          reconnectCooldownMs: 10,
        },
      }),
    ),
    {
      sleep: env.deps.sleep,
      log: () => {},
      warn: (m) => warn.push(m),
      notify: (m) => notices.push(m),
    },
  );
  await w.tick();
  check("still down after a route-dead reconnect", w.state.lastDown === true);
  check(
    "warn after cap",
    warn.length === 1 && /persists after 1/.test(warn[0]),
    warn.join("|"),
  );
  check(
    "stand-down surfaced to the TUI",
    notices.length === 1 && /standing down/.test(notices[0]),
    notices.join("|"),
  );
}

console.log(
  "watcher: a probe-only client confirms the outage and stands down without toggling",
);
{
  const warn: string[] = [];
  const w = createTunnelWatcher(
    plannerOf(
      frameOf({
        probe: scriptedProbe([true, true, true]),
        toggleRefusal: 'Client "incy" is not operable: no bundleId',
        settings: { outageThreshold: 1 },
      }),
    ),
    { sleep: async () => {}, log: () => {}, warn: (m) => warn.push(m) },
  );
  await w.tick();
  check("stood down instead of toggling", w.state.stoodDown);
  check(
    "the refusal is in the warning",
    warn.length === 1 && warn[0].includes("no bundleId"),
    warn.join("|"),
  );
}

console.log(
  "watcher: a distress signal opens the confirmation sequence and never toggles alone",
);
{
  let probeCalls = 0;
  let reconcile = 0;
  const states = [false, true, true, true, false]; // up, then down, then heals
  const w = createTunnelWatcher(
    plannerOf(
      frameOf({
        probe: async () => {
          const down = states[Math.min(probeCalls, states.length - 1)] ?? false;
          probeCalls += 1;
          return mkProbe(down);
        },
        reconnect: async () => {
          reconcile += 1;
          return { ok: true, attempts: 1, final: null, reason: "injected" };
        },
        settings: { maxAttemptsPerOutage: 1, reconnectCooldownMs: 1 },
      }),
    ),
    { sleep: async () => {}, log: () => {} },
  );
  await w.tick(); // baseline up
  check("baseline probe ran", probeCalls === 1 && w.state.failures === 0);
  await w.signalDistress("agent run aborted (provider abort)");
  check("the signal probed immediately", probeCalls === 2, String(probeCalls));
  check(
    "the signal alone counted one failed probe",
    w.state.failures === 1 && w.state.confirming,
  );
  check("the signal alone toggled nothing", reconcile === 0, String(reconcile));
  await w.tick(); // failure 2
  check("still no toggle below K", reconcile === 0, String(reconcile));
  await w.tick(); // failure 3 -> toggle
  check("K failed probes toggle", reconcile === 1, String(reconcile));
  check(
    "a signal after the recovery resets the streak",
    w.state.failures === 0,
  );
}
