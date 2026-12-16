/**
 * Shared fixtures and constants for poller-guard.test.mjs: the env-override
 * harness, fake ExtensionAPI, tmp lock paths, fake fetch, lock pre-writer,
 * boot-identity probes, fixed clock, and the durability child script.
 * Exports only; asserts nothing on its own.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  ENV_CHAT_ID,
  ENV_POLLER_LOCK_FILE,
  ENV_STATE_FILE,
  ENV_SESSION_ROLE,
  ENV_TOKEN,
} from "../../dist/index.js";
import { readBootIdentity } from "../../dist/lib/poller-lock.js";
import { BOT_TOKEN, jsonResponse, makeFakeFetch } from "../fixtures.mjs";

export const FOREIGN_PID = 424242;

/** Set process.env for the duration of fn, restoring every prior value after. */
export function withEnv(pairs, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(pairs)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  let result;
  try {
    result = fn();
  } catch (error) {
    restore();
    throw error;
  }
  if (result && typeof result.then === "function") {
    return result.finally(restore);
  }
  restore();
  return result;
}

/** Minimal pi-like surface the factory touches (same shape as index.test.mjs). */
export function makeFakePi() {
  const handlers = new Map();
  const messages = [];
  const commands = [];
  const pi = {
    tools: [],
    handlers,
    messages,
    commands,
    registerTool: (tool) => pi.tools.push(tool),
    registerCommand: (name, options) => pi.commands.push({ name, ...options }),
    sendUserMessage: (...args) => messages.push(args),
    on: (event, fn) =>
      handlers.set(event, [...(handlers.get(event) ?? []), fn]),
    emit: (event, ...args) => {
      for (const fn of handlers.get(event) ?? []) fn(...args);
    },
  };
  return pi;
}

export function tmpPath(prefix) {
  const dir = join(
    tmpdir(),
    `tg-guard-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(dir, { recursive: true });
  return join(dir, "state.json");
}

export function tmpLockFile(prefix) {
  return tmpPath(`lock-${prefix}`);
}

/** Fake fetch answering every request with an empty getUpdates result. */
export function emptyUpdatesFetch() {
  return makeFakeFetch(async () => jsonResponse({ ok: true, result: [] }));
}

/** Base env every factory test needs: token, tmp state, tmp lock, chat id. */
export function baseEnv(overrides = {}) {
  return {
    [ENV_TOKEN]: BOT_TOKEN,
    TELEGRAM_BOT_TOKEN: undefined,
    [ENV_STATE_FILE]: tmpPath("state"),
    TELEGRAM_STATE_FILE: undefined,
    [ENV_POLLER_LOCK_FILE]: tmpLockFile("default"),
    TELEGRAM_POLLER_LOCK_FILE: undefined,
    [ENV_CHAT_ID]: "999888777",
    TELEGRAM_CHAT_ID: undefined,
    [ENV_SESSION_ROLE]: undefined,
    BRAID_TG_LIVE_UPDATE_STATE_FILE: tmpPath("live"),
    ...overrides,
  };
}

/** Pre-write a lock file as if `info` holds it. */
export function writeLock(path, info) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(info));
}

export const BOOT_SESSION_UUID = "A2F478FA-7864-406D-9A4E-484D555A2166";
export const BOOTTIME_BEFORE =
  "{ sec = 1793526081, usec = 327947 } Sun Nov  1 12:41:21 2026";
export const BOOTTIME_AFTER =
  "{ sec = 1793526079, usec = 405286 } Sun Nov  1 12:41:19 2026";

/** Probes shaped like a darwin host: no procfs, sysctl answers both names. */
export function darwinProbes({ bootSessionUuid, boottime }) {
  return {
    readProcBootId: () => undefined,
    readSysctl: (name) => {
      if (name === "kern.bootsessionuuid") return bootSessionUuid;
      if (name === "kern.boottime") return boottime;
      return undefined;
    },
  };
}

/** The identity a process composes, spelled as resolveInstanceId spells it. */
export function instanceIdOf(probes) {
  return `${hostname()}:${readBootIdentity(probes)}`;
}

export const INSTANCE = "testhost:test-boot";
export const FOREIGN_INSTANCE = "otherhost:other-boot";
export const IMPOSSIBLE_PID = 99999999; // beyond every real pid_max
export const OTHER_PID = process.pid + 1; // a different pid than ours
export const CLOCK = 1_700_000_000_000;

/** Fixed clock: heartbeat freshness is a subtraction, not a sleep. */
export function fixedClock(start = CLOCK) {
  let at = start;
  return {
    now: () => at,
    set: (value) => {
      at = value;
    },
  };
}

export function tmpDir(prefix) {
  const dir = join(
    tmpdir(),
    `tg-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Root writes through a read-only directory, so the refusal cannot be staged. */
export const ROOT_WRITES_ANYWHERE =
  typeof process.getuid === "function" && process.getuid() === 0
    ? "running as root: a read-only directory still accepts writes"
    : false;

/**
 * The child's script: acquire, deny both halves of the write, let at least two
 * beats fail, then repair and report. It prints one JSON line per phase, so the
 * parent asserts what the process saw and whether it lived to say it.
 */
export function beatFixtureScript(moduleUrl, dir, path) {
  return `
import { chmodSync, readFileSync } from "node:fs";
import { acquirePollerLock, startPollerHeartbeat } from ${JSON.stringify(moduleUrl)};

const dir = ${JSON.stringify(dir)};
const path = ${JSON.stringify(path)};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const acquired = acquirePollerLock(path, { pid: process.pid });
if (!acquired.ok) {
  console.error("acquire refused: " + acquired.reason);
  process.exit(3);
}
const before = readFileSync(path, "utf8");
chmodSync(path, 0o400);
chmodSync(dir, 0o500);
const beat = startPollerHeartbeat(path, { intervalMs: 20 });
await pause(90);
console.log(JSON.stringify({
  phase: "blocked",
  lastError: beat.lastError ? beat.lastError.code : null,
  recordIntact: readFileSync(path, "utf8") === before,
}));
chmodSync(dir, 0o700);
chmodSync(path, 0o600);
await pause(120);
const after = JSON.parse(readFileSync(path, "utf8"));
console.log(JSON.stringify({
  phase: "repaired",
  lastError: beat.lastError ? beat.lastError.code : null,
  heartbeatAdvanced: after.heartbeatAt > JSON.parse(before).heartbeatAt,
}));
beat.stop();
`;
}
