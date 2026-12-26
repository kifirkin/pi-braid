import test from "node:test";
import assert from "node:assert/strict";

import {
  buildGatewayState,
  buildQuestions,
  createJevController,
} from "../controller.mjs";
import { createControllerLoop } from "../loop.mjs";
import { createExecutor } from "../executor.mjs";
import { createVirtualClock } from "../harness.mjs";
import {
  applyEnvOverrides,
  defaultConfig,
  validateConfig,
} from "../config.mjs";

const GOAL = "Choose one installed game and open it";
const SCREEN_STATE = {
  app: "Finder",
  window_title: "Applications",
  focused: null,
  elements: [{ id: "e1", role: "button", label: "Dustbox" }],
};
const OTHER_STATE = {
  app: "Finder",
  window_title: "Games",
  focused: null,
  elements: [{ id: "e1", role: "button", label: "Dustbox" }],
};

function makeAnswers({
  actionChoice = "click_element",
  actionProb = 0.95,
  targetChoice = "e1",
  goalReached = 0.02,
  safe = 0.96,
  question,
  text,
} = {}) {
  const answers = {
    action: {
      type: "choice",
      choice: actionChoice,
      probabilities: { [actionChoice]: actionProb },
      confidence: actionProb,
    },
    target: {
      type: "choice",
      choice: targetChoice,
      probabilities: { [targetChoice]: 0.95 },
      confidence: 0.95,
    },
    goal_reached: { type: "noul", noul: goalReached },
    next_action_safe: { type: "noul", noul: safe },
  };
  if (question !== undefined) answers.question = question;
  if (text !== undefined) answers.text = text;
  return answers;
}

function resultFor(answers) {
  return { answers, latencyMs: 120, model: "jev-latest" };
}

function scriptedTransport(results) {
  const calls = [];
  const transport = (request) => {
    calls.push(request);
    return results[calls.length - 1];
  };
  transport.calls = calls;
  return transport;
}

function rePerceiveResult() {
  return resultFor(makeAnswers({ actionChoice: "stop", targetChoice: "none" }));
}

function makeLoop(controller, states, { maxSteps = 10 } = {}) {
  let index = 0;
  const perceive = () => {
    const seq = index++;
    return {
      state: states[Math.min(seq, states.length - 1)],
      frame: { seq },
    };
  };
  const decide = ({ goal, state, frame }) =>
    controller({ goal, state, frameSeq: frame.seq });
  const executor = createExecutor({
    sender: (intent) => ({
      ok: true,
      dryRun: true,
      effect: "none",
      intentId: intent.id,
    }),
    clock: createVirtualClock(0),
    goal: GOAL,
  });
  const loop = createControllerLoop({
    goal: GOAL,
    perceive,
    decide,
    executor,
    clock: createVirtualClock(0),
    limits: { maxSteps, maxConsecutiveRefusals: 2 },
  });
  return { loop, executor };
}

test("model-chosen ask escalates with its question and never becomes an act", () => {
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "ask",
        actionProb: 0.95,
        targetChoice: "none",
        question: { type: "text", value: "Which game should I pick?" },
      }),
    ),
    resultFor(
      makeAnswers({
        actionChoice: "ask",
        actionProb: 0.23,
        targetChoice: "none",
        question: "Should I open Dustbox?",
      }),
    ),
    resultFor(
      makeAnswers({
        actionChoice: "ask",
        targetChoice: "none",
        question: "   ",
      }),
    ),
  ]);
  const controller = createJevController({ transport });

  const asked = controller({ goal: GOAL, state: SCREEN_STATE, frameSeq: 0 });
  assert.equal(asked.outcome, "escalate");
  assert.equal(asked.action, "ask");
  assert.equal(asked.reason, "model_ask");
  assert.equal(asked.question, "Which game should I pick?");
  assert.equal("proposed" in asked, false);

  const lowConfidence = controller({
    goal: GOAL,
    state: SCREEN_STATE,
    frameSeq: 1,
  });
  assert.equal(lowConfidence.outcome, "escalate");
  assert.equal(lowConfidence.action, "ask");
  assert.equal(lowConfidence.reason, "model_ask");
  assert.equal(lowConfidence.question, "Should I open Dustbox?");

  const fallback = controller({ goal: GOAL, state: SCREEN_STATE, frameSeq: 2 });
  assert.equal(fallback.outcome, "escalate");
  assert.equal(fallback.action, "ask");
  assert.equal(fallback.reason, "model_ask");
  assert.match(fallback.question, /What should I do/i);
});

test("the opt-in free-text flag adds the question question and ask carries its answer", () => {
  const gateway = buildGatewayState(GOAL, SCREEN_STATE);
  const defaults = buildQuestions(gateway);
  assert.equal("question" in defaults, false);
  const optional = buildQuestions(gateway, { textQuestion: true });
  assert.equal(optional.question.type, "text");
  assert.match(optional.question.instructions, /ask/i);

  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "ask",
        targetChoice: "none",
        question: { type: "text", value: "Which folder first?" },
      }),
    ),
  ]);
  const controller = createJevController({ transport, textQuestion: true });
  const decision = controller({ goal: GOAL, state: SCREEN_STATE, frameSeq: 0 });
  assert.equal(transport.calls[0].body.questions.question.type, "text");
  assert.equal(decision.outcome, "escalate");
  assert.equal(decision.reason, "model_ask");
  assert.equal(decision.question, "Which folder first?");
});

test("a model ask ends the loop as escalated without an ask_not_executable refusal", async () => {
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "ask",
        targetChoice: "none",
        question: "Which game should I pick?",
      }),
    ),
  ]);
  const controller = createJevController({ transport });
  const { loop, executor } = makeLoop(controller, [SCREEN_STATE]);
  const result = await loop.run();
  assert.equal(result.status, "escalated");
  assert.equal(result.reason, "model_ask");
  assert.equal(result.question, "Which game should I pick?");
  assert.equal(result.steps.length, 1);
  assert.equal(result.steps[0].outcome, "escalate");
  assert.equal(result.steps[0].action, "ask");
  assert.equal(result.summary.refused, 0);
  assert.equal(executor.ledgerEntries().length, 0);
});

test("three identical-state re-perceive outcomes escalate as no_progress", () => {
  const same = SCREEN_STATE;
  const transport = scriptedTransport([
    rePerceiveResult(),
    rePerceiveResult(),
    rePerceiveResult(),
  ]);
  const controller = createJevController({ transport });
  const first = controller({ goal: GOAL, state: same, frameSeq: 0 });
  const second = controller({ goal: GOAL, state: same, frameSeq: 1 });
  const third = controller({ goal: GOAL, state: same, frameSeq: 2 });
  assert.equal(first.outcome, "re-perceive");
  assert.equal(first.reason, "stop_without_goal_evidence");
  assert.equal(second.outcome, "re-perceive");
  assert.equal(third.outcome, "escalate");
  assert.equal(third.action, "ask");
  assert.equal(third.reason, "no_progress");
  assert.equal(
    third.question,
    "The screen did not change after 3 checks. What should I do?",
  );
});

test("an unchanged screen ends the loop as escalated no_progress before maxSteps", async () => {
  const transport = scriptedTransport([
    rePerceiveResult(),
    rePerceiveResult(),
    rePerceiveResult(),
    rePerceiveResult(),
  ]);
  const controller = createJevController({ transport });
  const { loop } = makeLoop(controller, [SCREEN_STATE], { maxSteps: 10 });
  const result = await loop.run();
  assert.equal(result.status, "escalated");
  assert.equal(result.reason, "no_progress");
  assert.equal(
    result.question,
    "The screen did not change after 3 checks. What should I do?",
  );
  assert.equal(result.steps.length, 3);
  assert.deepEqual(
    result.steps.map((step) => step.outcome),
    ["re-perceive", "re-perceive", "escalate"],
  );
  assert.equal(result.steps[2].action, "ask");
  assert.equal(result.summary.refused, 2);
  assert.equal(result.status === "max_steps", false);
});

test("a changed state resets the re-perceive counter", () => {
  const transport = scriptedTransport([
    rePerceiveResult(),
    rePerceiveResult(),
    rePerceiveResult(),
    rePerceiveResult(),
    rePerceiveResult(),
  ]);
  const controller = createJevController({ transport });
  const states = [
    SCREEN_STATE,
    SCREEN_STATE,
    OTHER_STATE,
    OTHER_STATE,
    OTHER_STATE,
  ];
  const outcomes = states.map(
    (state, frameSeq) => controller({ goal: GOAL, state, frameSeq }).outcome,
  );
  assert.deepEqual(outcomes, [
    "re-perceive",
    "re-perceive",
    "re-perceive",
    "re-perceive",
    "escalate",
  ]);
});

test("an executed action resets the re-perceive counter", () => {
  const transport = scriptedTransport([
    rePerceiveResult(),
    rePerceiveResult(),
    resultFor(makeAnswers()),
    rePerceiveResult(),
    rePerceiveResult(),
    rePerceiveResult(),
  ]);
  const controller = createJevController({ transport });
  const decisions = [0, 1, 2, 3, 4, 5].map((frameSeq) =>
    controller({ goal: GOAL, state: SCREEN_STATE, frameSeq }),
  );
  assert.deepEqual(
    decisions.map((decision) => decision.outcome),
    [
      "re-perceive",
      "re-perceive",
      "act",
      "re-perceive",
      "re-perceive",
      "escalate",
    ],
  );
  assert.equal(decisions[5].reason, "no_progress");
});

test("a confirmation resets the re-perceive counter", () => {
  const transport = scriptedTransport([
    rePerceiveResult(),
    rePerceiveResult(),
    resultFor(
      makeAnswers({
        actionChoice: "click_element",
        targetChoice: "e1",
        safe: 0.2,
      }),
    ),
    rePerceiveResult(),
    rePerceiveResult(),
    rePerceiveResult(),
  ]);
  const controller = createJevController({ transport });
  const decisions = [0, 1, 2, 3, 4, 5].map((frameSeq) =>
    controller({ goal: GOAL, state: SCREEN_STATE, frameSeq }),
  );
  assert.deepEqual(
    decisions.map((decision) => decision.outcome),
    [
      "re-perceive",
      "re-perceive",
      "confirm",
      "re-perceive",
      "re-perceive",
      "escalate",
    ],
  );
  assert.equal(decisions[5].reason, "no_progress");
});

test("rePerceiveLimit defaults, validates, overrides from env and drives the guard", () => {
  const defaults = defaultConfig();
  assert.equal(defaults.thresholds.rePerceiveLimit, 3);
  const validated = validateConfig({ thresholds: { rePerceiveLimit: 5 } });
  assert.equal(validated.config.thresholds.rePerceiveLimit, 5);
  assert.throws(
    () => validateConfig({ thresholds: { rePerceiveLimit: 0 } }),
    /thresholds\.rePerceiveLimit/,
  );
  assert.throws(
    () => validateConfig({ thresholds: { rePerceiveLimit: 1.5 } }),
    /thresholds\.rePerceiveLimit/,
  );
  assert.throws(
    () => validateConfig({ thresholds: { rePerceiveLimit: "3" } }),
    /thresholds\.rePerceiveLimit/,
  );

  const overridden = applyEnvOverrides(defaults, {
    env: { JEV_CONTROLLER_REPERCEIVE_LIMIT: "7" },
  });
  assert.equal(overridden.thresholds.rePerceiveLimit, 7);
  assert.equal(defaults.thresholds.rePerceiveLimit, 3);
  assert.throws(
    () =>
      applyEnvOverrides(defaults, {
        env: { JEV_CONTROLLER_REPERCEIVE_LIMIT: "0" },
      }),
    /JEV_CONTROLLER_REPERCEIVE_LIMIT/,
  );
  assert.throws(
    () =>
      applyEnvOverrides(defaults, {
        env: { JEV_CONTROLLER_REPERCEIVE_LIMIT: "many" },
      }),
    /JEV_CONTROLLER_REPERCEIVE_LIMIT/,
  );

  const transport = scriptedTransport([rePerceiveResult(), rePerceiveResult()]);
  const controller = createJevController({
    transport,
    thresholds: { rePerceiveLimit: 2 },
  });
  assert.equal(controller.thresholds.rePerceiveLimit, 2);
  const first = controller({ goal: GOAL, state: SCREEN_STATE, frameSeq: 0 });
  const second = controller({ goal: GOAL, state: SCREEN_STATE, frameSeq: 1 });
  assert.equal(first.outcome, "re-perceive");
  assert.equal(second.outcome, "escalate");
  assert.equal(second.reason, "no_progress");
  assert.match(second.question, /after 2 checks/);
});
