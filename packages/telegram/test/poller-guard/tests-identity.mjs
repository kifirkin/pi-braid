/**
 * Session-role resolution, pid liveness, boot identity (kernel boot-session id
 * over drifting boottime) and the same-boot handover refusal.
 */

import assert from "node:assert/strict";
import { hostname } from "node:os";

import { ENV_SESSION_ROLE } from "../../dist/index.js";
import {
  acquirePollerLock,
  describeLockReason,
  isPidAlive,
  readBootIdentity,
} from "../../dist/lib/poller-lock.js";
import { resolveSessionRole } from "../../dist/lib/session-role.js";
import {
  BOOT_SESSION_UUID,
  BOOTTIME_AFTER,
  BOOTTIME_BEFORE,
  CLOCK,
  OTHER_PID,
  darwinProbes,
  fixedClock,
  instanceIdOf,
  tmpLockFile,
  writeLock,
} from "./helpers.mjs";

export function registerIdentityTests({ test }) {
  test("resolveSessionRole: unset/seat/other keep the seat default; 'worker' (any case/spacing) selects worker", () => {
    assert.equal(resolveSessionRole({}), "seat");
    assert.equal(resolveSessionRole({ [ENV_SESSION_ROLE]: "seat" }), "seat");
    assert.equal(
      resolveSessionRole({ [ENV_SESSION_ROLE]: "worker" }),
      "worker",
    );
    assert.equal(
      resolveSessionRole({ [ENV_SESSION_ROLE]: " WORKER " }),
      "worker",
    );
    assert.equal(
      resolveSessionRole({ [ENV_SESSION_ROLE]: "orchestrator" }),
      "seat",
    );
  });

  test("isPidAlive: own pid alive, impossible pid dead", () => {
    assert.equal(isPidAlive(process.pid), true);
    assert.equal(isPidAlive(99999999), false); // beyond every real pid_max
  });

  // ── Boot identity: the kernel's name for the boot, not the clock's ─────────
  //
  // Ownership is decided from `hostname:bootIdentity`, and the kernel offers
  // three names of which only two are set once per boot: /proc boot_id and
  // kern.bootsessionuuid. kern.boottime is the wall clock minus uptime, so a
  // clock step renames the boot under a running process and every same-instance
  // arm becomes unreachable. The probes are injected here, so a fixture can offer
  // a stable boot-session id beside two drifting boottime readings and observe
  // which source the identity took.

  test("boot identity: a clock step does not rename the boot, so two readings resolve to one identity", () => {
    const before = instanceIdOf(
      darwinProbes({
        bootSessionUuid: BOOT_SESSION_UUID,
        boottime: BOOTTIME_BEFORE,
      }),
    );
    const after = instanceIdOf(
      darwinProbes({
        bootSessionUuid: BOOT_SESSION_UUID,
        boottime: BOOTTIME_AFTER,
      }),
    );
    assert.equal(before, `${hostname()}:${BOOT_SESSION_UUID}`);
    assert.equal(
      after,
      `${hostname()}:${BOOT_SESSION_UUID}`,
      "the boot keeps the name the kernel gave it, whatever the clock did",
    );
    assert.equal(before, after);
  });

  test("boot identity: kern.boottime answers only when the boot session id is unreadable, and the identity then follows the clock", () => {
    const before = darwinProbes({ boottime: BOOTTIME_BEFORE });
    const after = darwinProbes({ boottime: BOOTTIME_AFTER });
    assert.equal(readBootIdentity(before), BOOTTIME_BEFORE);
    assert.equal(readBootIdentity(after), BOOTTIME_AFTER);
    assert.notEqual(
      instanceIdOf(before),
      instanceIdOf(after),
      "the last-resort source is the documented degradation: it is not stable across a clock step",
    );
  });

  test("boot identity: a mounted procfs boot id outranks sysctl", () => {
    assert.equal(
      readBootIdentity({
        readProcBootId: () => "0f3a6a8e-2f9a-4d5e-9a1c-6b8f0f2b3c4d\n",
        readSysctl: (name) =>
          name === "kern.bootsessionuuid" ? BOOT_SESSION_UUID : BOOTTIME_BEFORE,
      }),
      "0f3a6a8e-2f9a-4d5e-9a1c-6b8f0f2b3c4d",
      "where the kernel names its own boot, that name wins and is kept to the last readable character",
    );
  });

  test("boot identity: the recorded fallback when the kernel offers no name at all", () => {
    assert.equal(
      readBootIdentity({
        readProcBootId: () => undefined,
        readSysctl: () => undefined,
      }),
      "boot-unknown",
    );
    assert.equal(
      readBootIdentity({ readProcBootId: () => "  ", readSysctl: () => "" }),
      "boot-unknown",
      "an empty read names no boot, so it falls through to the fallback",
    );
    assert.equal(
      readBootIdentity({
        readProcBootId: () => {
          throw new Error("no procfs");
        },
        readSysctl: () => {
          throw new Error("no sysctl");
        },
      }),
      "boot-unknown",
      "a probe that throws read nothing, and is not a reason to fail the acquisition",
    );
  });

  test("lock acquire: a same-boot handover keeps the same-instance arm, so a live holder refuses as held-same-instance", () => {
    const path = tmpLockFile("identity-handover");
    const clock = fixedClock();
    // Two seats on one boot, separated by the clock step that moved boottime. A
    // pid on one boot is evidence on the other, so the refusal has to be the
    // same-instance one; the cross-namespace arm says the pid means nothing here.
    const holderInstance = instanceIdOf(
      darwinProbes({
        bootSessionUuid: BOOT_SESSION_UUID,
        boottime: BOOTTIME_BEFORE,
      }),
    );
    const acquirerInstance = instanceIdOf(
      darwinProbes({
        bootSessionUuid: BOOT_SESSION_UUID,
        boottime: BOOTTIME_AFTER,
      }),
    );
    writeLock(path, {
      pid: OTHER_PID,
      startedAt: CLOCK - 4_000,
      instanceId: holderInstance,
      heartbeatAt: CLOCK - 500,
      role: "seat",
    });
    const res = acquirePollerLock(
      path,
      { pid: process.pid, instanceId: acquirerInstance },
      { now: clock.now, pidAlive: (pid) => pid === OTHER_PID },
    );
    assert.equal(res.ok, false);
    assert.equal(res.reason, "held-same-instance");
    assert.equal(res.holder.pid, OTHER_PID);
    assert.match(
      describeLockReason(res.reason, path),
      /a live process on this instance holds it/,
    );
  });
}
