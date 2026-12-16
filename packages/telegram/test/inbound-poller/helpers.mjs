/**
 * Shared harness for inbound-poller.test.mjs: the per-test state-file path,
 * the poller factory, the persisted-state reader, the log spy, and the fake
 * clock. Exports only; asserts nothing on its own.
 */
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createInboundPoller } from "../../dist/lib/inbound-poller.js";
import { BOT_TOKEN } from "../fixtures.mjs";

// One state file per test: the entry's beforeEach resets this path before
// every case, and callers read it through getStateFile().
let stateFile;

export function resetStateFile() {
  const dir = mkdtempSync(join(tmpdir(), "tg-poller-"));
  stateFile = join(dir, "state.json");
}

export function getStateFile() {
  return stateFile;
}

export function makePoller({
  fetchFn,
  allowedUsers = [],
  bootstrap = true,
} = {}) {
  const injected = [];
  const failRemaining = new Map(); // updateId -> remaining failures
  return {
    injected,
    /** Make the next `times` injections of this updateId throw. */
    setFailures({ updateId, times }) {
      failRemaining.set(updateId, times);
    },
    poller: createInboundPoller({
      token: BOT_TOKEN,
      allowedUsers,
      stateFile,
      fetchFn,
      bootstrap,
      onOwnerMessage: async (msg) => {
        const rem = failRemaining.get(msg.updateId) ?? 0;
        if (rem > 0) {
          failRemaining.set(msg.updateId, rem - 1);
          throw new Error("injection boom");
        }
        injected.push(msg);
      },
      onError: () => {},
    }),
  };
}

export function readState() {
  return JSON.parse(readFileSync(getStateFile(), "utf8"));
}

/** Record every log call so tests can assert per-level counts. */
export function spyLog() {
  const calls = [];
  const log = (level, message, ..._rest) => calls.push({ level, message });
  log.calls = calls;
  return log;
}

/** Simple fake clock so throttle-window tests need no real waits. */
export function makeClock(start = 1000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
  };
}
