/**
 * Outcome-window and retryable-failure hold cases: the 240s window that covers
 * a legitimately long wake turn, the bounded hold that keeps a redelivery out
 * of pi-core's own auto-retry cycle, and the exhaustion cap overrides.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { makeTimer } from "./harness.mjs";

const {
  WakeRetryQueue,
  WAKE_OUTCOME_TIMEOUT_MS,
  WAKE_RETRY_MAX_ATTEMPTS,
  WAKE_RETRY_BACKOFF_MS,
  isRetryableWakeError,
} = await import("../../../../dist/extensions/scheduling/timer/wake-retry.js");
const { MAX_WAKE_ATTEMPTS_DEFAULT } = await import(
  "../../../../dist/lib/config/braid-settings.js"
);

export function registerOutcomeHoldCases() {
  // ── long-turn timeout + retryable-failure hold ──────────────────

  describe("outcome timeout 240s covers long legitimate wake turns", () => {
    it("REVERT-PROOF: wake turn still running at 180s -> NO retry armed", () => {
      const q = new WakeRetryQueue();
      let now = 7_500_000;
      q._setClockForTests(() => now);
      q.trackWake(makeTimer("outcome-long"));

      // 180s in (a legitimate babysit wake turn), poll ticks keep running.
      now += 180_000;
      q.drainDue();
      assert.equal(
        q.pendingRetryCount(),
        0,
        "a 180s successful wake turn must not arm a redelivery (the old 60s timeout did)",
      );

      // The turn settles successfully — nothing was ever armed.
      q.onAgentEnd(false);
      q.onAgentSettled();
      assert.equal(q.pendingRetryCount(), 0);
      now += 10 * 60_000;
      assert.deepEqual(q.drainDue(), [], "no spurious redelivery ever fires");
    });

    it("a genuinely hung run still times out (240s window, bounded)", () => {
      const q = new WakeRetryQueue();
      let now = 7_600_000;
      q._setClockForTests(() => now);
      q.trackWake(makeTimer("outcome-hang"));
      now += WAKE_OUTCOME_TIMEOUT_MS - 1;
      assert.deepEqual(q.drainDue(), [], "inside the (new) outcome window");
      now += 1;
      q.drainDue();
      assert.equal(q.pendingRetryCount(), 1, "hangs still re-arm after 240s");
    });
  });

  describe("retryable-failure hold defers redelivery during pi-core auto-retry", () => {
    it("REVERT-PROOF: retryable failure mid-retry-cycle does NOT arm a redelivery", () => {
      const q = new WakeRetryQueue();
      let now = 8_000_000;
      q._setClockForTests(() => now);
      q._setRetryHoldForTests(60_000);

      q.trackWake(makeTimer("outcome-hold"));
      // pi-core's retry cycle: attempt 1 fails retryable at t+50s...
      now += 50_000;
      q.onAgentEnd(true, "Connection error: socket hang up");
      // ...poll tick at t+70s: pre- this armed the outcome timeout (70s >
      // 60s) and the redelivery fired 5s later, mid-cycle — the flood source.
      now += 20_000;
      assert.deepEqual(q.drainDue(), [], "hold active: outcome timeout must not arm");
      assert.equal(q.pendingRetryCount(), 0, "no mid-cycle redelivery armed");

      // pi-core's retry SUCCEEDS: the run's final agent_end + settle.
      q.onAgentEnd(false);
      q.onAgentSettled();
      assert.equal(q.getStats().succeeded, 1, "run recovered by pi-core's retry");
      now += 10 * 60_000;
      assert.deepEqual(q.drainDue(), [], "no redelivery was ever armed");
    });

    it("hold expiry re-enables the outcome timeout (bounded re-check)", () => {
      const q = new WakeRetryQueue();
      let now = 9_000_000;
      q._setClockForTests(() => now);
      q._setRetryHoldForTests(400_000); // hold LONGER than the 240s outcome window

      q.trackWake(makeTimer("outcome-expiry"));
      now += 50_000;
      q.onAgentEnd(true, "upstream request timeout"); // hold until t+450s
      now += 250_000; // t+300s: outcome timeout elapsed BUT hold still active
      q.drainDue();
      assert.equal(q.pendingRetryCount(), 0, "hold outranks the outcome timeout");
      now += 150_000; // t+450s: hold expired, no settle ever came (hung run)
      q.drainDue();
      assert.equal(q.pendingRetryCount(), 1, "arms after the hold expires (bounded)");
      now += 5_000;
      assert.equal(q.drainDue().length, 1, "retry delivers after its backoff");
    });

    it("retryable failures REFRESH the hold on every attempt (long multi-retry cycles stay covered)", () => {
      const q = new WakeRetryQueue();
      let now = 12_000_000;
      q._setClockForTests(() => now);
      q._setRetryHoldForTests(100_000); // per-attempt hold; refresh extends it
      q.trackWake(makeTimer("outcome-refresh"));

      now += 200_000;
      q.onAgentEnd(true, "connection error: other side closed"); // hold until +300s
      now += 40_000; // t+240s: outcome window elapsed, hold active -> suppressed
      q.drainDue();
      assert.equal(q.pendingRetryCount(), 0, "hold suppresses past the 240s outcome deadline");
      now += 10_000; // t+250s: pi-core's NEXT retry attempt also fails
      q.onAgentEnd(true, "connection error: other side closed"); // refreshed: +350s
      now += 50_000; // t+300s: the FIRST hold would have expired here
      q.drainDue();
      assert.equal(
        q.pendingRetryCount(),
        0,
        "refreshed hold still suppresses (multi-attempt cycles covered)",
      );
      now += 50_000; // t+350s: last hold expired, no settle ever came (hung run)
      q.drainDue();
      assert.equal(q.pendingRetryCount(), 1, "arms after the LAST hold expires (bounded)");
    });

    it("settle-failure after pi-core retries exhaust arms exactly ONE ladder (hold never suppresses settle)", () => {
      const q = new WakeRetryQueue();
      let now = 11_000_000;
      q._setClockForTests(() => now);
      q._setRetryHoldForTests(60_000);
      q.trackWake(makeTimer("outcome-ladder"));

      now += 50_000;
      q.onAgentEnd(true, "connection error: getaddrinfo ENOTFOUND"); // pi-core attempt 1
      now += 6_000; // t+56s: retries exhausted -> settle with final failure
      q.onAgentEnd(true, "connection error: getaddrinfo ENOTFOUND");
      q.onAgentSettled();
      assert.equal(q.pendingRetryCount(), 1, "exactly one retry armed at the settle");

      now += 20_000; // t+76s: the ladder's backoff[0] elapsed at t+61s
      const due = q.drainDue();
      assert.deepEqual(
        due.map((r) => r.attempt),
        [1],
        "exactly ONE ladder, delivered once",
      );
      assert.equal(q.pendingRetryCount(), 0, "drained once — no double-arm residue");
    });

    it("non-retryable failure (auth/quota) arms at settle immediately (no hold)", () => {
      const q = new WakeRetryQueue();
      let now = 10_000_000;
      q._setClockForTests(() => now);
      q.trackWake(makeTimer("outcome-auth"));
      q.onAgentEnd(true, "HTTP 401 Unauthorized");
      q.onAgentSettled();
      assert.equal(q.pendingRetryCount(), 1, "non-retryable failures arm at settle");
    });

    it("settle clears an active hold (stale hold never suppresses the NEXT wake)", () => {
      const q = new WakeRetryQueue();
      let now = 13_000_000;
      q._setClockForTests(() => now);
      q._setRetryHoldForTests(600_000);
      q.trackWake(makeTimer("outcome-clear-a"));
      q.onAgentEnd(true, "request timeout"); // hold armed
      q.onAgentEnd(false);
      q.onAgentSettled(); // cycle resolved successfully — hold must die with it

      q.trackWake(makeTimer("outcome-clear-b"));
      now += WAKE_OUTCOME_TIMEOUT_MS;
      q.drainDue();
      assert.equal(q.pendingRetryCount(), 1, "no stale hold: the fresh wake times out normally");
    });

    it("retryable classification mirrors pi-core's classes (hold scope)", () => {
      // retryable (hold): transport, premature stream end, timeout, 5xx, 429
      assert.equal(isRetryableWakeError("Connection error: other side closed"), true);
      assert.equal(isRetryableWakeError("stream ended without a terminal event"), true);
      assert.equal(isRetryableWakeError("request timed out after 30000ms"), true);
      assert.equal(isRetryableWakeError("HTTP 503 Service Unavailable"), true);
      assert.equal(isRetryableWakeError("terminated"), true);
      assert.equal(isRetryableWakeError("overloaded_error"), true);
      // non-retryable (never hold): auth, quota/billing, context overflow-ish
      assert.equal(isRetryableWakeError("HTTP 401 Unauthorized"), false);
      assert.equal(isRetryableWakeError("HTTP 413 Payload Too Large"), false);
      assert.equal(isRetryableWakeError("insufficient_quota: monthly limit"), false);
      assert.equal(isRetryableWakeError(undefined), false);
      assert.equal(isRetryableWakeError(""), false);
    });

    it("override cap 2 exhausts after 2 redeliveries (setting plumbing)", () => {
      const q = new WakeRetryQueue();
      let now = 14_000_000;
      q._setClockForTests(() => now);
      q._setMaxAttemptsForTests(2);
      q.trackWake(makeTimer("outcome-cap"));
      for (let attempt = 1; attempt <= 2; attempt++) {
        q.onAgentEnd(true); // no errorMessage: non-retryable, no hold
        q.onAgentSettled();
        now += WAKE_RETRY_BACKOFF_MS[attempt - 1];
        const due = q.drainDue();
        assert.equal(due.length, 1, `redelivery ${attempt} due under the override cap`);
        q.trackWake(due[0].timer, due[0].attempt);
      }
      q.onAgentEnd(true);
      q.onAgentSettled();
      assert.equal(q.getStats().exhausted, 1, "exhausts at the override cap (2)");
      assert.equal(q.takeExhausted().length, 1);
    });

    it("default cap is 3 and matches the settings default", () => {
      assert.equal(WAKE_RETRY_MAX_ATTEMPTS, 3);
      assert.equal(MAX_WAKE_ATTEMPTS_DEFAULT, 3);
    });
  });
}
