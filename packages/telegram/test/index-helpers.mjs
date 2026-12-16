/**
 * Shared setup and fake-runtime helpers for index.test.mjs and its parts.
 *
 * Owns the file-scoped braid-home pin and the env, poll-wait, fake-pi and
 * log-capture helpers the split test modules import.
 */
import { after } from "node:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { setLogSink } from "../dist/index.js";
import { getUpdatesResult, jsonResponse, makeFakeFetch } from "./fixtures.mjs";
import { waitFor, waitForJson } from "./helpers/poll.mjs";

/**
 * Pin the machine-wide braid tree for the WHOLE file.
 *
 * The extension's poller resolves the tree — the root (BRAID_HOME), the
 * ownership lock, and the session role — and more than a dozen cases here
 * start it. One pin set for the file rather than a per-case window, because
 * the reads keep happening: the pause flag on every poll cycle, the lock path
 * again at the shutdown release, the role on every start attempt. These cases
 * assert and shut the session down outside their factory window, so a per-case
 * pin would hand those reads the live tree, where another pi process's lock
 * refuses the start, a paused owner holds every delivery, and a worker marker
 * refuses the poller outright. The runner pins the same three for the children
 * it spawns (child-env.mjs); a file run on its own inherits them instead.
 * Cases that need a different root still set their own BRAID_HOME via withEnv.
 */
export const PINNED_BRAID_HOME = mkdtempSync(join(tmpdir(), "tg-index-pin-"));
process.env.BRAID_HOME = PINNED_BRAID_HOME;
process.env.BRAID_TG_POLLER_LOCK_FILE = join(
  PINNED_BRAID_HOME,
  "telegram-poller.lock",
);
delete process.env.TELEGRAM_POLLER_LOCK_FILE;
delete process.env.BRAID_SESSION_ROLE;
// The file-scoped pin dir holds the lock every case shares; it goes when the
// last case finishes, so a run leaves tmp as it found it.
after(() => rmSync(PINNED_BRAID_HOME, { recursive: true, force: true }));

/**
 * Wait for an effect the running poller produces, naming a refused start.
 *
 * A refused start is invisible from a delivery wait: the extension reports it
 * through the notify sink, which nothing binds before the first session_start,
 * so the world looks exactly like a slow window. The check runs only on
 * timeout, so wrapping a wait never shifts when the case runs.
 */
/**
 * The tracked record a turn_end handler reads. start() persists it AFTER the
 * wire send lands, so a fixture that emits the turn right after the send is
 * racing the write — wait for the state the next step depends on instead.
 */
export async function waitForTrackedRecord(liveStateFile, timeoutMs = 3000) {
  return waitForJson(
    liveStateFile,
    (state) => typeof state.messageId === "number" && state.messageId > 0,
    timeoutMs,
  );
}

export async function waitForPollerEffect(what, predicate, timeoutMs) {
  try {
    await waitFor(predicate, timeoutMs);
  } catch (error) {
    throw new Error(
      `${what}: a refused poller start looks the same — a live pid holds the ` +
        "machine-wide ownership lock, the session role is worker, or no braid " +
        "root resolves",
      { cause: error },
    );
  }
}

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
  // Sync closure: close the window synchronously (legacy contract). Async
  // closure (the async extension factory): keep the env open until it settles.
  if (result && typeof result.then === "function") {
    return result.finally(restore);
  }
  restore();
  return result;
}

/** Minimal pi-like surface the factory touches
 *  (registerTool/registerCommand/on/sendUserMessage; multiple handlers per event
 *  like pi-core's loader — the factory now registers both a session_start sink
 *  binder and session_shutdown sink clearer + poller cleanup). */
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

/** Fake fetch answering every request with an empty getUpdates result (records calls). */
export function emptyUpdatesFetch() {
  return makeFakeFetch(async () => jsonResponse(getUpdatesResult([])));
}

export function tmpStateFile(prefix) {
  return join(
    tmpdir(),
    `tg-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    "telegram-state.json",
  );
}

/**
 * A braid root with no control-placement record in it.
 *
 * The record lives beside the pause state (lib/state-paths.ts), and this file
 * pins ONE braid root for every case. A case asserting the POST — the first
 * placement in a chat — therefore needs its own empty root: a boot that finds
 * the record left by an earlier case edits that message instead, which is the
 * cross-restart behaviour the placement record exists for. Nested in the
 * file's pin so the after() hook still removes it.
 */
export function freshControlRoot(name) {
  const dir = join(PINNED_BRAID_HOME, `ctrl-${name}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * A throwaway directory for a test that would otherwise resolve a braid
 * default into the live tree (media downloads, live-update state).
 */
export function tmpDir(prefix) {
  return join(
    tmpdir(),
    `tg-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
}

/** Swap the console methods with recorders for the duration of fn, returning the recorded calls. */
export function withConsole(fn) {
  const calls = [];
  const record =
    (method) =>
    (...args) =>
      calls.push({ method, args });
  const saved = {
    debug: console.debug,
    info: console.info,
    warn: console.warn,
    error: console.error,
  };
  console.debug = record("debug");
  console.info = record("info");
  console.warn = record("warn");
  console.error = record("error");
  try {
    const result = fn();
    return result && typeof result.then === "function"
      ? result.then(() => calls)
      : calls;
  } finally {
    console.debug = saved.debug;
    console.info = saved.info;
    console.warn = saved.warn;
    console.error = saved.error;
  }
}

/** Run fn with a recording notify sink bound; restores (clears) the sink after. */
export function withSink(fn) {
  const calls = [];
  setLogSink((message, type) => calls.push({ message, type }));
  try {
    fn();
    return calls;
  } finally {
    setLogSink(undefined);
  }
}
