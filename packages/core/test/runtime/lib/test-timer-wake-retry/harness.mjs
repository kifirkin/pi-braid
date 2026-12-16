/**
 * Shared setup and fixtures for the timer failed-wake retry suite: the private
 * temp tree, the fake pi host, the deferred-flush waits, the timer factory and
 * the persisted timer-file helpers. It registers no case and asserts nothing;
 * the fixture entry and its parts import what they use.
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

const { getTimerFilePath } =
  await import("../../../../dist/lib/config/braid-paths.js");

export const originalCwd = process.cwd();
export const tmp = mkdtempSync(join(tmpdir(), "braid-timer-wake-retry-"));
// Pin braid's persistent tree into a private tmpdir: fixture timers must
// never write the live store (braidDir() honors BRAID_HOME per call).
const BRAID_HOME = mkdtempSync(join(tmpdir(), "braid-timer-home-wake-retry-"));
process.env.BRAID_HOME = BRAID_HOME;

export function makeFakePi() {
  const handlers = {};
  const sent = [];
  let failCount = 0;
  return {
    sent,
    handlers,
    failNextSend(n = 1) {
      failCount = n;
    },
    registerTool() {},
    on(name, fn) {
      (handlers[name] ??= []).push(fn);
    },
    emit(name, event = {}, ctx = {}) {
      for (const fn of handlers[name] ?? []) fn(event, ctx);
    },
    sendMessage(params, options) {
      if (failCount > 0) {
        failCount--;
        throw new Error("simulated send failure");
      }
      sent.push({ params, options });
    },
  };
}

export function flushDeferred() {
  // Two macrotask hops: the fire path defers TWICE (fireExpired's
  // setTimeout(0) → onFire → sendTrackedMessage's own setTimeout(0) for
  // triggerTurn:true) — one tick only unwinds the first hop.
  return new Promise((resolve) => setTimeout(() => setTimeout(resolve, 0), 0));
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function makeTimer(id, reason = "wake me") {
  return {
    id,
    sessionId: "retry-session",
    firesAt: Date.now(),
    reason,
    createdAt: Date.now() - 1000,
    wake: true,
  };
}

// Persisted-store helpers, module-scope: shared by the fix-3 suite and the
// recovered-fire timing-marker suite.
export function writeTimerFile(lines) {
  const file = getTimerFilePath(process.cwd());
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf-8");
}

export function readTimerFile() {
  const raw = readFileSync(getTimerFilePath(process.cwd()), "utf-8").trim();
  return raw ? raw.split("\n").map((l) => JSON.parse(l)) : [];
}
