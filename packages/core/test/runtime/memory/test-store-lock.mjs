/**
 * Memory store lock: owner token, heartbeated long writes, token-checked
 * release, and safe recovery of a stale holder's lock.
 *
 * Locks live under a temporary directory; the store paths are never the live
 * ones. A same-process contender exercises the async heartbeat timer, because
 * the heartbeat must keep a lock alive across its own ceiling even while the
 * event loop is cooperating with a waiter.
 *
 * Run: node --test test/runtime/memory/test-store-lock.mjs (after npm run build)
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const { withStoreLock } = await import(
  join(HERE, "..", "..", "..", "dist", "lib", "memory", "store-lock.js")
);

const root = mkdtempSync(join(tmpdir(), "store-lock-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

const THIS_HOST = hostname();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deadPid() {
  return spawnSync(process.execPath, ["-e", ""]).pid;
}

function record(overrides = {}) {
  const at = new Date().toISOString();
  return {
    token: "fixture-token",
    pid: process.pid,
    hostname: THIS_HOST,
    at,
    heartbeatAt: at,
    ...overrides,
  };
}

test("the lock carries owner identity and a long-held fn is not stolen past the ceiling", async () => {
  const lockPath = join(root, "store-long.lock");
  const options = {
    timeoutMs: 2000,
    pollMs: 10,
    staleMs: 120,
    ceilingMs: 360,
    heartbeatMs: 30,
  };
  await withStoreLock(
    lockPath,
    async () => {
      const first = JSON.parse(readFileSync(lockPath, "utf-8"));
      assert.equal(first.pid, process.pid);
      assert.equal(first.hostname, THIS_HOST);
      assert.equal(typeof first.token, "string");
      assert.ok(first.token.length > 0);
      assert.ok(Number.isFinite(Date.parse(first.at)));
      assert.ok(Number.isFinite(Date.parse(first.heartbeatAt)));

      await sleep(180);
      // This contender waits 220ms, crossing the ceiling measured from acquire.
      const contender = withStoreLock(
        lockPath,
        async () => {
          throw new Error("lock was stolen from a live holder");
        },
        { timeoutMs: 220, pollMs: 10, staleMs: 120, ceilingMs: 360, heartbeatMs: 30 },
      );
      await assert.rejects(contender, /memory store lock timeout/);

      const during = JSON.parse(readFileSync(lockPath, "utf-8"));
      assert.ok(
        Date.parse(during.heartbeatAt) > Date.parse(first.heartbeatAt),
        "heartbeatAt advanced while held",
      );
    },
    options,
  );
  assert.equal(existsSync(lockPath), false, "the holder removed its own lock");
});

test("a dead holder's stale lock is recovered and the lock is reusable afterwards", async () => {
  const lockPath = join(root, "store-stale.lock");
  const old = new Date(Date.now() - 5_000).toISOString();
  writeFileSync(
    lockPath,
    JSON.stringify({
      token: "gone-holder",
      pid: deadPid(),
      hostname: THIS_HOST,
      at: old,
      heartbeatAt: old,
    }),
  );

  let runs = 0;
  const options = { timeoutMs: 1000, pollMs: 10, staleMs: 100, ceilingMs: 60_000 };
  await withStoreLock(
    lockPath,
    async () => {
      runs++;
      assert.notEqual(JSON.parse(readFileSync(lockPath, "utf-8")).token, "gone-holder");
    },
    options,
  );
  assert.equal(runs, 1);
  assert.equal(existsSync(lockPath), false);

  await withStoreLock(
    lockPath,
    async () => {
      runs++;
    },
    options,
  );
  assert.equal(runs, 2);
});

test("a foreign host's lock is taken only past the hard ceiling", async () => {
  const lockPath = join(root, "store-foreign.lock");
  const old = new Date(Date.now() - 1_000).toISOString();
  writeFileSync(
    lockPath,
    JSON.stringify({
      token: "foreign-holder",
      pid: 1,
      hostname: "other-host.invalid",
      at: old,
      heartbeatAt: old,
    }),
  );

  await assert.rejects(
    withStoreLock(lockPath, async () => {}, {
      timeoutMs: 80,
      pollMs: 10,
      staleMs: 50,
      ceilingMs: 10_000,
    }),
    /memory store lock timeout/,
  );
  assert.equal(JSON.parse(readFileSync(lockPath, "utf-8")).token, "foreign-holder");

  let ran = false;
  await withStoreLock(
    lockPath,
    async () => {
      ran = true;
    },
    { timeoutMs: 500, pollMs: 10, staleMs: 50, ceilingMs: 500 },
  );
  assert.equal(ran, true);
  assert.equal(existsSync(lockPath), false);
});

test("a late release by a previous holder cannot delete the new holder's lock", async () => {
  const lockPath = join(root, "store-late-release.lock");
  await withStoreLock(
    lockPath,
    async () => {
      // Another holder takes the lock while this fn is still running (the
      // shape a stolen after a long pause would produce).
      writeFileSync(
        lockPath,
        JSON.stringify(record({ token: "next-holder", pid: process.pid })),
      );
    },
    { timeoutMs: 500, staleMs: 5_000, heartbeatMs: 100 },
  );

  assert.equal(existsSync(lockPath), true, "the previous holder left the new lock");
  assert.equal(JSON.parse(readFileSync(lockPath, "utf-8")).token, "next-holder");
});

test("an unreadable stale lock is recovered after the stale threshold", async () => {
  const lockPath = join(root, "store-legacy.lock");
  writeFileSync(lockPath, "legacy-lock-content");
  const old = new Date(Date.now() - 5_000);
  utimesSync(lockPath, old, old);

  let ran = false;
  await withStoreLock(
    lockPath,
    async () => {
      ran = true;
    },
    { timeoutMs: 500, pollMs: 10, staleMs: 100 },
  );
  assert.equal(ran, true);
  assert.equal(existsSync(lockPath), false);
});
