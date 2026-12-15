/**
 * Reconnect tests: the disconnect/connect sequence per toggle mechanism,
 * timeout and probe-before-toggle paths, the route-dead refusal, the
 * inter-process lock (shared refusal and TTL), and the log sink.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createLogFileSink } from "../log-file.ts";
import { acquireLock, DEFAULT_LOCK_TTL_MS } from "../lock.ts";
import { reconnectTunnel, type Deps } from "../tunnel.ts";
import {
  baseOpts,
  check,
  countCalls,
  LINK_TOGGLE,
  lockPath,
  makeDeps,
  NE_PROFILE_TOGGLE,
  TMP_DIR,
  waitFor,
} from "./harness.ts";

console.log("reconnect: sequence and success (deep-link mechanism)");
{
  const { deps, calls, sleeps } = makeDeps({
    ncStatus: "Disconnected",
    curlCode: "000",
    appExit: 0,
    extExit: 0,
    connectAfterProbes: 2, // first probe still Disconnected, second Connected
    connectFlipsRoute: true, // the deep-link cycle brings the route back
  });
  const r = await reconnectTunnel(
    {
      ...baseOpts,
      toggle: LINK_TOGGLE,
      disconnectDelayMs: 2000,
      connectTimeoutMs: 30000,
      pollIntervalMs: 100,
      lockFile: lockPath("sequence"),
    },
    deps,
  );
  check("reconnect ok", r.ok, r.reason);
  check(
    "disconnect link opened",
    calls.some((c) => c === `open ${LINK_TOGGLE.disconnect}`),
  );
  check(
    "connect link opened",
    calls.some((c) => c === `open ${LINK_TOGGLE.connect}`),
  );
  check(
    "disconnect before connect",
    calls.indexOf(`open ${LINK_TOGGLE.disconnect}`) <
      calls.indexOf(`open ${LINK_TOGGLE.connect}`),
  );
  check(
    "sleep between disconnect and connect",
    sleeps.length >= 1 && sleeps[0] === 2000,
    `sleeps=${sleeps.join(",")}`,
  );
  check("final probe Connected", r.final?.profileStatus === "Connected");
}

console.log("reconnect: the NE-profile mechanism drives scutil, not links");
{
  const { deps, calls } = makeDeps({
    ncStatus: "Disconnected",
    curlCode: "000",
    appExit: 0,
    extExit: 0,
    startFlipsProfile: true,
    startFlipsRoute: true,
  });
  const r = await reconnectTunnel(
    {
      ...baseOpts,
      toggle: NE_PROFILE_TOGGLE,
      disconnectDelayMs: 1,
      connectTimeoutMs: 200,
      pollIntervalMs: 5,
      lockFile: lockPath("mechanism"),
    },
    deps,
  );
  check("reconnect ok", r.ok, r.reason);
  check(
    "profile stopped before it is started",
    calls.indexOf("scutil --nc stop TestTunnel") >= 0 &&
      calls.indexOf("scutil --nc stop TestTunnel") <
        calls.indexOf("scutil --nc start TestTunnel"),
    calls.join(","),
  );
  check(
    "no deep link was opened",
    calls.every((c) => !c.startsWith("open ")),
    calls.join(","),
  );
}

console.log("reconnect: timeout when tunnel never comes up");
{
  const { deps } = makeDeps({
    ncStatus: "Disconnected",
    curlCode: "000",
    appExit: 0,
    extExit: 0,
  });
  const r = await reconnectTunnel(
    {
      ...baseOpts,
      toggle: LINK_TOGGLE,
      disconnectDelayMs: 10,
      connectTimeoutMs: 250,
      pollIntervalMs: 50,
      lockFile: lockPath("timeout"),
    },
    deps,
  );
  check("reconnect not ok", !r.ok, r.reason);
  check("final probe still down", r.final?.down === true);
  check("made multiple attempts", r.attempts >= 2, `attempts=${r.attempts}`);
}

console.log("reconnect: probe-before-toggle skips an up tunnel");
{
  const { deps, calls } = makeDeps({
    ncStatus: "Connected",
    curlCode: "302",
    appExit: 0,
    extExit: 0,
  });
  const r = await reconnectTunnel(
    {
      ...baseOpts,
      toggle: LINK_TOGGLE,
      disconnectDelayMs: 5,
      connectTimeoutMs: 100,
      pollIntervalMs: 5,
      lockFile: lockPath("skip"),
    },
    deps,
  );
  check("ok", r.ok, r.reason);
  check("skipped", r.skipped === true, r.reason);
  check(
    "no toggle command ran",
    calls.every(
      (c) => !c.startsWith("open ") && !c.startsWith("scutil --nc stop"),
    ),
    calls.join(","),
  );
  check("final probe up", r.final !== null && !r.final.down);
}

console.log("reconnect: route still dead after the toggle is not success");
{
  const { deps, calls } = makeDeps({
    ncStatus: "Disconnected",
    curlCode: "000",
    appExit: 0,
    extExit: 0,
    connectFlipsProfile: true, // the app reports Connected, the route stays dead
  });
  const r = await reconnectTunnel(
    {
      ...baseOpts,
      toggle: LINK_TOGGLE,
      disconnectDelayMs: 1,
      connectTimeoutMs: 60,
      pollIntervalMs: 5,
      lockFile: lockPath("routedeadd"),
    },
    deps,
  );
  check("not ok", !r.ok, r.reason);
  check(
    "route is the reason",
    /route still unreachable/.test(r.reason),
    r.reason,
  );
  check(
    "final is a route-only drop",
    r.final?.routeOnlyDrop === true,
    String(r.final?.profileStatus),
  );
  check(
    "toggle was attempted (pre-probe found it down)",
    calls.some((c) => c === `open ${LINK_TOGGLE.disconnect}`),
  );
}

console.log(
  "lock: concurrent reconnect cycles serialize; the second is refused",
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
  const firstDisconnectGate = new Promise<void>((resolve) => {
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
        await firstDisconnectGate;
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
    lockFile: lockPath("shared"),
  };
  const first = reconnectTunnel(opts, deps);
  await waitFor(() => fs.existsSync(opts.lockFile));
  const second = await reconnectTunnel(opts, deps);
  check(
    "second refused",
    !second.ok && second.lockHeld === true,
    second.reason,
  );
  check(
    "refusal names the lock",
    second.reason.includes("lock held"),
    second.reason,
  );
  check(
    "second toggled nothing",
    countCalls(env.calls, `open ${LINK_TOGGLE.disconnect}`) === 0,
    env.calls.join(","),
  );
  const release = releaseFirstDisconnect as unknown as () => void;
  release();
  const firstResult = await first;
  check(
    "first cycle completes after release",
    firstResult.ok,
    firstResult.reason,
  );
  check("lockfile removed on release", !fs.existsSync(opts.lockFile));
}

console.log("lock: TTL - fresh refuses, release frees, stale is stolen");
{
  const p = lockPath("ttl");
  const a = acquireLock(p);
  check("first acquire wins", a.acquired);
  const b = acquireLock(p);
  check(
    "fresh lock refuses",
    !b.acquired && /by pid /.test(b.reason),
    b.acquired ? "" : b.reason,
  );
  if (a.acquired) a.release();
  check("release removes the file", !fs.existsSync(p));
  const c = acquireLock(p);
  check("acquirable after release", c.acquired);
  if (c.acquired) c.release();

  fs.writeFileSync(p, JSON.stringify({ pid: 999999, ts: 1000 }));
  const stale = acquireLock(p, { now: () => 1000 + DEFAULT_LOCK_TTL_MS + 1 });
  check("stale lock stolen", stale.acquired);
  check(
    "stolen lock carries our pid",
    (JSON.parse(fs.readFileSync(p, "utf-8")) as { pid: number }).pid ===
      process.pid,
  );
  if (stale.acquired) stale.release();
}

console.log(
  "log sink: append-only, and a broken path disables instead of throwing",
);
{
  const p = path.join(TMP_DIR, "sink", "monitor.log");
  const sink = createLogFileSink(p);
  check("sink created", sink !== null);
  sink?.append("info", "first line");
  sink?.append("warn", "second line");
  const text = fs.readFileSync(p, "utf-8");
  check(
    "both lines appended",
    text.includes("first line") && text.includes("second line"),
    text.trim(),
  );
  check("levels recorded", /\bINFO\b/.test(text) && /\bWARN\b/.test(text));
  check("timestamps recorded", /^\d{4}-\d{2}-\d{2}T/.test(text.trim()));
  check("no path -> no sink", createLogFileSink("") === null);
  const broken = createLogFileSink(path.join(p, "beneath-a-file.log"));
  let threw = false;
  try {
    broken?.append("info", "nope");
  } catch {
    threw = true;
  }
  check("broken sink swallows write errors", !threw && broken !== null);
}
