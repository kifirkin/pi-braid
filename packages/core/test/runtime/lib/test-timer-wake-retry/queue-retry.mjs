/**
 * Unit cases for the failed-wake retry queue: the failed-turn backoff chain,
 * the bounded-exhaustion cap, recovered-fire deferral, and the successful
 * wake turn that clears an armed retry chain.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { makeTimer } from "./harness.mjs";

const {
  WakeRetryQueue,
  WAKE_OUTCOME_TIMEOUT_MS,
  WAKE_RETRY_MAX_ATTEMPTS,
  WAKE_RETRY_BACKOFF_MS,
} = await import("../../../../dist/extensions/scheduling/timer/wake-retry.js");

export function registerQueueRetryCases() {
  // ── Fix 2: WakeRetryQueue unit behavior ──────────────────────────────────────

  describe("fix 2: WakeRetryQueue (failed wake fires retry with bounded backoff)", () => {
    it("failed turn -> retry scheduled at backoff[0], drained when due, then cleared", () => {
      const q = new WakeRetryQueue();
      let now = 1_000_000;
      q._setClockForTests(() => now);

      q.trackWake(makeTimer("t1"));
      assert.equal(q.outstandingCount(), 1);

      q.onAgentEnd(true); // provider 401
      q.onAgentSettled();
      assert.equal(q.outstandingCount(), 0, "outstanding wake resolved at settle");
      assert.equal(q.pendingRetryCount(), 1, "undelivered wake scheduled for retry");

      assert.deepEqual(
        q.drainDue().map((r) => r.timer.id),
        [],
        "backoff not elapsed yet",
      );
      now += 5_000;
      const due = q.drainDue();
      assert.deepEqual(
        due.map((r) => ({ id: r.timer.id, attempt: r.attempt })),
        [{ id: "t1", attempt: 1 }],
        "retry due after backoff[0]=5s",
      );
      assert.equal(q.pendingRetryCount(), 0, "drained entry removed (redelivery owns it now)");
    });

    it("successful turn resolves the outstanding wake (no retry)", () => {
      const q = new WakeRetryQueue();
      q.trackWake(makeTimer("t2"));
      q.onAgentEnd(false);
      q.onAgentSettled();
      assert.equal(q.pendingRetryCount(), 0);
      assert.equal(q.getStats().succeeded, 1);
    });

    it("aborted turn is NOT a failure (deliberate stop, content already in history)", () => {
      const q = new WakeRetryQueue();
      q.trackWake(makeTimer("t3"));
      q.onAgentEnd(false); // stopReason "aborted" is not "error"
      q.onAgentSettled();
      assert.equal(q.pendingRetryCount(), 0);
    });

    it("redelivered wake that fails again backs off longer (attempt chain)", () => {
      const q = new WakeRetryQueue();
      let now = 1_000;
      q._setClockForTests(() => now);
      q.trackWake(makeTimer("t4"));

      // failure #1 -> retry attempt 1 after 5s
      q.onAgentEnd(true);
      q.onAgentSettled();
      now += 5_000;
      const first = q.drainDue();
      assert.deepEqual(
        first.map((r) => r.attempt),
        [1],
      );

      // redelivery tracked at attempt 1; fails again -> attempt 2 after 15s
      q.trackWake(first[0].timer, 1);
      q.onAgentEnd(true);
      q.onAgentSettled();
      now += 5_000;
      assert.deepEqual(q.drainDue(), [], "attempt-2 backoff is 15s, not 5s");
      now += 10_000;
      const second = q.drainDue();
      assert.deepEqual(
        second.map((r) => r.attempt),
        [2],
        "second failure escalates the backoff tier",
      );
    });

    it("wake with no outcome (pre-flight abort) times out and retries anyway", () => {
      const q = new WakeRetryQueue();
      let now = 2_000_000;
      q._setClockForTests(() => now);
      q.trackWake(makeTimer("t5"));

      now += WAKE_OUTCOME_TIMEOUT_MS - 1;
      assert.deepEqual(q.drainDue(), [], "inside the outcome window: nothing to do");

      now += 1; // deadline passes — no agent_end/agent_settled ever arrived
      assert.deepEqual(
        q.drainDue().length,
        0,
        "timeout schedules a retry, not an immediate redelivery",
      );
      assert.equal(q.pendingRetryCount(), 1, "timed-out wake re-armed for retry");
      now += 5_000;
      const due = q.drainDue();
      assert.equal(due.length, 1, "retry delivers after its backoff");
      assert.equal(due[0].attempt, 1);
    });

    it("retries are bounded: after MAX redeliveries the fire is marked exhausted", () => {
      const q = new WakeRetryQueue();
      q._setMaxAttemptsForTests(WAKE_RETRY_MAX_ATTEMPTS); // pin the cap (setting could differ)
      let now = 3_000_000;
      q._setClockForTests(() => now);
      q.trackWake(makeTimer("t6"));

      for (let attempt = 1; attempt <= WAKE_RETRY_MAX_ATTEMPTS; attempt++) {
        q.onAgentEnd(true);
        q.onAgentSettled(); // schedule attempt N
        now += WAKE_RETRY_BACKOFF_MS[attempt - 1]; // advance past attempt N's backoff
        const due = q.drainDue();
        assert.equal(due.length, 1, `redelivery ${attempt} due`);
        assert.equal(due[0].attempt, attempt);
        q.trackWake(due[0].timer, due[0].attempt); // redelivery re-tracks
      }

      // The (MAX+1)-th failure exhausts the bound.
      q.onAgentEnd(true);
      q.onAgentSettled();
      assert.equal(q.pendingRetryCount(), 0, "no retry scheduled past the bound");
      assert.equal(q.getStats().exhausted, 1, "exhaustion counted");
      assert.equal(q.takeExhausted().length, 1, "exhausted fire surfaced for a final notice");
      assert.equal(q.takeExhausted().length, 0, "exhausted drain is one-shot");
    });

    it("deferred recovered fires: defer -> take drains once; flush-failure re-defers", () => {
      const q = new WakeRetryQueue();
      q.deferRecoveredFire({ id: "r1", sessionId: "s", reason: "recovered", wake: true });
      q.deferRecoveredFire({ id: "r2", sessionId: "s", reason: "silent one", wake: false });
      assert.equal(q.deferredRecoveredCount(), 2);
      const taken = q.takeRecoveredFires();
      assert.deepEqual(
        taken.map((t) => t.id),
        ["r1", "r2"],
      );
      assert.equal(q.deferredRecoveredCount(), 0);
      q.deferRecoveredFire(taken[0]);
      assert.equal(q.deferredRecoveredCount(), 1, "re-deferral on send failure");
    });
  });

  // ── a successful wake turn clears the pending retry chain ──────────────

  describe("successful wake turn clears the pending retry chain", () => {
    it("REVERT-PROOF: redelivered wake whose turn succeeds cancels the armed retry", () => {
      const q = new WakeRetryQueue();
      let now = 4_000_000;
      q._setClockForTests(() => now);

      // Original fire fails -> retry attempt 1 armed.
      q.trackWake(makeTimer("success-a"));
      q.onAgentEnd(true);
      q.onAgentSettled();
      assert.equal(q.pendingRetryCount(), 1);

      // Retry pops and is redelivered (tracked at attempt 1).
      now += WAKE_RETRY_BACKOFF_MS[0];
      const due = q.drainDue();
      assert.equal(due.length, 1);
      q.trackWake(due[0].timer, due[0].attempt);

      // The redelivered turn runs LONG (>60s): the outcome window elapses with
      // no settle, so drainDue arms retry attempt 2 while the turn is running.
      now += WAKE_OUTCOME_TIMEOUT_MS;
      q.drainDue();
      assert.equal(
        q.pendingRetryCount(),
        1,
        "retry armed by the outcome timeout during the long turn",
      );

      // The redelivered turn settles SUCCESSFULLY -> the retry chain must clear.
      q.onAgentEnd(false);
      q.onAgentSettled();
      assert.equal(q.pendingRetryCount(), 0, "first successful wake turn clears pending retries");

      // No further redelivery attempt is ever scheduled for the fire.
      now += 10 * 60_000;
      assert.deepEqual(q.drainDue(), [], "retry chain cleared on first success");
    });

    it("original wake whose long turn succeeds also clears the false-timeout retry", () => {
      const q = new WakeRetryQueue();
      let now = 5_000_000;
      q._setClockForTests(() => now);

      q.trackWake(makeTimer("success-b"));
      now += WAKE_OUTCOME_TIMEOUT_MS;
      q.drainDue(); // outcome timeout during the long turn -> retry armed
      assert.equal(q.pendingRetryCount(), 1);
      assert.equal(q.outstandingCount(), 1, "entry kept (marked) so the settle can still resolve it");

      q.onAgentEnd(false);
      q.onAgentSettled();
      assert.equal(q.pendingRetryCount(), 0, "success clears the armed retry");
      assert.equal(q.getStats().succeeded, 1);
    });

    it("genuinely failed fire still retries to the cap (chain not over-cleared)", () => {
      const q = new WakeRetryQueue();
      q._setMaxAttemptsForTests(WAKE_RETRY_MAX_ATTEMPTS); // pin the cap (setting could differ)
      let now = 6_000_000;
      q._setClockForTests(() => now);

      q.trackWake(makeTimer("success-c"));
      for (let attempt = 1; attempt <= WAKE_RETRY_MAX_ATTEMPTS; attempt++) {
        q.onAgentEnd(true);
        q.onAgentSettled();
        assert.equal(
          q.pendingRetryCount(),
          1,
          `attempt ${attempt} armed exactly once (no double-arm)`,
        );
        now += WAKE_RETRY_BACKOFF_MS[attempt - 1];
        const drained = q.drainDue();
        assert.equal(drained.length, 1);
        assert.equal(drained[0].attempt, attempt);
        q.trackWake(drained[0].timer, drained[0].attempt);
      }
      q.onAgentEnd(true);
      q.onAgentSettled();
      assert.equal(q.pendingRetryCount(), 0);
      assert.equal(q.getStats().exhausted, 1, "bound still exhausts at the cap");
    });

    it("timeout during a long FAILED turn re-arms once (no double redelivery)", () => {
      const q = new WakeRetryQueue();
      let now = 7_000_000;
      q._setClockForTests(() => now);

      q.trackWake(makeTimer("success-d"));
      now += WAKE_OUTCOME_TIMEOUT_MS;
      q.drainDue(); // timeout arms retry 1, entry kept + marked
      q.onAgentEnd(true);
      q.onAgentSettled(); // genuine failure escalates the SAME entry
      assert.equal(q.pendingRetryCount(), 1, "settle failure replaces, never stacks");
      now += WAKE_RETRY_BACKOFF_MS[0];
      const due = q.drainDue();
      assert.deepEqual(
        due.map((r) => r.attempt),
        [1],
      );
    });
  });
}
