/**
 * Poller lock acquisition arms over a fixed clock and injected liveness:
 * fresh, same/foreign instance, stale heartbeat, self re-acquire, legacy
 * identity-less record, unreadable file, and release.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import {
  acquirePollerLock,
  describeLockHolder,
  describeLockReason,
  isPidAlive,
  POLLER_HEARTBEAT_STALE_MS,
  readPollerLock,
  releasePollerLock,
} from "../../dist/lib/poller-lock.js";
import {
  CLOCK,
  FOREIGN_INSTANCE,
  FOREIGN_PID,
  IMPOSSIBLE_PID,
  INSTANCE,
  OTHER_PID,
  fixedClock,
  tmpLockFile,
  writeLock,
} from "./helpers.mjs";

export function registerAcquireArmTests({ test }) {
  // ── Acquisition arms: identity and heartbeat, not a bare pid ───────────────
  // The clock and the liveness predicate are injected, so each arm is decided by
  // arithmetic over a fixture rather than by this machine's process table (the
  // one arm that asserts about a real pid says so and uses the real probe).

  test("lock acquire: no holder takes the lock fresh and stamps identity and heartbeat", () => {
    const path = tmpLockFile("arm-empty");
    const clock = fixedClock();
    const res = acquirePollerLock(
      path,
      {
        pid: process.pid,
        instanceId: INSTANCE,
        role: "seat",
        startedBy: "/telegram enable",
      },
      { now: clock.now, pidAlive: () => false },
    );
    assert.deepEqual(res, { ok: true, reason: "fresh", tookOver: false });
    assert.deepEqual(readPollerLock(path), {
      pid: process.pid,
      startedAt: CLOCK,
      instanceId: INSTANCE,
      heartbeatAt: CLOCK,
      role: "seat",
      startedBy: "/telegram enable",
    });
  });

  test("lock acquire: same instance, different live pid, current heartbeat refuses as held", () => {
    const path = tmpLockFile("arm-same-fresh");
    const clock = fixedClock();
    writeLock(path, {
      pid: OTHER_PID,
      startedAt: CLOCK - 9_000,
      instanceId: INSTANCE,
      heartbeatAt: CLOCK - 1_000,
      role: "seat",
      startedBy: "orchestrator seat",
    });
    const before = readFileSync(path, "utf8");
    const res = acquirePollerLock(
      path,
      { pid: process.pid, instanceId: INSTANCE },
      { now: clock.now, pidAlive: (pid) => pid === OTHER_PID },
    );
    assert.equal(res.ok, false);
    assert.equal(res.reason, "held-same-instance");
    assert.equal(res.holder.pid, OTHER_PID);
    assert.equal(res.path, path);
    const named = describeLockHolder(res.holder, CLOCK);
    assert.match(named, new RegExp(`pid ${OTHER_PID}`));
    assert.ok(
      named.includes(INSTANCE),
      `the refusal names the holder's identity: ${named}`,
    );
    assert.match(named, /heartbeat 1\.0s ago/);
    assert.match(
      describeLockReason(res.reason, path),
      /refuses until that heartbeat goes stale/,
    );
    assert.equal(
      readFileSync(path, "utf8"),
      before,
      "a refused acquirer never rewrites the holder's file",
    );
  });

  test("lock acquire: same instance, holder pid dead, takes over with a reported reason", () => {
    const path = tmpLockFile("arm-same-dead");
    const clock = fixedClock();
    writeLock(path, {
      pid: IMPOSSIBLE_PID,
      startedAt: CLOCK - 5_000,
      instanceId: INSTANCE,
      heartbeatAt: CLOCK - 500, // fresh, and still displaced: the pid is dead
    });
    const res = acquirePollerLock(
      path,
      { pid: process.pid, instanceId: INSTANCE },
      { now: clock.now, pidAlive: () => false },
    );
    assert.equal(res.ok, true);
    assert.equal(res.reason, "stale-same-instance");
    assert.equal(res.tookOver, true);
    assert.equal(res.previous.pid, IMPOSSIBLE_PID);
    assert.equal(readPollerLock(path).pid, process.pid);
  });

  test("lock acquire: same instance, pid alive, heartbeat past the window takes over", () => {
    const path = tmpLockFile("arm-same-stale");
    const clock = fixedClock();
    // process.ppid is genuinely alive in this namespace and is not this process.
    assert.equal(isPidAlive(process.ppid), true);
    writeLock(path, {
      pid: process.ppid,
      startedAt: CLOCK - 120_000,
      instanceId: INSTANCE,
      heartbeatAt: CLOCK - POLLER_HEARTBEAT_STALE_MS - 1,
      role: "seat",
    });
    const res = acquirePollerLock(
      path,
      { pid: process.pid, instanceId: INSTANCE },
      { now: clock.now },
    );
    assert.equal(res.ok, true);
    assert.equal(res.reason, "stale-same-instance");
    assert.equal(res.tookOver, true);
    assert.equal(
      isPidAlive(process.ppid),
      true,
      "a live pid whose heartbeat stopped is not polling: the takeover has to happen while the process table still answers alive",
    );
    assert.equal(readPollerLock(path).pid, process.pid);
  });

  test("lock acquire: the staleness window is the named constant, edge included", () => {
    const clock = fixedClock();
    const at = (age) => {
      const path = tmpLockFile("arm-window");
      writeLock(path, {
        pid: OTHER_PID,
        startedAt: CLOCK - 200_000,
        instanceId: INSTANCE,
        heartbeatAt: CLOCK - age,
      });
      return acquirePollerLock(
        path,
        { pid: process.pid, instanceId: INSTANCE },
        { now: clock.now, pidAlive: () => true },
      );
    };
    // Inside the window (and exactly on it) the holder still counts as polling.
    assert.equal(at(POLLER_HEARTBEAT_STALE_MS - 1).ok, false);
    assert.equal(at(POLLER_HEARTBEAT_STALE_MS).ok, false);
    // One millisecond past it, the same pid stops counting.
    assert.equal(at(POLLER_HEARTBEAT_STALE_MS + 1).ok, true);
  });

  test("lock acquire: self re-acquire wins while the same pid is recorded (reload re-arm)", () => {
    const path = tmpLockFile("arm-self");
    const clock = fixedClock();
    const first = acquirePollerLock(
      path,
      { pid: process.pid, instanceId: INSTANCE, startedBy: "first" },
      { now: clock.now },
    );
    assert.equal(first.reason, "fresh");
    clock.set(CLOCK + 2_000);
    const second = acquirePollerLock(
      path,
      { pid: process.pid, instanceId: INSTANCE, startedBy: "reload" },
      { now: clock.now },
    );
    assert.equal(second.ok, true);
    assert.equal(second.reason, "same-pid-refresh");
    assert.equal(second.tookOver, true);
    assert.equal(readPollerLock(path).heartbeatAt, CLOCK + 2_000);
  });

  test("lock acquire: another boot's holder with a current heartbeat is never displaced", () => {
    const path = tmpLockFile("arm-foreign-fresh");
    const clock = fixedClock();
    // The pid is dead here — which is exactly the evidence that says nothing
    // about a holder recorded on another boot. Only the heartbeat does.
    writeLock(path, {
      pid: IMPOSSIBLE_PID,
      startedAt: CLOCK - 3_000,
      instanceId: FOREIGN_INSTANCE,
      heartbeatAt: CLOCK - 2_000,
      role: "seat",
    });
    const before = readFileSync(path, "utf8");
    const res = acquirePollerLock(
      path,
      { pid: process.pid, instanceId: INSTANCE },
      { now: clock.now, pidAlive: () => false },
    );
    assert.equal(res.ok, false);
    assert.equal(res.reason, "held-across-namespace");
    assert.equal(res.holder.instanceId, FOREIGN_INSTANCE);
    assert.match(
      describeLockReason(res.reason, path),
      /its pid is not evidence here/,
    );
    assert.equal(readFileSync(path, "utf8"), before);
  });

  test("lock acquire: another boot's holder past the window is taken over", () => {
    const path = tmpLockFile("arm-foreign-stale");
    const clock = fixedClock();
    writeLock(path, {
      pid: IMPOSSIBLE_PID,
      startedAt: CLOCK - 90_000,
      instanceId: FOREIGN_INSTANCE,
      heartbeatAt: CLOCK - POLLER_HEARTBEAT_STALE_MS - 5_000,
      role: "seat",
    });
    const res = acquirePollerLock(
      path,
      { pid: process.pid, instanceId: INSTANCE },
      { now: clock.now, pidAlive: () => false },
    );
    assert.equal(res.ok, true);
    assert.equal(res.reason, "stale-across-namespace");
    assert.equal(res.tookOver, true);
    assert.equal(res.previous.instanceId, FOREIGN_INSTANCE);
    assert.equal(readPollerLock(path).instanceId, INSTANCE);
  });

  test("lock acquire: a heartbeat from the future counts as current, so a skewed clock cannot displace a holder", () => {
    const path = tmpLockFile("arm-skew");
    const clock = fixedClock();
    writeLock(path, {
      pid: IMPOSSIBLE_PID,
      startedAt: CLOCK,
      instanceId: FOREIGN_INSTANCE,
      heartbeatAt: CLOCK + 5_000,
    });
    const res = acquirePollerLock(
      path,
      { pid: process.pid, instanceId: INSTANCE },
      { now: clock.now, pidAlive: () => false },
    );
    assert.equal(res.ok, false);
    assert.equal(res.reason, "held-across-namespace");
    assert.match(
      describeLockHolder(res.holder, CLOCK),
      /heartbeat 5\.0s in the future/,
    );
  });

  test("lock acquire: an unreadable heartbeat on another boot refuses and names the file", () => {
    const path = tmpLockFile("arm-unknown");
    const clock = fixedClock();
    writeLock(path, {
      pid: IMPOSSIBLE_PID,
      startedAt: CLOCK - 60_000,
      instanceId: FOREIGN_INSTANCE,
    });
    const before = readFileSync(path, "utf8");
    const res = acquirePollerLock(
      path,
      { pid: process.pid, instanceId: INSTANCE },
      { now: clock.now, pidAlive: () => false },
    );
    assert.equal(res.ok, false);
    assert.equal(res.reason, "stale-unknown");
    assert.ok(
      describeLockReason(res.reason, path).includes(path),
      "the refusal names the file an operator has to inspect",
    );
    assert.match(
      describeLockHolder(res.holder, CLOCK),
      /no heartbeat recorded/,
    );
    assert.equal(
      readFileSync(path, "utf8"),
      before,
      "an unreadable file is never guessed away",
    );
  });

  test("lock acquire: a garbled heartbeat on another boot reads as unknown, not as stale", () => {
    const path = tmpLockFile("arm-garbled");
    const clock = fixedClock();
    writeLock(path, {
      pid: IMPOSSIBLE_PID,
      startedAt: CLOCK - 60_000,
      instanceId: FOREIGN_INSTANCE,
      heartbeatAt: "not-a-timestamp",
    });
    const res = acquirePollerLock(
      path,
      { pid: process.pid, instanceId: INSTANCE },
      { now: clock.now, pidAlive: () => false },
    );
    assert.equal(res.ok, false);
    assert.equal(res.reason, "stale-unknown");
  });

  test("lock acquire: a record without identity is judged by its pid, and a live holder still refuses", () => {
    const path = tmpLockFile("arm-legacy");
    const clock = fixedClock();
    // An older writer's file: no instanceId, no heartbeatAt. Its pid is the only
    // field, so a live pid is the only thing that can stop a takeover; a dead or
    // recycled one is taken over by the legacy arm and its fixtures.
    writeLock(path, {
      pid: process.ppid,
      startedAt: CLOCK - 60_000,
      role: "seat",
    });
    const res = acquirePollerLock(
      path,
      { pid: process.pid, instanceId: INSTANCE },
      {
        now: clock.now,
        pidAlive: () => true,
        pidStartedAt: () => CLOCK - 60_000 - 200,
      },
    );
    assert.equal(res.ok, false);
    assert.equal(res.reason, "held-legacy");
    assert.match(describeLockHolder(res.holder, CLOCK), /no identity/);
  });

  test("lock acquire: a file that names no holder is taken over with a reported reason", () => {
    const path = tmpLockFile("arm-corrupt");
    const clock = fixedClock();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{not json");
    assert.equal(readPollerLock(path), undefined);
    const res = acquirePollerLock(
      path,
      { pid: process.pid, instanceId: INSTANCE },
      { now: clock.now },
    );
    assert.equal(res.ok, true);
    assert.equal(res.reason, "unreadable-file");
    assert.equal(res.tookOver, false); // no holder was recorded, so none was displaced
    assert.equal(readPollerLock(path).instanceId, INSTANCE);
  });

  test("lock: release removes only our own lock", () => {
    const ours = tmpLockFile("release-ours");
    const foreign = tmpLockFile("release-foreign");
    writeLock(ours, { pid: process.pid, startedAt: 1 });
    writeLock(foreign, {
      pid: FOREIGN_PID,
      startedAt: 1,
      instanceId: FOREIGN_INSTANCE,
      heartbeatAt: Date.now(),
    });
    assert.equal(releasePollerLock(ours), true);
    assert.equal(existsSync(ours), false);
    assert.equal(releasePollerLock(foreign), false); // foreign lock untouched
    assert.equal(existsSync(foreign), true);
  });
}
