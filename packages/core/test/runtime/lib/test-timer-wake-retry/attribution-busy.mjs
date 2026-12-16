/**
 * Honest cause attribution and the busy-held fire: a timeout-armed retry
 * states the timeout cause, and a fire whose busy ladder is spent parks for one
 * late delivery instead of being dropped.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { makeTimer } from "./harness.mjs";

const {
  WakeRetryQueue,
  WAKE_OUTCOME_TIMEOUT_MS,
  WAKE_RETRY_BACKOFF_MS,
} = await import("../../../../dist/extensions/scheduling/timer/wake-retry.js");

export function registerAttributionBusyCases() {
  // ── honest attribution + cancel retirement + long-run grace ───────────────

  describe("honest attribution: a timeout-armed retry never claims a failed turn", () => {
    it("REGRESSION: the outcome-window timeout arms cause 'timeout', not 'failed', for a non-busy wake", () => {
      const q = new WakeRetryQueue();
      let now = 20_000_000;
      q._setClockForTests(() => now);
      q.trackWake(makeTimer("attr-a"));

      now += WAKE_OUTCOME_TIMEOUT_MS;
      q.drainDue(); // window elapsed, no turn outcome ever arrived (pre-flight abort shape)
      assert.equal(q.pendingRetryCount(), 1, "timeout armed a retry");

      now += WAKE_RETRY_BACKOFF_MS[0];
      const due = q.drainDue();
      assert.equal(due.length, 1);
      assert.equal(
        due[0].cause,
        "timeout",
        "no turn ever failed — the armed retry must carry the timeout cause",
      );
      assert.notEqual(due[0].cause, "failed", "'failed' is reserved for genuine settle failures");
    });

    it("a busy-deferred wake's armed retry keeps cause 'busy' and drains at its own backoff", () => {
      const q = new WakeRetryQueue();
      let now = 21_000_000;
      q._setClockForTests(() => now);
      q.trackWake(makeTimer("attr-b"));
      q.deferBusyWake(makeTimer("attr-b"), 0);
      assert.equal(q.pendingRetryCount(), 1);

      now += WAKE_RETRY_BACKOFF_MS[0];
      assert.deepEqual(
        q.drainDue().map((r) => r.cause),
        ["busy"],
        "the send was held, not failed",
      );
      // The busy-deferred entry's ladder is armed; the outcome window must not
      // re-arm (and re-delay) it on later ticks.
      now += WAKE_OUTCOME_TIMEOUT_MS;
      assert.deepEqual(q.drainDue(), [], "no outcome-window re-arm for a busy-deferred entry");
    });
  });

  // ── busy-held fire: park, then one late delivery (never a silent drop) ───────

  describe("busy-held wake: the ladder spends, the fire is parked, then delivered late", () => {
    it("REGRESSION: busy ladder exhaustion parks the fire; the next idle drain hands it off once; nothing is dropped", () => {
      const q = new WakeRetryQueue();
      let now = 50_000_000;
      q._setClockForTests(() => now);
      q._setMaxAttemptsForTests(1); // one busy rung, then the ladder is spent
      let busy = true;
      q.setActiveRunCheck(() => busy);

      // The send is held (session busy): the one busy rung is armed, not dropped.
      q.trackWake(makeTimer("park-a"));
      q.deferBusyWake(makeTimer("park-a"), 0);
      assert.equal(q.pendingRetryCount(), 1, "the busy rung is armed");
      assert.equal(q.takeExhausted().length, 0);
      assert.equal(q.getStats().exhausted, 0);

      // The rung redelivers into a still-busy session -> ladder spent -> PARK.
      now += WAKE_RETRY_BACKOFF_MS[0];
      const due = q.drainDue();
      assert.deepEqual(due.map((r) => r.cause), ["busy"], "the armed rung carries the busy cause");
      q.trackWake(due[0].timer, due[0].attempt); // redelivery re-tracks
      q.deferBusyWake(makeTimer("park-a"), 1); // attempt 2 > cap 1

      assert.equal(q.pendingRetryCount(), 0, "no rung past the bound");
      assert.equal(q.takeExhausted().length, 0, "a busy-held fire is never dropped");
      assert.equal(q.getStats().exhausted, 0, "the exhaustion counter stays clean");
      assert.equal(q.getStats().heldBusy, 1, "the park is counted as held, not dropped");
      assert.equal(q.outstandingCount(), 1, "the fire is parked, not resolved");

      // A still-busy session holds the park (a mid-run send would be re-parked).
      assert.deepEqual(q.drainParkedBusy(), [], "a busy session holds the parked fire");
      assert.equal(q.outstandingCount(), 1);

      // An unrelated run settles while the fire is parked: neither delivered nor
      // cleared — the park outlives a settle that did not run the wake.
      q.onAgentEnd(false);
      q.onAgentSettled();
      assert.equal(q.getStats().succeeded, 0, "an unrelated settle is not a delivery");
      assert.equal(q.outstandingCount(), 1, "the parked fire survives the settle");

      // Idle now: exactly one late delivery, carrying the whole hold span.
      busy = false;
      const parked = q.drainParkedBusy();
      assert.equal(parked.length, 1, "the held fire is delivered late");
      assert.equal(parked[0].timer.id, "park-a");
      assert.equal(parked[0].heldMs, WAKE_RETRY_BACKOFF_MS[0], "the whole hold span is reported");
      assert.deepEqual(q.drainParkedBusy(), [], "handed off exactly once");
      assert.equal(q.takeExhausted().length, 0, "still nothing dropped");
    });

    it("a late-delivered fire whose turn fails still retires at the cap (failed ladder unchanged)", () => {
      const q = new WakeRetryQueue();
      q._setMaxAttemptsForTests(1);
      let now = 51_000_000;
      q._setClockForTests(() => now);
      let busy = true;
      q.setActiveRunCheck(() => busy);

      q.trackWake(makeTimer("park-fail"));
      q.deferBusyWake(makeTimer("park-fail"), 0);
      now += WAKE_RETRY_BACKOFF_MS[0];
      q.trackWake(q.drainDue()[0].timer, 1);
      q.deferBusyWake(makeTimer("park-fail"), 1); // parked

      busy = false;
      const [parked] = q.drainParkedBusy();
      assert.equal(parked.timer.id, "park-fail");

      // The late delivery re-tracks at attempt 0; its turn fails -> one fresh
      // failed redelivery, then the cap drops it exactly as before.
      q.trackWake(parked.timer, 0, { continueHold: true }); // the parked handoff re-tracks its own fire
      q.onAgentEnd(true);
      q.onAgentSettled();
      assert.equal(q.pendingRetryCount(), 1, "the failed turn armed one redelivery");
      now += WAKE_RETRY_BACKOFF_MS[0];
      const due = q.drainDue();
      assert.deepEqual(
        due.map((r) => r.cause),
        ["failed"],
        "'failed' stays reserved for a genuine failed turn",
      );
      q.trackWake(due[0].timer, due[0].attempt);
      q.onAgentEnd(true);
      q.onAgentSettled();
      assert.equal(q.pendingRetryCount(), 0, "the cap still retires a failed chain");
      assert.equal(q.takeExhausted().length, 1, "a genuinely failed chain still drops");
    });

    it("REGRESSION: a cancel during the parked state withdraws the fire", () => {
      const q = new WakeRetryQueue();
      q._setMaxAttemptsForTests(1);
      let now = 52_000_000;
      q._setClockForTests(() => now);
      q.trackWake(makeTimer("park-cancel"));
      q.deferBusyWake(makeTimer("park-cancel"), 0);
      now += WAKE_RETRY_BACKOFF_MS[0];
      q.trackWake(q.drainDue()[0].timer, 1);
      q.deferBusyWake(makeTimer("park-cancel"), 1); // parked
      assert.equal(q.outstandingCount(), 1, "pre-condition: parked");

      q.retireTimer("park-cancel");
      assert.equal(q.outstandingCount(), 0, "the parked fire is withdrawn with the cancel");
      assert.equal(q.isRetired("park-cancel"), true, "retirement marked for in-flight sends");
      assert.deepEqual(q.drainParkedBusy(), [], "a cancelled parked fire never delivers late");
      assert.equal(q.getStats().succeeded, 0, "a cancel is not a delivery");
    });

    it("REGRESSION: a newer fire of the same id reports its OWN hold, not the parked predecessor's chain", () => {
      const q = new WakeRetryQueue();
      q._setMaxAttemptsForTests(1); // one busy rung per fire, then the ladder is spent
      let now = 60_000_000;
      q._setClockForTests(() => now);

      // Fire N of a recurring timer: held from T0, its ladder spent, parked.
      q.trackWake(makeTimer("recur-park"));
      q.deferBusyWake(makeTimer("recur-park"), 0);
      now += WAKE_RETRY_BACKOFF_MS[0];
      q.trackWake(q.drainDue()[0].timer, 1);
      q.deferBusyWake(makeTimer("recur-park"), 1); // parked at T0
      assert.equal(q.getStats().heldBusy, 1, "pre-condition: fire N is parked");

      // Ten minutes later the SAME recurring timer fires again (fire N+1): a
      // different ScheduledTimer instance, so its hold window starts now.
      now += 600_000;
      q.trackWake(makeTimer("recur-park"));
      q.deferBusyWake(makeTimer("recur-park"), 0);
      now += WAKE_RETRY_BACKOFF_MS[0];
      q.trackWake(q.drainDue()[0].timer, 1);
      q.deferBusyWake(makeTimer("recur-park"), 1); // parked at fire N+1's own origin
      now += 5_000;

      const parked = q.drainParkedBusy();
      assert.equal(parked.length, 1, "the newer fire is delivered late once");
      assert.equal(
        parked[0].heldMs,
        WAKE_RETRY_BACKOFF_MS[0] + 5_000,
        "the newer fire reports its own hold, not the predecessor chain's 10-minute hold",
      );
    });

    it("REGRESSION: a park reached through a continueHold re-track keeps the ORIGINAL hold origin", () => {
      // The late handoff re-tracks a parked fire at attempt 0 with continueHold,
      // because it continues the SAME fire's delivery chain. Every hold-origin
      // assertion that rides a numbered (attempt >= 1) re-track survives a
      // half-revert of that rule; this one does not: the continuation is held
      // again, its ladder spends, and the re-park must report the WHOLE window
      // from the chain's origin, not just the stretch since the handoff.
      const q = new WakeRetryQueue();
      q._setMaxAttemptsForTests(1); // one busy rung per fire, then the ladder is spent
      let now = 70_000_000;
      q._setClockForTests(() => now);

      // Fire held at T0, ladder spent, parked.
      q.trackWake(makeTimer("chain-origin"));
      q.deferBusyWake(makeTimer("chain-origin"), 0); // hold origin = T0
      now += WAKE_RETRY_BACKOFF_MS[0];
      q.trackWake(q.drainDue()[0].timer, 1);
      q.deferBusyWake(makeTimer("chain-origin"), 1); // parked; origin stays T0

      // The late handoff: delivered once, then re-tracked as the chain's
      // continuation (attempt 0 + continueHold).
      const [handoff] = q.drainParkedBusy();
      assert.equal(handoff.timer.id, "chain-origin", "pre-condition: the fire is handed off once");
      assert.equal(handoff.heldMs, WAKE_RETRY_BACKOFF_MS[0], "pre-condition: first window");
      q.trackWake(handoff.timer, 0, { continueHold: true });

      // Held again and spent again: the continuation parks.
      now += 12_000;
      q.deferBusyWake(makeTimer("chain-origin"), 0); // held again: one fresh rung
      now += WAKE_RETRY_BACKOFF_MS[0];
      q.trackWake(q.drainDue()[0].timer, 1); // rung re-tracks at attempt 1
      q.deferBusyWake(makeTimer("chain-origin"), 1); // 2 > cap 1 -> park

      const [reparked] = q.drainParkedBusy();
      assert.equal(reparked.timer.id, "chain-origin");
      assert.equal(
        reparked.heldMs,
        2 * WAKE_RETRY_BACKOFF_MS[0] + 12_000,
        "the re-park reports the whole held window from the chain's origin",
      );
    });
  });
}
