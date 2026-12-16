/**
 * Cancel retirement, long-run grace, settings resolvers and recovered-fire
 * delivery: a cancel withdraws the fire and its ladder, an active run is not a
 * lost send, the settings resolvers are bounded, and recovered persisted fires
 * defer past turn start carrying the live timing marker.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  tmp,
  makeFakePi,
  flushDeferred,
  makeTimer,
  writeTimerFile,
  readTimerFile,
} from "./harness.mjs";

const timerMod = await import("../../../../dist/extensions/scheduling/timer/index.js");
const {
  wakeRetryQueue,
  flushRecoveredFires,
  WAKE_OUTCOME_TIMEOUT_MS,
  WakeRetryQueue,
} = await import("../../../../dist/extensions/scheduling/timer/wake-retry.js");
const pb = await import("../../../../dist/extensions/core/prompt-builder/index.js");
const { resolveMaxWakeAttempts, resolveWakeRetryHoldMs, WAKE_RETRY_HOLD_MAX_MS } =
  await import("../../../../dist/lib/config/braid-settings.js");
const { getLogBuffer, clearLogBuffer } = await import("../../../../dist/lib/core/logger.js");

export function registerCancelRecoveryCases() {
  describe("cancel retires the fire and its ladder", () => {
    it("REGRESSION: retireTimer drops the outstanding wake, the armed ladder, and parked recovered fires", () => {
      const q = new WakeRetryQueue();
      let now = 30_000_000;
      q._setClockForTests(() => now);
      q.trackWake(makeTimer("retire-a"));
      q.onAgentEnd(true);
      q.onAgentSettled();
      assert.equal(q.pendingRetryCount(), 1, "pre-condition: retry armed");
      q.deferRecoveredFire({ id: "retire-a", sessionId: "s", reason: "parked", wake: true });

      q.retireTimer("retire-a");
      assert.equal(q.outstandingCount(), 0, "outstanding wake resolved by the cancel");
      assert.equal(q.pendingRetryCount(), 0, "armed ladder retired by the cancel");
      assert.equal(q.deferredRecoveredCount(), 0, "parked recovered fire for the cancelled id dropped");
      now += 10 * 60_000;
      assert.deepEqual(q.drainDue(), [], "a cancelled timer never redelivers");
      assert.equal(q.isRetired("retire-a"), true, "retirement marked for in-flight send guards");
      assert.equal(q.getStats().succeeded, 0, "a cancel is not a delivery success");
    });

    it("a fresh fire of the same id re-arms after retirement (retirement is per-fire)", () => {
      const q = new WakeRetryQueue();
      q.retireTimer("retire-b");
      assert.equal(q.isRetired("retire-b"), true);
      q.trackWake(makeTimer("retire-b"));
      assert.equal(q.isRetired("retire-b"), false, "trackWake clears the retirement mark");
      assert.equal(q.outstandingCount(), 1);
      q.onAgentEnd(true);
      q.onAgentSettled();
      assert.equal(q.pendingRetryCount(), 1, "the fresh fire's own chain works");
    });
  });

  describe("long-run grace: an active run is not a lost send", () => {
    it("REGRESSION: no outcome-timeout arming while a run is active; pre-flight-abort recovery intact", () => {
      const q = new WakeRetryQueue();
      let now = 40_000_000;
      q._setClockForTests(() => now);
      let runActive = true;
      q.setActiveRunCheck(() => runActive);

      q.trackWake(makeTimer("grace-a"));
      now += WAKE_OUTCOME_TIMEOUT_MS + 60_000; // window elapsed mid-run
      q.drainDue();
      assert.equal(
        q.pendingRetryCount(),
        0,
        "the fire's turn is merely long — no retry armed mid-run",
      );
      assert.equal(q.outstandingCount(), 1, "the wake stays outstanding while its turn runs");

      q.onAgentEnd(false);
      q.onAgentSettled();
      assert.equal(q.outstandingCount(), 0, "the long run's settle resolves the wake");
      now += 10 * 60_000;
      assert.deepEqual(q.drainDue(), [], "no spurious redelivery ever fires");

      // The 240s window exists for the send that never started a turn: with
      // no run active the timeout must still arm (pre-flight-abort recovery).
      q.trackWake(makeTimer("grace-abort"));
      runActive = false;
      now += WAKE_OUTCOME_TIMEOUT_MS + 1;
      q.drainDue();
      assert.equal(q.pendingRetryCount(), 1, "no run active: the timeout still arms");
    });

    it("a missing or throwing predicate degrades to the old arming behavior (never a lost wake)", () => {
      const q = new WakeRetryQueue();
      let now = 41_000_000;
      q._setClockForTests(() => now);
      q.trackWake(makeTimer("grace-open"));
      now += WAKE_OUTCOME_TIMEOUT_MS;
      q.drainDue();
      assert.equal(q.pendingRetryCount(), 1, "no predicate wired: arm as before");

      const q2 = new WakeRetryQueue();
      q2._setClockForTests(() => now);
      q2.setActiveRunCheck(() => {
        throw new Error("broken reader");
      });
      q2.trackWake(makeTimer("grace-throw"));
      now += WAKE_OUTCOME_TIMEOUT_MS;
      q2.drainDue();
      assert.equal(q2.pendingRetryCount(), 1, "a throwing predicate must not suppress the arming");
    });
  });

  describe("settings resolvers (braid.timers.maxWakeAttempts + pi retry budget)", () => {
    it("resolveMaxWakeAttempts: default 3, ints 1..10 pass, junk warns + falls back", () => {
      assert.equal(resolveMaxWakeAttempts(undefined), 3);
      assert.equal(resolveMaxWakeAttempts(1), 1);
      assert.equal(resolveMaxWakeAttempts(5), 5);
      assert.equal(resolveMaxWakeAttempts(0), 3);
      assert.equal(resolveMaxWakeAttempts(11), 3);
      assert.equal(resolveMaxWakeAttempts(2.5), 3);
      assert.equal(resolveMaxWakeAttempts("3"), 3);
      assert.equal(resolveMaxWakeAttempts(null), 3);
    });

    it("resolveWakeRetryHoldMs: baseDelayMs * 2^maxRetries, clamped to 5min", () => {
      assert.equal(resolveWakeRetryHoldMs(undefined), 16_000, "pi-core defaults: 2000*2^3");
      assert.equal(resolveWakeRetryHoldMs({ maxRetries: 3, baseDelayMs: 2000 }), 16_000);
      assert.equal(resolveWakeRetryHoldMs({ maxRetries: 0, baseDelayMs: 500 }), 500);
      assert.equal(resolveWakeRetryHoldMs({ maxRetries: 4, baseDelayMs: 1000 }), 16_000);
      assert.equal(
        resolveWakeRetryHoldMs({ maxRetries: 10, baseDelayMs: 60_000 }),
        WAKE_RETRY_HOLD_MAX_MS,
      );
      assert.equal(
        resolveWakeRetryHoldMs({ maxRetries: -1, baseDelayMs: "x" }),
        16_000,
        "junk fields fall back to pi-core defaults",
      );
    });
  });

  // ── Fix 3: recovery defers recovered fires (no inline before_agent_start fire) ──

  describe("fix 3: recovered persisted fires defer past turn start", () => {
    it("REGRESSION: expired persisted fire is NOT delivered inline in before_agent_start", () => {
      process.chdir(tmp);
      timerMod.timerManager.clearSession("recovered-defer");
      writeTimerFile([
        {
          id: "rec-1",
          sessionId: "recovered-defer",
          firesAt: Date.now() - 5000,
          reason: "recovered work",
          createdAt: Date.now() - 60_000,
          wake: true,
        },
      ]);
      const pi = makeFakePi();
      pb.recoverPersistedTimers(pi);
      assert.equal(pi.sent.length, 0, "competing-turn bug: no inline delivery during turn start");
      assert.equal(wakeRetryQueue.deferredRecoveredCount(), 1, "fire parked for post-settle flush");
    });

    it("flushRecoveredFires delivers wake:true recovered fires as post-settle turns", async () => {
      process.chdir(tmp);
      timerMod.timerManager.clearSession("recovered-defer");
      writeTimerFile([
        {
          id: "rec-1b",
          sessionId: "recovered-defer",
          firesAt: Date.now() - 5000,
          reason: "recovered work",
          createdAt: Date.now() - 60_000,
          wake: true,
        },
      ]);
      const pi = makeFakePi();
      pb.recoverPersistedTimers(pi);
      assert.equal(wakeRetryQueue.deferredRecoveredCount(), 1, "parked by recovery");
      flushRecoveredFires(pi);
      await flushDeferred();
      assert.equal(pi.sent.length, 1);
      assert.equal(pi.sent[0].params.customType, "timer-fire");
      assert.equal(pi.sent[0].options.triggerTurn, true, "wake:true -> its own post-settle turn");
      assert.match(pi.sent[0].params.content[0].text, /recovered work/);
      assert.equal(wakeRetryQueue.deferredRecoveredCount(), 0);
    });

    it("wake:false recovered fires flush as advisory steers (no turn)", async () => {
      process.chdir(tmp);
      timerMod.timerManager.clearSession("recovered-defer");
      writeTimerFile([
        {
          id: "rec-silent",
          sessionId: "recovered-defer",
          firesAt: Date.now() - 5000,
          reason: "silent recovery",
          createdAt: Date.now() - 60_000,
          wake: false,
        },
      ]);
      const pi = makeFakePi();
      pb.recoverPersistedTimers(pi);
      flushRecoveredFires(pi);
      await flushDeferred();
      assert.equal(pi.sent.length, 1);
      assert.equal(
        pi.sent[0].options.triggerTurn,
        false,
        "silent recovered fire does not force a turn",
      );
      assert.equal(pi.sent[0].options.deliverAs, "steer");
    });

    it("expired RECURRING persisted fire: overdue tick deferred, recurrence still re-armed", async () => {
      process.chdir(tmp);
      timerMod.timerManager.clearSession("recovered-defer");
      writeTimerFile([
        {
          id: "rec-p",
          sessionId: "recovered-defer",
          firesAt: Date.now() - 5000,
          reason: "periodic",
          tag: "periodic-status",
          createdAt: Date.now() - 3_600_000,
          wake: true,
          intervalMs: 1_800_000,
          count: 100000,
          fires: 3,
        },
      ]);
      const pi = makeFakePi();
      pb.recoverPersistedTimers(pi);

      const live = timerMod.timerManager.listTimers("recovered-defer");
      assert.equal(live.length, 1, "recurrence re-armed during recovery (unchanged)");
      assert.equal(live[0].fires, 4, "fires counter advanced");
      assert.equal(readTimerFile()[0].fires, 4, "disk carries the advanced counter");

      flushRecoveredFires(pi);
      await flushDeferred();
      assert.equal(pi.sent.length, 1, "overdue tick delivered post-settle");
      assert.equal(pi.sent[0].options.triggerTurn, true);
    });

    it("flush with an empty queue is a no-op (idempotent double registration)", () => {
      process.chdir(tmp);
      const pi = makeFakePi();
      flushRecoveredFires(pi); // primary listener already drained
      flushRecoveredFires(pi); // fallback listener sees empty queue
      assert.equal(pi.sent.length, 0, "no double delivery from double registration");
    });
  });

  // ── recovered fires carry the live timing marker ────────────────────────

  describe("recovered fire text carries the live timing marker", () => {
    it("REGRESSION: wake:true recovered fire reuses the set-for/fired/drift marker", async () => {
      process.chdir(tmp);
      timerMod.timerManager.clearSession("recovered-timing");
      writeTimerFile([
        {
          id: "rec-timing",
          sessionId: "recovered-timing",
          firesAt: Date.now() - 60_000,
          reason: "recovered timing",
          createdAt: Date.now() - 3_600_000,
          wake: true,
        },
      ]);
      const pi = makeFakePi();
      pb.recoverPersistedTimers(pi);
      flushRecoveredFires(pi);
      await flushDeferred();
      assert.equal(pi.sent.length, 1);
      const text = pi.sent[0].params.content[0].text;
      assert.match(
        text,
        /recovered timing - set for /,
        "marker reused — the fire must not read as on-time scheduled text",
      );
      assert.match(text, /, fired .*drift /, "drift stated like every live fire");
      assert.match(text, /elapsed since scheduled\. Resume the task\./, "live wake tail preserved");
    });

    it("a late recovered fire logs its delay once", async () => {
      process.chdir(tmp);
      timerMod.timerManager.clearSession("recovered-timing");
      writeTimerFile([
        {
          id: "rec-late",
          sessionId: "recovered-timing",
          firesAt: Date.now() - 1_500_000, // 25 min overdue
          reason: "recovered late",
          createdAt: Date.now() - 1_800_000,
          wake: true,
        },
      ]);
      const pi = makeFakePi();
      pb.recoverPersistedTimers(pi);
      clearLogBuffer();
      flushRecoveredFires(pi);
      await flushDeferred();
      const lateLines = getLogBuffer().filter((e) => e.message.includes("delivered late by"));
      assert.equal(lateLines.length, 1, "exactly one log line carries the recovery delay");
      assert.match(lateLines[0].message, /rec-late/, "the fire is identified in the log");
      assert.match(lateLines[0].message, /delivered late by 25m/, "delay in human units");
    });

    it("an on-time recovered fire logs no late line", async () => {
      process.chdir(tmp);
      timerMod.timerManager.clearSession("recovered-timing");
      writeTimerFile([
        {
          id: "rec-ontime",
          sessionId: "recovered-timing",
          firesAt: Date.now() - 5, // drifted less than a second
          reason: "recovered ontime",
          createdAt: Date.now() - 60_000,
          wake: true,
        },
      ]);
      const pi = makeFakePi();
      pb.recoverPersistedTimers(pi);
      clearLogBuffer();
      flushRecoveredFires(pi);
      await flushDeferred();
      assert.equal(
        getLogBuffer().filter((e) => e.message.includes("delivered late by")).length,
        0,
        "no late line for an on-time recovered fire",
      );
    });
  });
}
