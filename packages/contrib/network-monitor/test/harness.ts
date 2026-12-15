/**
 * Shared harness for the network-monitor tests: the assertion counter
 * (`checks`, `failures`), the async flush/waitFor helpers, the temp lock
 * paths, the synthetic client fixtures, the fake exec builder and the watcher
 * frame builders. Every test part imports this module; the counter stays
 * private and is read through check() and finish().
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type ToggleMechanism, type TunnelClientAdapter } from "../clients.ts";
import type {
  Deps,
  ExecResult,
  ProbeResult,
  ReconnectOutcome,
  WatchFrame,
  WatcherSettings,
} from "../tunnel.ts";

let failures = 0;
let checks = 0;

function check(name: string, cond: boolean, detail?: string): void {
  checks += 1;
  if (!cond) {
    failures += 1;
    console.error(`  FAIL ${name}${detail ? `: ${detail}` : ""}`);
  } else {
    console.log(`  ok ${name}`);
  }
}

/** Flush microtasks deterministically. */
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

async function waitFor(pred: () => boolean, tries = 100): Promise<void> {
  for (let i = 0; i < tries && !pred(); i += 1) await flush();
}

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "nm-test-locks-"));
const lockPath = (name: string): string => path.join(TMP_DIR, `${name}.lock`);

const firstLine = (text: string): string => text.split("\n")[0] ?? "";

function countCalls(calls: string[], entry: string): number {
  return calls.filter((c) => c === entry).length;
}

function ok(code: number, stdout = ""): ExecResult {
  return { stdout, stderr: "", code };
}

/** Synthetic client facts used by the mechanism tests (no vendor name). */
const FACTS = {
  displayName: "TestTunnel",
  bundleId: "test.bundle.id",
  profileName: "TestTunnel",
  appProcess: "testtunnel",
  extensionProcess: "test.bundle.id.ext",
};

/** Synthetic clients used by the adapter-shape tests. */
const LINK_TOGGLE: Extract<ToggleMechanism, { kind: "link" }> = {
  kind: "link",
  connect: "testtunnel://connect",
  disconnect: "testtunnel://disconnect",
};
const NE_PROFILE_TOGGLE: Extract<ToggleMechanism, { kind: "ne-profile" }> = {
  kind: "ne-profile",
  profile: "TestTunnel",
};

/** A plain adapter for shape tests; overrides select the capability gaps. */
function adapterOf(
  overrides: Partial<TunnelClientAdapter>,
): TunnelClientAdapter {
  return {
    id: "happ",
    displayName: "Fixture",
    bundleId: FACTS.bundleId,
    profileName: FACTS.profileName,
    appProcess: FACTS.appProcess,
    extensionProcess: FACTS.extensionProcess,
    toggle: LINK_TOGGLE,
    validation: "fixture",
    installHint: null,
    ...overrides,
  };
}

/** Two app-owned NE profiles with OS-assigned names; the live one second. */
const TWO_PROFILE_LIST = [
  `* (Connected)      00000000-0000-4000-8000-000000000002 VPN (${FACTS.bundleId}) "TestTunnel 2" [VPN:${FACTS.bundleId}]`,
  `* (Disconnected)   00000000-0000-4000-8000-000000000001 VPN (${FACTS.bundleId}) "TestTunnel" [VPN:${FACTS.bundleId}]`,
].join("\n");

/** scutil --nc list output when only the anchor profile exists. */
const ANCHOR_LIST_LINE = `* (Disconnected)   00000000-0000-4000-8000-000000000001 VPN (${FACTS.bundleId}) "TestTunnel" [VPN:${FACTS.bundleId}]`;

interface FakeExecOptions {
  /** scutil first-line status to return (anchor and unlisted profiles). */
  ncStatus: string;
  /** curl http code to return. */
  curlCode: string;
  /** pgrep exit code for the app (-x pattern). */
  appExit: number;
  /** pgrep exit code for the extension (-f pattern). */
  extExit: number;
  /** After this many probe calls, scutil flips to Connected (for reconnect). */
  connectAfterProbes?: number;
  /** `open <fixture connect link>` flips scutil to Connected. */
  connectFlipsProfile?: boolean;
  /** `open <fixture connect link>` flips curl to 302. */
  connectFlipsRoute?: boolean;
  /** `scutil --nc start <profile>` flips scutil to Connected. */
  startFlipsProfile?: boolean;
  /** `scutil --nc start <profile>` flips curl to 302. */
  startFlipsRoute?: boolean;
  /** scutil --nc list output; defaults to the anchor profile alone. */
  ncList?: string;
  /** Per-profile statuses, e.g. a stale anchor beside a live sibling. */
  ncProfiles?: Record<string, string>;
}

function makeDeps(o: FakeExecOptions): {
  deps: Deps;
  calls: string[];
  sleeps: number[];
  setNcStatus: (s: string) => void;
  setCurlCode: (c: string) => void;
} {
  const calls: string[] = [];
  const sleeps: number[] = [];
  let probeCount = 0;
  let ncStatus = o.ncStatus;
  let curlCode = o.curlCode;
  const ncList = o.ncList ?? ANCHOR_LIST_LINE;

  const exec = async (cmd: string, args: string[]): Promise<ExecResult> => {
    calls.push(`${cmd} ${args.join(" ")}`);
    if (cmd === "scutil") {
      if (args[1] === "list") return ok(0, ncList);
      if (args[1] === "start") {
        if (o.startFlipsProfile) ncStatus = "Connected";
        if (o.startFlipsRoute) curlCode = "302";
        return ok(0);
      }
      if (args[1] === "stop") return ok(0);
      probeCount += 1;
      if (
        o.connectAfterProbes !== undefined &&
        probeCount >= o.connectAfterProbes
      ) {
        return ok(0, "Connected\nExtended Status <dictionary> {\n");
      }
      const name = args[2] ?? "";
      const status = o.ncProfiles?.[name] ?? ncStatus;
      return ok(0, `${status}\nExtended Status <dictionary> {\n`);
    }
    if (cmd === "curl") return ok(0, curlCode);
    if (cmd === "pgrep") {
      const isApp = args.includes("-x");
      return ok(isApp ? o.appExit : o.extExit);
    }
    if (cmd === "open") {
      if (args[0] === LINK_TOGGLE.connect) {
        if (o.connectFlipsProfile) ncStatus = "Connected";
        if (o.connectFlipsRoute) curlCode = "302";
      }
      return ok(0);
    }
    throw new Error(`unexpected command: ${cmd}`);
  };
  const sleep = async (ms: number): Promise<void> => {
    sleeps.push(ms);
  };
  return {
    deps: { exec, sleep },
    calls,
    sleeps,
    setNcStatus: (s: string) => {
      ncStatus = s;
    },
    setCurlCode: (c: string) => {
      curlCode = c;
    },
  };
}

const baseOpts = {
  ...FACTS,
  reachabilityUrl: "https://api.telegram.org",
  curlTimeoutSecs: 6,
};

function mkProbe(down: boolean, routeOnlyDrop = false): ProbeResult {
  const status = routeOnlyDrop
    ? "Connected"
    : down
      ? "Disconnected"
      : "Connected";
  return {
    displayName: FACTS.displayName,
    profileStatus: status,
    profileName: FACTS.profileName,
    profileRaw: status,
    profiles: [{ name: FACTS.profileName, status, raw: status }],
    reachabilityCode: down ? "000" : "200",
    reachable: !down,
    appAlive: true,
    extensionAlive: true,
    down,
    routeOnlyDrop,
    detail: down ? "down" : "up",
  };
}

const WATCH_DEFAULTS: WatcherSettings = {
  autoReconnect: true,
  maxAttemptsPerOutage: 3,
  reconnectCooldownMs: 60_000,
  outageThreshold: 3,
};

/** A frame whose probe is scripted; the last state repeats when exhausted. */
function frameOf(o: {
  probe: () => Promise<ProbeResult>;
  reconnect?: () => Promise<ReconnectOutcome>;
  toggleRefusal?: string;
  settings?: Partial<WatcherSettings>;
}): WatchFrame {
  const frame: WatchFrame = {
    probeIntervalMs: 90_000,
    settings: { ...WATCH_DEFAULTS, ...o.settings },
    probe: o.probe,
  };
  if (o.reconnect) frame.reconnect = o.reconnect;
  if (o.toggleRefusal) frame.toggleRefusal = o.toggleRefusal;
  return frame;
}

function scriptedProbe(states: boolean[]): () => Promise<ProbeResult> {
  let i = 0;
  return async () => {
    const down = states[Math.min(i, states.length - 1)] ?? false;
    i += 1;
    return mkProbe(down);
  };
}

function countingProbe(base: () => Promise<ProbeResult>): {
  probe: () => Promise<ProbeResult>;
  calls: () => number;
} {
  let n = 0;
  return {
    probe: async () => {
      n += 1;
      return base();
    },
    calls: () => n,
  };
}

const plannerOf = (frame: WatchFrame) => () => frame;

/** Print the totals and fail the process when any check failed. */
export function finish(): void {
  console.log(`\n${checks} checks, ${failures} failures`);
  if (failures > 0) process.exit(1);
}

export {
  check,
  flush,
  waitFor,
  TMP_DIR,
  lockPath,
  firstLine,
  countCalls,
  FACTS,
  LINK_TOGGLE,
  NE_PROFILE_TOGGLE,
  adapterOf,
  TWO_PROFILE_LIST,
  makeDeps,
  baseOpts,
  mkProbe,
  frameOf,
  scriptedProbe,
  countingProbe,
  plannerOf,
};
