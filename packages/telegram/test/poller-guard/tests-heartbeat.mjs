/**
 * Poller lock heartbeat: interval refresh, successor protection, release
 * stopping the beat, window constants, and the unref'd timer letting the
 * process exit.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

import {
  acquirePollerLock,
  POLLER_HEARTBEAT_INTERVAL_MS,
  POLLER_HEARTBEAT_STALE_MS,
  readPollerLock,
  releasePollerLock,
  startPollerHeartbeat,
  stopPollerHeartbeat,
} from "../../dist/lib/poller-lock.js";
import { sleep, waitFor } from "../helpers/poll.mjs";
import {
  CLOCK,
  FOREIGN_INSTANCE,
  FOREIGN_PID,
  fixedClock,
  tmpLockFile,
  writeLock,
} from "./helpers.mjs";

export function registerHeartbeatTests({ test }) {
  // ── Heartbeat: the half of the rule that a process table cannot answer ─────

  test("heartbeat: refreshes the stamp on the interval and stops when told", async () => {
    const path = tmpLockFile("beat-tick");
    const clock = fixedClock();
    acquirePollerLock(path, { pid: process.pid }, { now: clock.now });
    const beat = startPollerHeartbeat(path, { intervalMs: 15, now: clock.now });
    clock.set(CLOCK + 40_000);
    await waitFor(
      () => readPollerLock(path)?.heartbeatAt === CLOCK + 40_000,
      2000,
    );
    beat.stop();
    clock.set(CLOCK + 90_000);
    await sleep(80);
    assert.equal(
      readPollerLock(path).heartbeatAt,
      CLOCK + 40_000,
      "a stopped heartbeat leaves the last stamp alone",
    );
  });

  test("heartbeat: a beat never overwrites a successor's record", () => {
    const path = tmpLockFile("beat-successor");
    const clock = fixedClock();
    acquirePollerLock(path, { pid: process.pid }, { now: clock.now });
    const beat = startPollerHeartbeat(path, {
      now: clock.now,
      intervalMs: 60_000,
    });
    writeLock(path, {
      pid: FOREIGN_PID,
      startedAt: CLOCK,
      instanceId: FOREIGN_INSTANCE,
      heartbeatAt: CLOCK,
    });
    clock.set(CLOCK + 5_000);
    assert.equal(beat.beat(), false, "the lock is no longer ours");
    assert.equal(readPollerLock(path).pid, FOREIGN_PID);
    assert.equal(readPollerLock(path).heartbeatAt, CLOCK);
    beat.stop();
  });

  test("heartbeat: release stops the beat and the lock cannot be re-stamped", () => {
    const path = tmpLockFile("beat-release");
    const clock = fixedClock();
    acquirePollerLock(path, { pid: process.pid }, { now: clock.now });
    const beat = startPollerHeartbeat(path, {
      now: clock.now,
      intervalMs: 60_000,
    });
    assert.equal(releasePollerLock(path), true);
    assert.equal(existsSync(path), false);
    assert.equal(beat.beat(), false, "a released lock cannot be re-stamped");
    assert.equal(
      stopPollerHeartbeat(path),
      false,
      "release already stopped the beat",
    );
  });

  test("heartbeat: three refreshes fit inside the staleness window", () => {
    assert.equal(POLLER_HEARTBEAT_INTERVAL_MS, 10_000);
    assert.equal(POLLER_HEARTBEAT_STALE_MS, 30_000);
    assert.ok(
      POLLER_HEARTBEAT_INTERVAL_MS * 3 <= POLLER_HEARTBEAT_STALE_MS,
      "one late tick must not cost a live holder the channel",
    );
  });

  test("heartbeat: an unref'd timer leaves the process free to exit while the lock is held", () => {
    const path = tmpLockFile("beat-exit");
    const moduleUrl = new URL("../../dist/lib/poller-lock.js", import.meta.url)
      .href;
    const script = [
      `import { acquirePollerLock, startPollerHeartbeat } from ${JSON.stringify(moduleUrl)};`,
      `const res = acquirePollerLock(${JSON.stringify(path)}, { pid: process.pid });`,
      `if (!res.ok) { console.error("refused: " + res.reason); process.exit(3); }`,
      `startPollerHeartbeat(${JSON.stringify(path)}, { intervalMs: 10 });`,
      `console.log("armed");`,
    ].join("\n");
    const child = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { encoding: "utf8", timeout: 5000 },
    );
    assert.equal(
      child.signal,
      null,
      `the child had to be killed, so the heartbeat held the event loop open: ${child.stderr}`,
    );
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /armed/);
    assert.equal(
      existsSync(path),
      false,
      "the exit hook released the lock on the way out",
    );
  });
}
