import test from "node:test";
import assert from "node:assert/strict";

import { createControllerLoop } from "../loop.mjs";
import { computeFailureStreakFromRecentActions } from "../planner-router.mjs";
import { createLivePlannerDecide } from "../live-planner.mjs";
import { extractTypedText } from "../controller.mjs";
import { createExecutor } from "../executor.mjs";
import { compileSafety, defaultConfig } from "../config.mjs";
import { createVirtualClock } from "../harness.mjs";

function calculatorState() {
  return {
    app: "Calculator",
    window_title: "Calculator",
    focused: null,
    elements: [
      { id: "e1", role: "AXButton", label: "1" },
      { id: "e2", role: "AXButton", label: "2" },
      { id: "e3", role: "AXButton", label: "+" },
      { id: "e4", role: "AXButton", label: "=" },
      { id: "e5", role: "AXButton", label: "Clear" },
    ],
  };
}

function driveLoop({ verifyResult = null, frames = 4 } = {}) {
  const safety = compileSafety(defaultConfig().safety);
  let tick = 0;
  const perceive = () => {
    tick += 1;
    return { state: calculatorState(), frame: { seq: tick } };
  };
  const jevCalls = [];
  const jevDecide = async ({ frame }) => {
    jevCalls.push(frame.seq);
    return {
      outcome: "act",
      action: "type_text",
      target: "e1",
      text: "1.15",
      reason: "model_choice",
      frameSeq: frame.seq,
    };
  };
  let vlmCalls = 0;
  const transport = {
    async complete() {
      vlmCalls += 1;
      return {
        ok: true,
        model: "fake-vl",
        text: '{"action":"key","key":"escape"}',
        parsed: { action: "key", key: "escape" },
      };
    },
  };
  const decideInputs = [];
  const innerDecide = createLivePlannerDecide({
    jevDecide,
    config: { planner: { mode: "adaptive", maxFailuresBeforeAssist: 2 } },
    transport,
    imageReader: () => "data:image/png;base64,AAAA",
    safety,
  });
  const decide = async (input) => {
    decideInputs.push(input);
    return innerDecide(input);
  };
  const baseExecutor = createExecutor({
    sender: (intent) => ({ ok: true, intentId: intent.id }),
    safety,
    clock: createVirtualClock(0),
    goal: "compute 1.15 in Calculator",
  });
  const executor =
    verifyResult == null
      ? baseExecutor
      : {
          ...baseExecutor,
          verifyEffect: async () => verifyResult,
        };
  const loop = createControllerLoop({
    goal: "compute 1.15 in Calculator",
    perceive,
    decide,
    executor,
    clock: createVirtualClock(0),
    limits: { maxSteps: frames, maxConsecutiveRefusals: 2 },
  });
  return {
    loop,
    decideInputs,
    jevCalls,
    vlmCalls: () => vlmCalls,
    getPlannerState: () => innerDecide.getPlannerState(),
  };
}

test("adaptive VLM assist fires after maxFailuresBeforeAssist type_text verification failures", async () => {
  const { loop, decideInputs, jevCalls, vlmCalls, getPlannerState } =
    driveLoop();

  await loop.step(); // frame 1: JEV type_text, pending verification
  await loop.step(); // frame 2: first text_missing failure, JEV again
  const third = await loop.step(); // frame 3: second failure, assist takes over

  assert.equal(third.steps.at(-1).action, "key");
  assert.equal(vlmCalls(), 1, "VLM assist ran exactly once");
  assert.equal(jevCalls.length, 3, "JEV still decides every frame");
  assert.equal(
    getPlannerState().executionFailureStreak,
    0,
    "assist streak came from recentActions, not from repeated noteExecution",
  );

  const beforeAssist = decideInputs.at(-1).state.recentActions;
  assert.equal(beforeAssist.length, 2);
  for (const item of beforeAssist) {
    assert.equal(item.verified, false);
    assert.equal(item.status, "failed");
    assert.equal(item.reason, "text_missing");
  }
  assert.equal(computeFailureStreakFromRecentActions(beforeAssist), 2);
});

test("OCR-inconclusive verified null never counts as a failure", async () => {
  const { loop, decideInputs, vlmCalls } = driveLoop({
    verifyResult: { verified: null, reason: "ocr_inconclusive" },
    frames: 2,
  });

  await loop.step();
  await loop.step();

  assert.equal(
    vlmCalls(),
    0,
    "inconclusive verification must not wake the VLM",
  );
  const recent = decideInputs.at(-1).state.recentActions;
  assert.equal(recent.length, 1);
  assert.equal(recent[0].status, "executed");
  assert.equal("verified" in recent[0], false);
  assert.equal(computeFailureStreakFromRecentActions(recent), 0);
});

test("repeated decide calls on the same failure history are idempotent", async () => {
  let vlmCalls = 0;
  const transport = {
    async complete() {
      vlmCalls += 1;
      return {
        ok: true,
        model: "fake-vl",
        parsed: { action: "key", key: "escape" },
      };
    },
  };
  let jevCalls = 0;
  const jevDecide = async () => {
    jevCalls += 1;
    return {
      outcome: "act",
      action: "type_text",
      target: "e1",
      text: "1.15",
      reason: "model_choice",
    };
  };
  const decide = createLivePlannerDecide({
    jevDecide,
    config: { planner: { mode: "adaptive", maxFailuresBeforeAssist: 2 } },
    transport,
    imageReader: () => "data:image/png;base64,AAAA",
  });
  const failedState = {
    ...calculatorState(),
    recentActions: [
      {
        status: "executed",
        verified: false,
        reason: "text_missing",
      },
      {
        status: "executed",
        verified: false,
        reason: "text_missing",
      },
    ],
  };
  for (let i = 0; i < 3; i += 1) {
    const out = await decide({
      goal: "compute 1.15 in Calculator",
      state: failedState,
      frame: { seq: i + 1 },
    });
    assert.equal(out.action, "key");
  }
  assert.equal(vlmCalls, 3, "assist fires on every frame while failures trail");
  assert.equal(jevCalls, 3);
  assert.equal(
    decide.getPlannerState().executionFailureStreak,
    0,
    "decide never calls noteExecution, so no failure is double-counted",
  );
});

test("computeFailureStreakFromRecentActions counts trailing verified false and stops at success", () => {
  const failed = {
    status: "executed",
    verified: false,
    reason: "text_missing",
  };

  assert.equal(computeFailureStreakFromRecentActions([]), 0);
  assert.equal(computeFailureStreakFromRecentActions([failed, failed]), 2);

  // A verified success breaks the trailing failure run.
  assert.equal(
    computeFailureStreakFromRecentActions([
      failed,
      failed,
      { status: "executed", verified: true },
    ]),
    0,
  );

  // Inconclusive OCR (verified null) is neutral for a trailing item: it is not
  // a failure, so the streak stops there.
  assert.equal(
    computeFailureStreakFromRecentActions([
      failed,
      { status: "executed", verified: null, reason: "ocr_inconclusive" },
    ]),
    0,
  );

  // A done item alone is never a failure.
  assert.equal(computeFailureStreakFromRecentActions([{ status: "done" }]), 0);
});

test("extractTypedText strips a trailing explanatory parenthetical and comma", () => {
  assert.equal(
    extractTypedText(
      "then type 1.15 (digits 1, decimal point, 1, 5), then press Equals",
    ),
    "1.15",
  );
  assert.equal(
    extractTypedText('type "Привет, мир!" in the field'),
    "Привет, мир!",
  );
  assert.equal(extractTypedText("type hello world"), "hello world");
  assert.equal(extractTypedText("type hello, world"), "hello, world");
});
