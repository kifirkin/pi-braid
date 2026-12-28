import test from "node:test";
import assert from "node:assert/strict";
import { runSequence } from "../sequence-runner.mjs";

test("runs key and type_text sub-steps in order via executeSubStep and handles wait internally", async () => {
  const calls = [];
  const sleeps = [];
  let waited = 0;
  const steps = [
    { kind: "type_text", text: "cd DUNE2", afterKey: "enter" },
    { kind: "key", key: "enter", holdMs: 30 },
    { kind: "wait", ms: 120 },
  ];
  const res = await runSequence(steps, {
    executeSubStep: async (s, i) => {
      calls.push([s.kind, i, s.text ?? s.key]);
      return { ok: true };
    },
    shouldAbort: () => false,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
      waited += ms;
    },
  });
  assert.equal(res.failed, false);
  assert.equal(res.aborted, false);
  assert.equal(res.completed, 3);
  assert.deepEqual(calls, [
    ["type_text", 0, "cd DUNE2"],
    ["key", 1, "enter"],
  ]);
  assert.equal(waited, 120);
  assert.ok(sleeps.every((ms) => ms <= 50));
});

test("aborts before sub-step 2 with partial progress and never calls executeSubStep for skipped steps", async () => {
  const executed = [];
  let flag = false;
  const res = await runSequence(
    {
      steps: [
        { kind: "key", key: "right", holdMs: 100 },
        { kind: "key", key: "right", holdMs: 100 },
        { kind: "key", key: "up", holdMs: 50 },
      ],
    },
    {
      executeSubStep: async (s) => {
        executed.push(s.key);
        if (executed.length === 1) flag = true;
        return { ok: true };
      },
      shouldAbort: () => (flag ? { abort: true, reason: "esc_stop" } : false),
    },
  );
  assert.equal(res.aborted, true);
  assert.equal(res.reason, "esc_stop");
  assert.equal(res.completed, 1);
  assert.deepEqual(executed, ["right"]);
});

test("abort during wait interrupts within <=50ms simulated slice rather than after full wait", async () => {
  let fakeNow = 0;
  let abortFlag = false;
  let abortAtMs = 130;
  const res = await runSequence(
    [
      { kind: "wait", ms: 600 },
      { kind: "key", key: "enter" },
    ],
    {
      executeSubStep: async () => {
        throw new Error("key step must never run after aborted wait");
      },
      shouldAbort: () => abortFlag,
      sleepImpl: async (ms) => {
        fakeNow += ms;
        if (fakeNow >= abortAtMs) abortFlag = true;
      },
    },
  );
  assert.equal(res.aborted, true);
  assert.equal(res.completed, 0);
  assert.equal(res.partialSubStepMs, 150);
  assert.ok(
    fakeNow <= 150,
    `aborted at ${fakeNow}ms (only one <=50ms slice past threshold)`,
  );
});

test("stops on sub-step failure by default and reports partial progress", async () => {
  const executed = [];
  const res = await runSequence(
    [
      { kind: "key", key: "a" },
      { kind: "key", key: "b" },
      { kind: "key", key: "c" },
    ],
    {
      executeSubStep: async (s) => {
        executed.push(s.key);
        return s.key === "b"
          ? { ok: false, reason: "input_refused" }
          : { ok: true };
      },
    },
  );
  assert.equal(res.failed, true);
  assert.equal(res.aborted, false);
  assert.equal(res.completed, 1);
  assert.equal(res.reason, "input_refused");
  assert.deepEqual(executed, ["a", "b"]);
});

test("exception from executeSubStep is caught and stops sequence cleanly", async () => {
  const res = await runSequence([{ kind: "key", key: "a" }], {
    executeSubStep: async () => {
      throw new Error("pipe broke");
    },
  });
  assert.equal(res.failed, true);
  assert.equal(res.completed, 0);
  assert.match(res.reason, /^sub_step_exception:/);
});

test("empty sequence returns failed without executing anything", async () => {
  const res = await runSequence([], {
    executeSubStep: async () => ({ ok: true }),
  });
  assert.equal(res.failed, true);
  assert.equal(res.reason, "empty_sequence");
});
