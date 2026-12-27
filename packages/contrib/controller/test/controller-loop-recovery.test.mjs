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

const GOAL = "Choose one installed app and open it";
const SCREEN_STATE = {
  app: "Finder",
  window_title: "Applications",
  focused: null,
  elements: [{ id: "e1", role: "button", label: "Calculator" }],
};
const OTHER_STATE = {
  app: "Finder",
  window_title: "Recent",
  focused: null,
  elements: [{ id: "e1", role: "button", label: "Calculator" }],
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
        question: { type: "text", value: "Which app should I pick?" },
      }),
    ),
    resultFor(
      makeAnswers({
        actionChoice: "ask",
        actionProb: 0.23,
        targetChoice: "none",
        question: "Should I open Calculator?",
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
  assert.equal(asked.question, "Which app should I pick?");
  assert.equal("proposed" in asked, false);

  const lowConfidence = controller({
    goal: GOAL,
    state: SCREEN_STATE,
    frameSeq: 1,
  });
  assert.equal(lowConfidence.outcome, "escalate");
  assert.equal(lowConfidence.action, "ask");
  assert.equal(lowConfidence.reason, "model_ask");
  assert.equal(lowConfidence.question, "Should I open Calculator?");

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

test("a model ask ends the loop as needs_owner without an ask_not_executable refusal", async () => {
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "ask",
        targetChoice: "none",
        question: "Which app should I pick?",
      }),
    ),
  ]);
  const controller = createJevController({ transport });
  const { loop, executor } = makeLoop(controller, [SCREEN_STATE]);
  const result = await loop.run();
  assert.equal(result.status, "needs_owner");
  assert.equal(result.reason, "model_ask");
  assert.equal(result.question, "Which app should I pick?");
  assert.equal(result.steps.length, 1);
  assert.equal(result.steps[0].outcome, "escalate");
  assert.equal(result.steps[0].action, "ask");
  assert.equal(result.summary.refused, 0);
  assert.equal(executor.ledgerEntries().length, 0);
  const after = await loop.step();
  assert.equal(after.status, "needs_owner");
  assert.equal(after.reason, "model_ask");
  assert.equal(after.question, "Which app should I pick?");
  assert.equal(after.steps.length, 1);
});

test("five identical-state re-perceive outcomes escalate as re_perceive_limit", () => {
  const same = SCREEN_STATE;
  const transport = scriptedTransport([
    rePerceiveResult(),
    rePerceiveResult(),
    rePerceiveResult(),
    rePerceiveResult(),
    rePerceiveResult(),
  ]);
  const controller = createJevController({ transport });
  const decisions = [0, 1, 2, 3, 4].map((frameSeq) =>
    controller({ goal: GOAL, state: same, frameSeq }),
  );
  for (const decision of decisions.slice(0, 4)) {
    assert.equal(decision.outcome, "re-perceive");
    assert.equal(decision.reason, "stop_without_goal_evidence");
  }
  const fifth = decisions[4];
  assert.equal(fifth.outcome, "escalate");
  assert.equal(fifth.action, "ask");
  assert.equal(fifth.reason, "re_perceive_limit");
  assert.equal(
    fifth.question,
    "The screen did not change after 5 checks. What should I do?",
  );
});

test("an unchanged screen ends the loop as needs_owner re_perceive_limit before maxSteps", async () => {
  const transport = scriptedTransport([
    rePerceiveResult(),
    rePerceiveResult(),
    rePerceiveResult(),
    rePerceiveResult(),
    rePerceiveResult(),
  ]);
  const controller = createJevController({ transport });
  const { loop } = makeLoop(controller, [SCREEN_STATE], { maxSteps: 10 });
  const result = await loop.run();
  assert.equal(result.status, "needs_owner");
  assert.equal(result.reason, "re_perceive_limit");
  assert.equal(
    result.question,
    "The screen did not change after 5 checks. What should I do?",
  );
  assert.equal(result.steps.length, 5);
  assert.deepEqual(
    result.steps.map((step) => step.outcome),
    ["re-perceive", "re-perceive", "re-perceive", "re-perceive", "escalate"],
  );
  assert.equal(result.steps[4].action, "ask");
  assert.equal(result.summary.refused, 4);
  assert.equal(result.status === "max_steps", false);
});

test("a changed state resets the re-perceive counter", () => {
  const transport = scriptedTransport([
    rePerceiveResult(),
    rePerceiveResult(),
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
    rePerceiveResult(),
    rePerceiveResult(),
  ]);
  const controller = createJevController({ transport });
  const decisions = [0, 1, 2, 3, 4, 5, 6, 7].map((frameSeq) =>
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
      "re-perceive",
      "re-perceive",
      "confirm",
    ],
  );
  assert.equal(decisions[7].reason, "re_perceive_limit_confirm");
  assert.deepEqual(decisions[7].proposed, {
    action: "click_element",
    target: "e1",
  });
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
    rePerceiveResult(),
    rePerceiveResult(),
  ]);
  const controller = createJevController({ transport });
  const decisions = [0, 1, 2, 3, 4, 5, 6, 7].map((frameSeq) =>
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
      "re-perceive",
      "re-perceive",
      "confirm",
    ],
  );
  assert.equal(decisions[7].reason, "re_perceive_limit_confirm");
  assert.deepEqual(decisions[7].proposed, {
    action: "click_element",
    target: "e1",
  });
});

test("rePerceiveLimit validates, overrides from env and drives the guard", () => {
  const defaults = defaultConfig();
  assert.equal(Number.isInteger(defaults.thresholds.rePerceiveLimit), true);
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
  assert.equal(second.reason, "re_perceive_limit");
  assert.match(second.question, /after 2 checks/);
});
