/**
 * End-to-end wiring cases: agent_end records the outcome, agent_settled
 * resolves or arms the retry, and the poll/TURN_END tick drains it through the
 * timer extension's real handlers.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { tmp, makeFakePi, flushDeferred, sleep } from "./harness.mjs";

const timerMod = await import("../../../../dist/extensions/scheduling/timer/index.js");
const {
  wakeRetryQueue,
  WAKE_OUTCOME_TIMEOUT_MS,
  WAKE_RETRY_MAX_ATTEMPTS,
  WAKE_RETRY_BACKOFF_MS,
} = await import("../../../../dist/extensions/scheduling/timer/wake-retry.js");
const { getLogBuffer, clearLogBuffer } = await import("../../../../dist/lib/core/logger.js");
const { registerWakeGate } = await import("../../../../dist/lib/utils/wake-gate.js");

export function registerE2eCases() {
  // ── Fix 2 + 4 e2e: extension wiring (agent_end -> settle -> drain on tick) ──

  describe("e2e: failed wake turn retries via poll/TURN_END ticks (no user turn)", () => {
    it("wake fire -> provider error turn -> backoff retry redelivered on next tick", async () => {
      process.chdir(tmp);
      const pi = makeFakePi();
      timerMod.default(pi);
      wakeRetryQueue._setMaxAttemptsForTests(WAKE_RETRY_MAX_ATTEMPTS); // pin the cap
      const ctx = { sessionManager: { getSessionId: () => "retry-session" } };
      pi.emit("session_start", {}, ctx);

      timerMod.scheduleTimer("retry-session", 30, "resume the build", undefined, true);
      await sleep(80); // let it expire

      // TURN_END/TOOL_EXECUTION_END path delivers the fire (setTimeout(0) guard).
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 1, "wake fire delivered");
      assert.equal(pi.sent[0].options.triggerTurn, true);
      assert.equal(wakeRetryQueue.outstandingCount(), 1, "fire tracked as outstanding");

      // The wake turn FAILS with a provider error (401).
      pi.emit(
        "agent_end",
        { messages: [{ role: "assistant", stopReason: "error", errorMessage: "HTTP 401" }] },
        ctx,
      );
      pi.emit("agent_settled", {}, ctx);
      assert.equal(wakeRetryQueue.outstandingCount(), 0);
      assert.equal(wakeRetryQueue.pendingRetryCount(), 1, "undelivered wake armed for retry");

      // Backoff not yet elapsed: the next tick must NOT redeliver.
      wakeRetryQueue._setClockForTests(() => Date.now());
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 1, "inside backoff window: no redelivery");

      // Backoff elapsed (advance the queue clock past backoff[0]=5s).
      wakeRetryQueue._setClockForTests(() => Date.now() + 5_000);
      pi.emit("tool_execution_end", {}, ctx); // same tick path as TURN_END
      await flushDeferred();
      assert.equal(pi.sent.length, 2, "retry redelivered on the next poll/TURN_END tick");
      assert.equal(pi.sent[1].options.triggerTurn, true, "retry is a wake");
      assert.match(pi.sent[1].params.content[0].text, /retry 1\/3/, "retry marked for the agent");
      assert.match(
        pi.sent[1].params.content[0].text,
        /resume the build/,
        "original reason preserved",
      );
      assert.equal(wakeRetryQueue.outstandingCount(), 1, "redelivery tracked again");

      // The retry turn SUCCEEDS -> no further retries.
      pi.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, ctx);
      pi.emit("agent_settled", {}, ctx);
      assert.equal(wakeRetryQueue.pendingRetryCount(), 0, "delivered wake not retried");
      pi.emit("session_shutdown", {}, ctx); // stop the real 1s poller interval
    });

    it("successful outcome clears the outstanding wake with no retry scheduled", async () => {
      process.chdir(tmp);
      const pi = makeFakePi();
      timerMod.default(pi);
      const ctx = { sessionManager: { getSessionId: () => "happy-path" } };
      pi.emit("session_start", {}, ctx);

      timerMod.scheduleTimer("happy-path", 30, "happy path", undefined, true);
      await sleep(60);
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 1);

      pi.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, ctx);
      pi.emit("agent_settled", {}, ctx);
      assert.equal(wakeRetryQueue.pendingRetryCount(), 0, "success: no retry");
      assert.equal(wakeRetryQueue.getStats().succeeded >= 1, true);
      pi.emit("session_shutdown", {}, ctx); // stop the poller interval
    });

    it("e2e: retryable provider error holds the redelivery while pi-core retries (wiring: agent_end errorMessage -> queue)", async () => {
      process.chdir(tmp);
      const pi = makeFakePi();
      timerMod.default(pi);
      const ctx = { sessionManager: { getSessionId: () => "retryable-hold" } };
      pi.emit("session_start", {}, ctx);

      timerMod.scheduleTimer("retryable-hold", 30, "resume the deploy", undefined, true);
      await sleep(80);
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 1, "wake fire delivered");

      // Pin the clock 250s past the delivery: pre- (60s timeout) — and
      // even post- without the hold — this tick would arm a retry.
      const fireTime = Date.now();
      wakeRetryQueue._setClockForTests(() => fireTime + 250_000);
      wakeRetryQueue._setRetryHoldForTests(300_000); // hold past the pinned clock
      // The wake turn fails with a RETRYABLE provider error (pi-core is
      // auto-retrying inside the same run — no settle yet).
      pi.emit(
        "agent_end",
        {
          messages: [
            {
              role: "assistant",
              stopReason: "error",
              errorMessage: "Connection error: socket hang up",
            },
          ],
        },
        ctx,
      );
      // Poll ticks keep running during pi-core's retry cycle.
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 1, "hold active: NO mid-retry-cycle redelivery");
      assert.equal(wakeRetryQueue.pendingRetryCount(), 0, "nothing armed");

      // pi-core's retry succeeds: final outcome success.
      wakeRetryQueue._setClockForTests(() => fireTime + 260_000);
      pi.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, ctx);
      pi.emit("agent_settled", {}, ctx);
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 1, "recovered run: no redelivery ever fires");
      pi.emit("session_shutdown", {}, ctx); // stop the poller interval
    });

    it("REGRESSION: a timeout-armed redelivery says 'no turn outcome within the window', never 'turn failed'", async () => {
      process.chdir(tmp);
      const pi = makeFakePi();
      timerMod.default(pi);
      const ctx = { sessionManager: { getSessionId: () => "honest-e2e" } };
      pi.emit("session_start", {}, ctx);

      timerMod.scheduleTimer("honest-e2e", 30, "resume the audit", undefined, true);
      await sleep(80);
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 1, "wake fire delivered");

      // The wake's send never produces a turn (pre-flight abort shape): the
      // outcome window elapses, the timeout arms, the backoff elapses.
      wakeRetryQueue._setClockForTests(() => Date.now() + WAKE_OUTCOME_TIMEOUT_MS + 1_000);
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(wakeRetryQueue.pendingRetryCount(), 1, "timeout armed");
      assert.equal(pi.sent.length, 1, "backoff pending: nothing redelivered yet");

      wakeRetryQueue._setClockForTests(() => Date.now() + WAKE_OUTCOME_TIMEOUT_MS + 12_000);
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 2, "timeout-armed retry redelivered");
      const text = pi.sent[1].params.content[0].text;
      assert.match(text, /no turn outcome within the window; re-delivered/);
      assert.doesNotMatch(text, /turn failed/, "no turn ever failed — the text must not say so");
      pi.emit("session_shutdown", {}, ctx); // stop the poller interval
    });

    it("REGRESSION: cancel retires the fire — no redelivery after a cancel by id", async () => {
      process.chdir(tmp);
      const pi = makeFakePi();
      timerMod.default(pi);
      const ctx = { sessionManager: { getSessionId: () => "retire-e2e" } };
      pi.emit("session_start", {}, ctx);

      const id = timerMod.scheduleTimer("retire-e2e", 30, "babysit the deploy", undefined, true, 60_000);
      await sleep(80);
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 1, "wake fire delivered");

      // The wake turn fails -> the ladder arms (the incident's pre-cancel state).
      pi.emit(
        "agent_end",
        { messages: [{ role: "assistant", stopReason: "error", errorMessage: "HTTP 401" }] },
        ctx,
      );
      pi.emit("agent_settled", {}, ctx);
      assert.equal(wakeRetryQueue.pendingRetryCount(), 1, "retry armed (pre-condition)");

      // The timer is RECURRING (the incident's babysit shape): the first fire
      // re-arms the next one, so the manager entry is still live at cancel
      // time — cancel removes it AND retires the armed ladder.
      assert.equal(timerMod.cancelTimer("retire-e2e", id), true, "owner cancels");
      assert.equal(wakeRetryQueue.pendingRetryCount(), 0, "cancel retires the armed ladder");

      wakeRetryQueue._setClockForTests(() => Date.now() + 60_000);
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 1, "no redelivery after the cancel");
      pi.emit("session_shutdown", {}, ctx); // stop the poller interval
    });

    it("REGRESSION: cancel-by-id retires a FIRED one-shot's armed ladder (the manager lookup misses it)", async () => {
      process.chdir(tmp);
      const pi = makeFakePi();
      timerMod.default(pi);
      const ctx = { sessionManager: { getSessionId: () => "retire-shot" } };
      pi.emit("session_start", {}, ctx);

      const id = timerMod.scheduleTimer("retire-shot", 30, "one-shot babysit", undefined, true);
      await sleep(80);
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 1, "fired");
      pi.emit(
        "agent_end",
        { messages: [{ role: "assistant", stopReason: "error", errorMessage: "HTTP 401" }] },
        ctx,
      );
      pi.emit("agent_settled", {}, ctx);
      assert.equal(wakeRetryQueue.pendingRetryCount(), 1, "ladder armed");
      assert.equal(
        timerMod.timerManager.listTimers("retire-shot").length,
        0,
        "one-shot deleted from the manager at expiry (delete-on-detection)",
      );

      assert.equal(
        timerMod.cancelTimer("retire-shot", id),
        false,
        "the manager lookup misses the fired one-shot",
      );
      assert.equal(wakeRetryQueue.pendingRetryCount(), 0, "the ladder retired anyway");
      wakeRetryQueue._setClockForTests(() => Date.now() + 60_000);
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 1, "no redelivery after the cancel");
      pi.emit("session_shutdown", {}, ctx); // stop the poller interval
    });

    it("REGRESSION: cancelTimersByTag retires every matching fire and ladder", async () => {
      process.chdir(tmp);
      const pi = makeFakePi();
      timerMod.default(pi);
      const ctx = { sessionManager: { getSessionId: () => "retire-tag" } };
      pi.emit("session_start", {}, ctx);

      timerMod.scheduleTimer("retire-tag", 30, "tagged babysit a", "retire-tag", true);
      timerMod.scheduleTimer("retire-tag", 60_000, "tagged babysit b", "retire-tag", true);
      await sleep(80);
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 1, "the first timer fired");
      pi.emit(
        "agent_end",
        { messages: [{ role: "assistant", stopReason: "error", errorMessage: "HTTP 401" }] },
        ctx,
      );
      pi.emit("agent_settled", {}, ctx);
      assert.equal(wakeRetryQueue.pendingRetryCount(), 1, "ladder armed");

      const n = timerMod.cancelTimersByTag("retire-tag", "retire-tag");
      assert.equal(n, 1, "the surviving tagged timer cancelled");
      assert.equal(wakeRetryQueue.pendingRetryCount(), 0, "ladder retired with the tag cancel");

      wakeRetryQueue._setClockForTests(() => Date.now() + 120_000);
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 1, "no redelivery after the tag cancel");
      pi.emit("session_shutdown", {}, ctx); // stop the poller interval
    });

    it("REGRESSION: a cancel inside the deferred-fire window suppresses the fire itself", async () => {
      process.chdir(tmp);
      const pi = makeFakePi();
      timerMod.default(pi);
      const ctx = { sessionManager: { getSessionId: () => "retire-defer" } };
      pi.emit("session_start", {}, ctx);

      const id = timerMod.scheduleTimer("retire-defer", 30, "babysit the build", undefined, true);
      await sleep(80); // expired in the map, not yet fired
      pi.emit("tool_execution_end", {}, ctx); // checkExpired returns it; fire deferred via setTimeout(0)
      // The fire already left the manager map (delete-on-detection; the
      // deferred delivery holds it), so the manager lookup misses — the
      // cancel's whole effect is the retirement: the deferred fire is
      // suppressed, nothing is tracked, nothing ever sends.
      assert.equal(
        timerMod.cancelTimer("retire-defer", id),
        false,
        "the manager lookup misses — the fire left the map with the deferred delivery",
      );
      await flushDeferred();
      assert.equal(pi.sent.length, 0, "the cancelled timer's fire is suppressed");
      assert.equal(wakeRetryQueue.outstandingCount(), 0, "nothing tracked for a suppressed fire");
      pi.emit("session_shutdown", {}, ctx); // stop the poller interval
    });

    it("REGRESSION: the extension wires the active-run predicate — busy session suppresses, idle arms with the honest cause", async () => {
      process.chdir(tmp);
      const pi = makeFakePi();
      timerMod.default(pi);
      let idle = false; // session busy: a run is in flight
      const ctx = { sessionManager: { getSessionId: () => "grace-e2e" }, isIdle: () => idle };
      pi.emit("session_start", {}, ctx);

      timerMod.scheduleTimer("grace-e2e", 30, "resume the audit", undefined, true);
      await sleep(80);
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 1, "wake fire delivered mid-run");
      assert.equal(wakeRetryQueue.outstandingCount(), 1);

      // The wake's turn runs long; the outcome window elapses mid-run.
      wakeRetryQueue._setClockForTests(() => Date.now() + WAKE_OUTCOME_TIMEOUT_MS + 60_000);
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(
        wakeRetryQueue.pendingRetryCount(),
        0,
        "grace: no retry armed while the run is active",
      );
      assert.equal(pi.sent.length, 1, "no redelivery mid-run");

      // The long run settles successfully.
      pi.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, ctx);
      pi.emit("agent_settled", {}, ctx);
      assert.equal(wakeRetryQueue.outstandingCount(), 0, "settle resolves the wake");

      // Later, an idle session: the timeout must arm (pre-flight-abort recovery).
      wakeRetryQueue._setClockForTests(() => Date.now());
      idle = true;
      timerMod.scheduleTimer("grace-e2e", 30, "resume the audit again", undefined, true);
      await sleep(80);
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 2, "second fire delivered (idle session)");

      wakeRetryQueue._setClockForTests(() => Date.now() + WAKE_OUTCOME_TIMEOUT_MS + 1_000);
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(
        wakeRetryQueue.pendingRetryCount(),
        1,
        "idle session: the timeout still arms",
      );
      wakeRetryQueue._setClockForTests(() => Date.now() + WAKE_OUTCOME_TIMEOUT_MS + 12_000);
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 3, "retry redelivered");
      assert.match(
        pi.sent[2].params.content[0].text,
        /no turn outcome within the window; re-delivered/,
        "the idle-session timeout carries the honest text",
      );
      pi.emit("session_shutdown", {}, ctx); // stop the poller interval
    });

    it("REGRESSION: a wake held while the session is busy past the ladder is delivered late once, with the honest held text", async () => {
      process.chdir(tmp);
      const pi = makeFakePi();
      timerMod.default(pi);
      registerWakeGate(pi); // isAgentBusy() reads the session ctx wake-gate captures
      wakeRetryQueue._setMaxAttemptsForTests(1); // one busy rung, then the ladder is spent

      let idle = false; // busy: a run / pre-flight window holds a raw triggerTurn
      const ctx = {
        sessionManager: { getSessionId: () => "busy-e2e" },
        isIdle: () => idle,
        signal: undefined,
      };
      pi.emit("session_start", {}, ctx);
      clearLogBuffer();

      timerMod.scheduleTimer("busy-e2e", 30, "resume the deploy", undefined, true);
      await sleep(80);

      // The send is held at the busy state check (nothing delivered, nothing
      // failed): the one busy rung is armed.
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 0, "the send is held while the session is busy");
      assert.equal(wakeRetryQueue.pendingRetryCount(), 1, "the busy rung is armed");

      // The rung redelivers into a still-busy session: the ladder is spent and
      // the fire is PARKED, not dropped.
      wakeRetryQueue._setClockForTests(() => Date.now() + WAKE_RETRY_BACKOFF_MS[0]);
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 0, "still held");
      assert.equal(wakeRetryQueue.pendingRetryCount(), 0, "no rung past the bound");
      assert.equal(wakeRetryQueue.takeExhausted().length, 0, "nothing dropped for a busy hold");
      assert.equal(wakeRetryQueue.getStats().exhausted, 0);

      // The session settles (idle): the parked fire gets its one late delivery.
      idle = true;
      pi.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, ctx);
      pi.emit("agent_settled", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 1, "the held fire is delivered late, exactly once");
      assert.equal(pi.sent[0].options.triggerTurn, true, "it is still a wake");
      assert.match(
        pi.sent[0].params.content[0].text,
        /held while the session was busy for \d/,
        "the text states the busy hold and its duration",
      );
      assert.doesNotMatch(pi.sent[0].params.content[0].text, /turn failed/, "no turn ever failed");

      // The log distinguishes "held while busy, delivered late" from "dropped".
      const lines = getLogBuffer()
        .map((e) => e.message)
        .join("\n");
      assert.match(lines, /held while the session was busy for \d/, "the late delivery is logged");
      assert.equal(
        (lines.match(/delivered late/g) ?? []).length,
        1,
        "exactly one late-delivery log line",
      );
      assert.doesNotMatch(
        lines,
        /permanently undelivered/,
        "a busy hold is never logged as a drop",
      );

      // Nothing further fires once the late delivery is tracked.
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 1, "one late delivery, no repeat");
      assert.equal(wakeRetryQueue.takeExhausted().length, 0, "never dropped");
      pi.emit("session_shutdown", {}, ctx); // stop the poller interval
    });

    it("REGRESSION: a late handoff held again logs no delivery - the log agrees with the send", async () => {
      process.chdir(tmp);
      const pi = makeFakePi();
      timerMod.default(pi);
      registerWakeGate(pi); // isAgentBusy() reads the session ctx wake-gate captures
      wakeRetryQueue._setMaxAttemptsForTests(1); // one busy rung, then the ladder is spent

      let idle = false; // busy: a run / pre-flight window holds a raw triggerTurn
      const ctx = {
        sessionManager: { getSessionId: () => "handoff-busy-e2e" },
        isIdle: () => idle,
        signal: undefined,
      };
      pi.emit("session_start", {}, ctx);
      clearLogBuffer();

      // Walk the fire to the parked state: its one busy rung is spent and the
      // session stays busy throughout.
      timerMod.scheduleTimer("handoff-busy-e2e", 30, "resume the migration", undefined, true);
      await sleep(80);
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      wakeRetryQueue._setClockForTests(() => Date.now() + WAKE_RETRY_BACKOFF_MS[0]);
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 0, "pre-condition: the fire is parked, nothing sent");
      assert.equal(wakeRetryQueue.pendingRetryCount(), 0, "pre-condition: the ladder is spent");

      const lateDeliveryLines = () =>
        getLogBuffer()
          .map((e) => e.message)
          .join("\n")
          .match(/delivered late/g) ?? [];
      assert.equal(lateDeliveryLines().length, 0, "pre-condition: nothing delivered yet");

      // The settle drain hands the parked fire off while the session reads idle,
      // then the session goes busy again INSIDE the handoff window: the send is
      // held again, so this handoff delivered nothing and must not be logged as
      // a delivery.
      idle = true;
      pi.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, ctx);
      pi.emit("agent_settled", {}, ctx);
      idle = false;
      await flushDeferred();

      assert.equal(pi.sent.length, 0, "the handoff is held again, not sent");
      assert.equal(
        lateDeliveryLines().length,
        0,
        "no late-delivery line for a handoff the hold withdrew",
      );
      assert.equal(
        wakeRetryQueue.pendingRetryCount(),
        1,
        "the held-again handoff arms one fresh rung",
      );

      // Still busy: the fresh rung is spent and the fire parks again.
      wakeRetryQueue._setClockForTests(() => Date.now() + 2 * WAKE_RETRY_BACKOFF_MS[0]);
      pi.emit("tool_execution_end", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 0, "still held");
      assert.equal(lateDeliveryLines().length, 0, "still nothing delivered, still nothing logged");
      assert.equal(wakeRetryQueue.takeExhausted().length, 0, "nothing dropped for a busy hold");

      // Idle: the parked fire gets its one real late delivery, and exactly one
      // late-delivery line matches it.
      idle = true;
      pi.emit("agent_settled", {}, ctx);
      await flushDeferred();
      assert.equal(pi.sent.length, 1, "the parked fire is delivered late, exactly once");
      assert.match(
        pi.sent[0].params.content[0].text,
        /held while the session was busy for \d/,
        "the text states the busy hold and its duration",
      );
      assert.equal(
        lateDeliveryLines().length,
        1,
        "one late-delivery line for the one delivery that happened",
      );
      assert.equal(wakeRetryQueue.takeExhausted().length, 0, "never dropped");
      pi.emit("session_shutdown", {}, ctx); // stop the poller interval
    });
  });
}
