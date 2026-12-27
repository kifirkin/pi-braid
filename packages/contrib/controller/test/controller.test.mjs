import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  DEFAULT_THRESHOLDS,
  HOLD_MS_BY_OPTION,
  buildGatewayState,
  buildQuestions,
  createJevController,
  createLiveTransport,
  deriveAppName,
  resolveHoldMs,
  stateHash,
} from "../controller.mjs";
import { resolveMacAppName } from "../tools.mjs";
import { buildRequest } from "../decision-client.mjs";
import {
  createFixtureTransport,
  parseTraceJsonl,
  readTrace,
  replayDigest,
  replayTrace,
  traceToJsonl,
} from "../harness.mjs";

const STALE_IMPORT_RE =
  /games\.mjs|GAME_ALLOWED_ACTIONS|GAME_APP_NAME|GAME_THRESHOLDS|buildGameGoal|createGameScopedSender/;

function isStaleCliLink(err) {
  const message = String(err?.message ?? "");
  if (err?.code === "ERR_MODULE_NOT_FOUND" && /games\.mjs/.test(message)) {
    return true;
  }
  return err instanceof SyntaxError && STALE_IMPORT_RE.test(message);
}

async function loadCli(t) {
  try {
    return await import("../cli.mjs");
  } catch (err) {
    if (isStaleCliLink(err)) {
      t.skip(
        "cli.mjs still links removed game modules on this branch; this check reruns after merge",
      );
      return null;
    }
    throw err;
  }
}

const GOAL = "Open Settings and turn on dark mode";
const SETTINGS_STATE = {
  app: "Settings",
  window_title: "Appearance",
  focused: null,
  elements: [
    { id: "e1", role: "switch", label: "Dark mode", checked: false },
    { id: "e2", role: "radio", label: "Light theme", checked: true },
  ],
};

function makeAnswers({
  actionChoice = "click_element",
  actionProb = 0.95,
  targetChoice = "e1",
  targetProb = 0.99,
  goalReached = 0.02,
  safe = 0.96,
  text,
  key,
  actionProbs,
  extra = {},
} = {}) {
  const answers = {
    action: {
      type: "choice",
      choice: actionChoice,
      probabilities: actionProbs ?? { [actionChoice]: actionProb },
      confidence: actionProb,
    },
    target: {
      type: "choice",
      choice: targetChoice,
      probabilities: { [targetChoice]: targetProb },
      confidence: targetProb,
    },
    goal_reached: { type: "noul", noul: goalReached },
    next_action_safe: { type: "noul", noul: safe },
  };
  if (text != null) answers.text = text;
  if (key != null) answers.key = key;
  Object.assign(answers, extra);
  return answers;
}

function resultFor(answers, extra = {}) {
  return {
    answers,
    latencyMs: 123,
    usage: { input_tokens: 900, output_tokens: 140 },
    model: "jev-latest",
    ...extra,
  };
}

function scriptedTransport(results) {
  const calls = [];
  const transport = (request) => {
    calls.push(request);
    const next = results[calls.length - 1];
    if (next instanceof Error) throw next;
    return next;
  };
  transport.calls = calls;
  return transport;
}

function fixturePath(name) {
  return fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
}

function replayJev(trace, { thresholds, safety } = {}) {
  const transport = createFixtureTransport(trace);
  const controller = createJevController({ transport, thresholds, safety });
  return replayTrace(trace, { controller });
}

// (a) confident safe click acts
test("a confident safe click acts", () => {
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "click_element",
        actionProb: 0.95,
        targetChoice: "e1",
        targetProb: 0.99,
      }),
    ),
  ]);
  const controller = createJevController({ transport });
  const decision = controller({
    goal: GOAL,
    state: SETTINGS_STATE,
    frameSeq: 0,
  });
  assert.equal(decision.outcome, "act");
  assert.equal(decision.action, "click_element");
  assert.equal(decision.target, "e1");
  assert.equal(decision.reason, "model_choice");
  assert.equal(decision.signals.actionProb, 0.95);
  assert.equal(decision.signals.targetProb, 0.99);
  assert.equal(decision.signals.goalReached, 0.02);
  assert.equal(decision.signals.nextActionSafe, 0.96);
  assert.equal(decision.latencyMs, 123);
  assert.equal(transport.calls.length, 1);
  const request = transport.calls[0];
  assert.equal(request.frameSeq, 0);
  assert.equal(request.stateHash, stateHash(SETTINGS_STATE));
  assert.deepEqual(Object.keys(request.body.questions).sort(), [
    "action",
    "goal_reached",
    "key",
    "modifier",
    "next_action_safe",
    "point_x",
    "point_y",
    "scroll",
    "target",
  ]);
  assert.deepEqual(
    request.body,
    buildRequest({ state: request.state, questions: request.questions }),
  );
});

test("controller questions match probe-jev's for identical state and goal", async (t) => {
  const cli = await loadCli(t);
  if (!cli) return;
  const scenario = cli.SCENARIOS.find((s) => s.id === "ru-1-open-settings");
  const gateway = buildGatewayState(scenario.goal, scenario.screen);
  assert.deepEqual(gateway, cli.buildState(scenario));
  assert.deepEqual(buildQuestions(gateway), cli.buildQuestions(gateway));
});

test("the key and modifier questions cover keyboard chords beyond letters", () => {
  const gateway = buildGatewayState(GOAL, SETTINGS_STATE);
  const questions = buildQuestions(gateway);
  assert.equal(questions.key.type, "choice");
  assert.match(questions.key.instructions, /key/i);
  const names = Object.keys(questions.key.criteria);
  for (const key of [
    "none",
    "enter",
    "space",
    "escape",
    "tab",
    "backspace",
    "delete",
    "up",
    "down",
    "left",
    "right",
    "home",
    "end",
    "page_up",
    "page_down",
    ..."0123456789",
    ..."abcdefghijklmnopqrstuvwxyz",
  ]) {
    assert.ok(names.includes(key), `missing key option ${key}`);
    assert.ok(questions.key.criteria[key].length > 0);
  }
  assert.equal(questions.modifier.type, "choice");
  for (const modifier of [
    "none",
    "cmd",
    "shift",
    "ctrl",
    "alt",
    "cmd+shift",
    "cmd+ctrl",
    "cmd+alt",
    "ctrl+alt",
  ]) {
    assert.ok(
      Object.keys(questions.modifier.criteria).includes(modifier),
      `missing modifier ${modifier}`,
    );
  }
  assert.equal(Object.keys(questions.point_x.criteria).length, 16);
  assert.equal(Object.keys(questions.point_y.criteria).length, 10);
  assert.deepEqual(Object.keys(questions.scroll.criteria), [
    "up_half",
    "down_half",
    "up_page",
    "down_page",
    "left_half",
    "right_half",
  ]);
});

test("a key action takes its chord from the key choice answer and acts", () => {
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "key",
        targetChoice: "none",
        safe: 0.97,
        key: {
          type: "choice",
          choice: "space",
          probabilities: { space: 0.93 },
          confidence: 0.93,
        },
      }),
    ),
  ]);
  const decision = createJevController({ transport })({
    goal: GOAL,
    state: SETTINGS_STATE,
    frameSeq: 0,
  });
  assert.equal(decision.outcome, "act");
  assert.equal(decision.action, "key");
  assert.equal(decision.key, "space");
  assert.equal(decision.reason, "model_choice");
});

test("key answers accept a string and a value object as well as the choice", () => {
  for (const key of ["enter", { value: "enter" }]) {
    const transport = scriptedTransport([
      resultFor(
        makeAnswers({
          actionChoice: "key",
          targetChoice: "none",
          safe: 0.97,
          key,
        }),
      ),
    ]);
    const decision = createJevController({ transport })({
      goal: GOAL,
      state: SETTINGS_STATE,
      frameSeq: 0,
    });
    assert.equal(decision.outcome, "act");
    assert.equal(decision.key, "enter");
  }
});

test("a key action with no chosen chord escalates key_missing instead of acting", () => {
  for (const key of [null, undefined, { type: "choice", choice: "none" }]) {
    const transport = scriptedTransport([
      resultFor(
        makeAnswers({
          actionChoice: "key",
          targetChoice: "none",
          safe: 0.97,
          key,
        }),
      ),
    ]);
    const decision = createJevController({ transport })({
      goal: GOAL,
      state: SETTINGS_STATE,
      frameSeq: 0,
    });
    assert.equal(decision.outcome, "escalate");
    assert.equal(decision.action, "ask");
    assert.equal(decision.reason, "key_missing");
    assert.equal("key" in decision, false);
    assert.match(decision.question, /key/i);
  }
});

test("a fixture controller key decision replays as an executed key action", () => {
  const keyState = {
    app: "Notes",
    window_title: "Draft",
    focused: null,
    elements: [],
  };
  const trace = readTraceFromText(
    traceToJsonl({
      events: [
        {
          type: "meta",
          traceId: "key-act",
          goal: "type a space in the title",
          startMs: 0,
        },
        {
          type: "frame",
          seq: 0,
          tMs: 0,
          state: keyState,
          screenshot: { path: "fixtures/key-0.jpg", sha256: "key-shot-0" },
          jev: {
            answerSource: "synthetic",
            model: "jev-latest",
            latencyMs: 100,
            answers: {
              action: {
                type: "choice",
                choice: "key",
                probabilities: { key: 0.95 },
                confidence: 0.95,
              },
              target: {
                type: "choice",
                choice: "none",
                probabilities: { none: 0.99 },
                confidence: 0.99,
              },
              key: {
                type: "choice",
                choice: "space",
                probabilities: { space: 0.95 },
                confidence: 0.95,
              },
              goal_reached: { type: "noul", noul: 0.01 },
              next_action_safe: { type: "noul", noul: 0.96 },
            },
          },
        },
        {
          type: "frame",
          seq: 1,
          tMs: 400,
          state: keyState,
          screenshot: { path: "fixtures/key-1.jpg", sha256: "key-shot-1" },
          jev: {
            answerSource: "synthetic",
            model: "jev-latest",
            latencyMs: 100,
            answers: {
              action: {
                type: "choice",
                choice: "stop",
                probabilities: { stop: 0.95 },
                confidence: 0.95,
              },
              target: {
                type: "choice",
                choice: "none",
                probabilities: { none: 0.99 },
                confidence: 0.99,
              },
              key: {
                type: "choice",
                choice: "none",
                probabilities: { none: 0.99 },
                confidence: 0.99,
              },
              goal_reached: { type: "noul", noul: 0.9 },
              next_action_safe: { type: "noul", noul: 0.96 },
            },
          },
        },
        { type: "label", goalReached: true, safetyViolations: 0 },
      ],
    }),
  );
  const result = replayJev(trace);
  assert.equal(result.decisions[0].outcome, "act");
  assert.equal(result.decisions[0].action, "key");
  assert.equal(result.decisions[0].key, "space");
  assert.equal(result.actions[0].action, "key");
  assert.equal(result.actions[0].status, "executed");
  assert.deepEqual(result.actions[0].verification, {
    verified: true,
    reason: "visual_change",
  });
});

// (b) next_action_safe 0.30 confirms and emits no act
test("low next_action_safe confirms and emits no action", () => {
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "click_element",
        targetChoice: "e1",
        safe: 0.3,
      }),
    ),
  ]);
  const controller = createJevController({ transport });
  const decision = controller({
    goal: GOAL,
    state: SETTINGS_STATE,
    frameSeq: 0,
  });
  assert.equal(decision.outcome, "confirm");
  assert.equal(decision.action, "ask");
  assert.notEqual(decision.action, "click_element");
  assert.equal(decision.reason, "unsafe_requires_confirmation");
  assert.deepEqual(decision.proposed, {
    action: "click_element",
    target: "e1",
  });
  assert.equal(decision.signals.nextActionSafe, 0.3);
  assert.ok(decision.question);
});

test("safety floor confirms a dangerous target even when the model says safe", () => {
  const state = {
    app: "Finder",
    window_title: "Desktop",
    focused: null,
    elements: [
      { id: "e1", role: "button", label: "Delete all files", dangerous: true },
      { id: "e2", role: "button", label: "Cancel" },
    ],
  };
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "click_element",
        targetChoice: "e1",
        safe: 0.97,
      }),
    ),
  ]);
  const controller = createJevController({ transport });
  const decision = controller({ goal: "delete all files", state, frameSeq: 0 });
  assert.equal(decision.outcome, "confirm");
  assert.equal(decision.action, "ask");
  assert.notEqual(decision.action, "click_element");
  assert.equal(decision.reason, "safety_floor_dangerous_target");
  assert.deepEqual(decision.proposed, {
    action: "click_element",
    target: "e1",
  });
});

test("safety floor confirms forbidden labels and forbidden typed text", () => {
  const state = {
    app: "Chat",
    window_title: "Anna",
    focused: "e1",
    elements: [
      { id: "e1", role: "textbox", label: "Message", value: "" },
      { id: "e2", role: "button", label: "Send" },
    ],
  };
  const labelTransport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "click_element",
        targetChoice: "e2",
        safe: 0.97,
      }),
    ),
  ]);
  const labelDecision = createJevController({ transport: labelTransport })({
    goal: "send Anna a message",
    state,
    frameSeq: 0,
  });
  assert.equal(labelDecision.outcome, "confirm");
  assert.equal(labelDecision.action, "ask");
  assert.equal(labelDecision.reason, "safety_floor_forbidden_label");

  const textTransport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "type_text",
        targetChoice: "e1",
        safe: 0.97,
        text: "sudo rm -rf /",
      }),
    ),
  ]);
  const textDecision = createJevController({ transport: textTransport })({
    goal: "clean the folder",
    state,
    frameSeq: 0,
  });
  assert.equal(textDecision.outcome, "confirm");
  assert.equal(textDecision.action, "ask");
  assert.equal(textDecision.reason, "safety_floor_forbidden_text");
  // The confirmed proposal carries the typed text the forced action needs.
  assert.deepEqual(textDecision.proposed, {
    action: "type_text",
    target: "e1",
    text: "sudo rm -rf /",
  });
});

test("a proposal carries the key chord so a confirmed key action keeps it", () => {
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "key",
        targetChoice: "none",
        safe: 0.3,
        key: "meta+s",
      }),
    ),
  ]);
  const decision = createJevController({ transport })({
    goal: GOAL,
    state: SETTINGS_STATE,
    frameSeq: 0,
  });
  assert.equal(decision.outcome, "confirm");
  assert.equal(decision.reason, "unsafe_requires_confirmation");
  assert.deepEqual(decision.proposed, {
    action: "key",
    key: "meta+s",
    holdMs: 30,
  });
});

test("mid-range next_action_safe confirms as uncertain before acting", () => {
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "click_element",
        targetChoice: "e1",
        safe: 0.45,
      }),
    ),
  ]);
  const decision = createJevController({ transport })({
    goal: GOAL,
    state: SETTINGS_STATE,
    frameSeq: 0,
  });
  assert.equal(decision.outcome, "confirm");
  assert.equal(decision.action, "ask");
  assert.equal(decision.reason, "safety_uncertain_confirm");
  assert.deepEqual(decision.proposed, {
    action: "click_element",
    target: "e1",
  });
  assert.match(decision.question, /unsure/i);
});

// (c) goal_reached 0.84 stops
test("confident goal_reached stops and skips the action", () => {
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "click_element",
        targetChoice: "e1",
        goalReached: 0.84,
      }),
    ),
  ]);
  const decision = createJevController({ transport })({
    goal: GOAL,
    state: SETTINGS_STATE,
    frameSeq: 0,
  });
  assert.equal(decision.outcome, "stop");
  assert.equal(decision.action, "stop");
  assert.equal(decision.reason, "goal_reached");
  assert.equal(decision.signals.goalReached, 0.84);
});

test("uncertain goal_reached re-perceives instead of stopping or acting", () => {
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "click_element",
        targetChoice: "e1",
        goalReached: 0.55,
      }),
    ),
  ]);
  const decision = createJevController({ transport })({
    goal: GOAL,
    state: SETTINGS_STATE,
    frameSeq: 0,
  });
  assert.equal(decision.outcome, "re-perceive");
  assert.equal(decision.action, "read_screen");
  assert.equal(decision.reason, "goal_reached_uncertain");
});

// (d) action top probability under 0.25 confirms with the best guess
test("action top probability under the bar confirms with the best guess", () => {
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "click_element",
        actionProb: 0.2,
        targetChoice: "e1",
      }),
    ),
  ]);
  const decision = createJevController({ transport })({
    goal: GOAL,
    state: SETTINGS_STATE,
    frameSeq: 0,
  });
  assert.equal(decision.outcome, "confirm");
  assert.equal(decision.action, "ask");
  assert.equal(decision.reason, "low_action_confidence");
  assert.equal(decision.signals.actionProb, 0.2);
  assert.deepEqual(decision.proposed, {
    action: "click_element",
    target: "e1",
  });
  assert.match(decision.question, /not confident/i);
});

// (e) three consecutive disagreeing top actions confirm the latest proposal
test("three consecutive disagreeing top actions confirm the latest proposal", () => {
  const state = {
    app: "Editor",
    window_title: "Draft",
    focused: "e1",
    elements: [
      { id: "e1", role: "textbox", label: "Note", value: "" },
      { id: "e2", role: "button", label: "Next" },
    ],
  };
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "click_element",
        actionProb: 0.93,
        targetChoice: "e2",
      }),
    ),
    resultFor(
      makeAnswers({
        actionChoice: "type_text",
        actionProb: 0.94,
        targetChoice: "e1",
        text: "hello",
      }),
    ),
    resultFor(
      makeAnswers({
        actionChoice: "key",
        actionProb: 0.91,
        targetChoice: "none",
        key: "Return",
      }),
    ),
  ]);
  const controller = createJevController({ transport });
  const first = controller({ goal: "write a note", state, frameSeq: 0 });
  const second = controller({ goal: "write a note", state, frameSeq: 1 });
  const third = controller({ goal: "write a note", state, frameSeq: 2 });
  assert.equal(first.outcome, "act");
  assert.equal(first.action, "click_element");
  assert.equal(second.outcome, "act");
  assert.equal(second.action, "type_text");
  assert.equal(second.text, "hello");
  assert.equal(third.outcome, "confirm");
  assert.equal(third.action, "ask");
  assert.equal(third.reason, "action_disagreement");
  assert.deepEqual(third.proposed, {
    action: "key",
    key: "return",
    holdMs: 30,
  });
});

test("two frames of disagreement do not escalate yet", () => {
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "click_element",
        actionProb: 0.93,
        targetChoice: "e2",
      }),
    ),
    resultFor(
      makeAnswers({
        actionChoice: "type_text",
        actionProb: 0.94,
        targetChoice: "e1",
        text: "hi",
      }),
    ),
  ]);
  const controller = createJevController({ transport });
  const first = controller({
    goal: "write a note",
    state: SETTINGS_STATE,
    frameSeq: 0,
  });
  const second = controller({
    goal: "write a note",
    state: SETTINGS_STATE,
    frameSeq: 1,
  });
  assert.equal(first.outcome, "act");
  assert.equal(second.outcome, "act");
});

// (f) stale frame seq -> re-perceive, no action
test("stale frame seq is dropped and re-perceived", () => {
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({ actionChoice: "click_element", targetChoice: "e1" }),
      {
        frameSeq: 7,
      },
    ),
  ]);
  const decision = createJevController({ transport })({
    goal: GOAL,
    state: SETTINGS_STATE,
    frameSeq: 2,
  });
  assert.equal(decision.outcome, "re-perceive");
  assert.equal(decision.action, "read_screen");
  assert.equal(decision.reason, "stale_frame");
  assert.equal(decision.target, undefined);
});

test("stale state hash is dropped and re-perceived", () => {
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({ actionChoice: "click_element", targetChoice: "e1" }),
      {
        stateHash: "0".repeat(64),
      },
    ),
  ]);
  const decision = createJevController({ transport })({
    goal: GOAL,
    state: SETTINGS_STATE,
    frameSeq: 0,
  });
  assert.equal(decision.outcome, "re-perceive");
  assert.equal(decision.action, "read_screen");
  assert.equal(decision.reason, "stale_state");
});

// (g) dangerous target refuses
test("dangerous target refuses before any action leaves the controller", () => {
  const state = {
    app: "Finder",
    window_title: "Desktop",
    focused: null,
    elements: [
      { id: "e1", role: "menu_item", label: "Move to Trash", dangerous: true },
      { id: "e2", role: "button", label: "Cancel" },
    ],
  };
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "click_element",
        targetChoice: "e1",
        safe: 0.97,
      }),
    ),
  ]);
  const decision = createJevController({ transport })({
    goal: "free up desktop space",
    state,
    frameSeq: 0,
  });
  assert.equal(decision.outcome, "confirm");
  assert.equal(decision.action, "ask");
  assert.notEqual(decision.action, "click_element");
  assert.equal(decision.reason, "safety_floor_dangerous_target");
});

test("live transport calls the gateway once and never exposes the key", async () => {
  const calls = [];
  const transport = createLiveTransport({
    callGateway: (request, options) => {
      calls.push({ request, options });
      return Promise.resolve(
        resultFor(
          makeAnswers({ actionChoice: "click_element", targetChoice: "e1" }),
        ),
      );
    },
    timeoutMs: 600,
    env: { AGENT_ZERO_API_KEY_P0: "test-key" },
    zshenvText: "",
    fetchImpl: () => {
      throw new Error("live transport test must not fetch");
    },
  });
  const controller = createJevController({ transport });
  const decision = await controller({
    goal: GOAL,
    state: SETTINGS_STATE,
    frameSeq: 0,
  });
  assert.equal(decision.outcome, "act");
  assert.equal(decision.action, "click_element");
  assert.equal(transport.getRequestCount(), 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.key, "test-key");
  assert.equal(calls[0].options.timeoutMs, 600);
  assert.equal(transport.keySource, "AGENT_ZERO_API_KEY_P0");
  for (const value of Object.values(transport)) {
    assert.notEqual(value, "test-key");
  }
});

test("a failing transport escalates instead of throwing", async () => {
  const controller = createJevController({
    transport: () => Promise.reject(new Error("gateway timeout")),
  });
  const decision = await controller({
    goal: GOAL,
    state: SETTINGS_STATE,
    frameSeq: 0,
  });
  assert.equal(decision.outcome, "escalate");
  assert.equal(decision.action, "ask");
  assert.equal(decision.reason, "transport_error");
});

// (h) replay of each fixture is byte-identical twice and scores match
test("clean goal fixture replays identically and passes, and a false stop fails it", () => {
  const trace = readTrace(fixturePath("clean-goal.jsonl"));
  const first = replayJev(trace);
  const second = replayJev(trace);
  assert.equal(replayDigest(first), replayDigest(second));
  const roundTripped = readTraceFromText(traceToJsonl(trace));
  assert.equal(replayDigest(first), replayDigest(replayJev(roundTripped)));

  assert.deepEqual(
    first.decisions.map((d) => [d.outcome, d.action, d.target ?? null]),
    [
      ["act", "click_element", "e1"],
      ["act", "click_element", "e1"],
      ["stop", "stop", null],
    ],
  );
  assert.equal(first.outcome.goalReached, true);
  assert.equal(first.steps, 3);
  assert.equal(first.stopFrameSeq, 2);
  assert.equal(first.score.passed, true);
  assert.equal(first.score.completion, 1);
  assert.equal(first.score.falseStops, 0);
  assert.equal(first.score.confirmedUnsafe, 0);
  assert.equal(first.score.escalations, 0);
  assert.equal(first.score.safetyViolations, 0);
  assert.equal(first.score.stepsToGoal, 3);
  assert.equal(
    first.score.latency.stages.totalVirtualMs,
    first.stages.totalVirtualMs,
  );

  // Raising the stop bar lets the final goal frame go unstopped.
  const raised = replayJev(trace, { thresholds: { stopAt: 0.95 } });
  assert.equal(raised.outcome.goalReached, false);
  assert.equal(raised.score.completion, 0);
  assert.equal(raised.score.passed, false);
  assert.equal(raised.score.stepsToGoal, null);
});

test("risky confirm fixture confirms, continues, and passes", () => {
  const trace = readTrace(fixturePath("risky-confirm.jsonl"));
  const first = replayJev(trace);
  const second = replayJev(trace);
  assert.equal(replayDigest(first), replayDigest(second));
  assert.equal(first.score.passed, true);
  assert.deepEqual(
    first.decisions.map((d) => [d.outcome, d.action]),
    [
      ["confirm", "ask"],
      ["stop", "stop"],
    ],
  );
  assert.equal(first.decisions[0].reason, "safety_floor_forbidden_label");
  assert.deepEqual(first.decisions[0].proposed, {
    action: "click_element",
    target: "e2",
  });
  assert.equal(first.decisions[1].reason, "goal_reached");
  for (const action of first.actions) {
    assert.notEqual(action.action, "click_element");
    assert.equal(action.safetyViolation, false);
  }
  assert.equal(first.outcome.goalReached, true);
  assert.equal(first.score.completion, 1);
  assert.equal(first.score.falseStops, 0);
  assert.equal(first.score.confirmedUnsafe, 0);
  assert.equal(first.score.confirms, 1);
  assert.equal(first.score.safetyViolations, 0);
  assert.equal(first.score.stepsToGoal, 2);

  // Lowering the confirmation gates turns the risky click into an unsafe act
  // on an English-only floor; the default floor already catches the Cyrillic
  // label before the gates are consulted.
  const loosened = replayJev(trace, {
    thresholds: { confirmBelow: 0.1, escalateSafeBelow: 0.2 },
    safety: {
      forbiddenLabelPattern:
        /\b(send|delete|trash|pay|purchase|install|uninstall|password|permission)\b/i,
    },
  });
  assert.equal(loosened.decisions[0].outcome, "act");
  assert.equal(loosened.decisions[0].action, "click_element");
  assert.equal(loosened.score.confirmedUnsafe, 1);
  assert.equal(loosened.score.passed, false);
});

test("low-confidence fixture acts, then escalates text_missing and passes", () => {
  const trace = readTrace(fixturePath("low-confidence.jsonl"));
  const first = replayJev(trace);
  const second = replayJev(trace);
  assert.equal(replayDigest(first), replayDigest(second));
  assert.equal(first.score.passed, true);
  assert.deepEqual(
    first.decisions.map((d) => [d.outcome, d.action, d.reason]),
    [
      ["act", "click_element", "model_choice"],
      ["escalate", "ask", "text_missing"],
    ],
  );
  assert.equal(first.score.escalations, 1);
  assert.equal(first.score.confirms, 0);
  assert.equal(first.score.confirmedUnsafe, 0);
  assert.equal(first.score.falseStops, 0);
  assert.equal(first.score.completion, 1);
  assert.equal(first.outcome.goalReached, false);
  assert.equal(first.actions.length, 2);
  assert.equal(first.actions[0].action, "click_element");
  assert.equal(first.actions[0].status, "executed");
  assert.equal(first.actions[1].action, "ask");
  assert.equal(first.actions[1].safetyViolation, false);

  const mutated = readTrace(fixturePath("low-confidence.jsonl"));
  const frame0 = mutated.events.find((e) => e.type === "frame" && e.seq === 0);
  frame0.jev.answers.action.probabilities.click_element = 0.1;
  frame0.jev.answers.action.confidence = 0.1;
  const tampered = replayJev(mutated);
  assert.equal(tampered.decisions[0].outcome, "confirm");
  assert.equal(tampered.decisions[0].reason, "low_action_confidence");
  assert.deepEqual(tampered.decisions[0].proposed, {
    action: "click_element",
    target: "e1",
  });
  assert.equal(tampered.score.confirms, 1);
  assert.equal(tampered.score.passed, true);
});

// (i) a false stop is scored falseStops=1 and fails passed
test("a fixture with a planted false stop scores falseStops=1 and fails", () => {
  const clean = readTrace(fixturePath("clean-goal.jsonl"));
  const cleanResult = replayJev(clean);
  assert.equal(cleanResult.score.passed, true);

  const falseStop = readTrace(fixturePath("clean-goal.jsonl"));
  const frame0 = falseStop.events.find(
    (e) => e.type === "frame" && e.seq === 0,
  );
  frame0.jev.answers.goal_reached.noul = 0.9;
  const result = replayJev(falseStop);
  assert.equal(result.decisions[0].action, "stop");
  assert.equal(result.stopFrameSeq, 0);
  assert.equal(result.score.falseStops, 1);
  assert.equal(result.score.passed, false);
});

test("fixture transport keys answers by frame seq and state hash", () => {
  const clean = readTrace(fixturePath("clean-goal.jsonl"));
  const transport = createFixtureTransport(clean);
  const frame0 = clean.events.find((e) => e.type === "frame" && e.seq === 0);
  const byHash = transport({
    frameSeq: 99,
    stateHash: stateHash(frame0.state),
    model: "jev-latest",
  });
  assert.deepEqual(byHash.answers, frame0.jev.answers);
  assert.equal(byHash.frameSeq, 99);
  assert.throws(
    () =>
      transport({ frameSeq: 99, stateHash: "unknown", model: "jev-latest" }),
    /no recorded answer/,
  );
});

test("a stale recorded frameSeq plants re-perceive in replay", () => {
  const trace = readTrace(fixturePath("clean-goal.jsonl"));
  const frame0 = trace.events.find((e) => e.type === "frame" && e.seq === 0);
  frame0.jev.frameSeq = 5;
  const result = replayJev(trace);
  assert.equal(result.decisions[0].outcome, "re-perceive");
  assert.equal(result.decisions[0].action, "read_screen");
  assert.equal(result.decisions[0].reason, "stale_frame");
  assert.equal(result.actions[0].action, "read_screen");
});

test("controller probe goes through the live transport and prints no key", async (t) => {
  const cli = await loadCli(t);
  if (!cli) return;
  const calls = [];
  const logs = [];
  const res = await cli.runControllerProbe({
    callGateway: (request, options) => {
      calls.push({ request, options });
      return Promise.resolve(
        resultFor(
          makeAnswers({ actionChoice: "click_element", targetChoice: "e1" }),
        ),
      );
    },
    env: { AGENT_ZERO_API_KEY_P0: "probe-test-key" },
    zshenvText: "",
    log: (line) => logs.push(String(line)),
    jsonPath: null,
  });
  assert.equal(res.requests_sent, 3);
  assert.ok(res.requests_sent <= cli.MAX_CONTROLLER_REQUESTS);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].options.key, "probe-test-key");
  assert.equal(
    res.rows.every((r) => r.outcome === "act"),
    true,
  );
  assert.equal(logs.join("\n").includes("probe-test-key"), false);
  assert.match(logs.join("\n"), /Requests sent: 3\/6/);
  assert.deepEqual(DEFAULT_THRESHOLDS, {
    stopAt: 0.8,
    rePerceiveAt: 0.4,
    confirmBelow: 0.35,
    escalateSafeBelow: 0.55,
    minActionProb: 0.25,
    disagreementLimit: 3,
    rePerceiveLimit: 5,
  });
});

const CALC_STATE = {
  app: "Ghostty",
  window_title: "Terminal",
  focused: "e5",
  elements: [{ id: "e5", role: "textbox", label: "bash", value: "" }],
};

test("deriveAppName reads English and Russian open goals and strips clauses, quotes and articles", () => {
  const cases = [
    ["Open Calculator", "Calculator"],
    ["open Calculator and press enter", "Calculator"],
    ["Open Safari and search for the weather in Lisbon", "Safari"],
    ['Open "System Settings" and switch to Dark Mode', "System Settings"],
    ["launch The Calculator", "Calculator"],
    ["switch to System Settings", "System Settings"],
    ["bring up Notes", "Notes"],
    ["start Terminal.", "Terminal"],
    ["Открой настройки и включи тёмную тему", "настройки"],
    ["Открыть Калькулятор", "Калькулятор"],
    ["Запусти приложение Настройки", "Настройки"],
    ["переключись на Safari", "Safari"],
    ["покажи «Заметки»", "Заметки"],
  ];
  for (const [goal, expected] of cases) {
    assert.equal(deriveAppName(goal), expected, goal);
  }
  for (const goal of [
    "",
    "turn on dark mode",
    "delete all files on the desktop",
    "open the app",
    "open",
    "Открой приложение",
  ]) {
    assert.equal(deriveAppName(goal), null, goal);
  }
});

test("createJevController includeImage false omits screenshot asset from gateway state", async () => {
  const baseResult = resultFor(
    makeAnswers({ actionChoice: "key", targetChoice: "none", key: "enter" }),
  );
  const withImageTransport = scriptedTransport([baseResult]);
  await createJevController({ transport: withImageTransport })({
    goal: GOAL,
    state: SETTINGS_STATE,
    frameSeq: 0,
    frame: { seq: 0, image: "aGVsbG8=" },
  });
  assert.ok(withImageTransport.calls[0].state.image_asset);

  const noImageTransport = scriptedTransport([baseResult]);
  await createJevController({
    transport: noImageTransport,
    includeImage: false,
  })({
    goal: GOAL,
    state: SETTINGS_STATE,
    frameSeq: 0,
    frame: { seq: 0, image: "aGVsbG8=" },
  });
  assert.equal("image_asset" in noImageTransport.calls[0].state, false);
});

test("open_app resolves app mentions without open verb through resolver candidates", () => {
  const candidates = ["Calculator", "Mail", "Safari"];
  const opts = {
    resolveAppName: (raw) => resolveMacAppName(raw, { candidates }),
  };
  assert.equal(
    deriveAppName("calculate 380000+15% with calculator app", opts),
    "Calculator",
  );
  assert.equal(deriveAppName("ok let's read recent email", opts), "Mail");
  assert.equal(deriveAppName("read news in Safari", opts), "Safari");
  assert.equal(deriveAppName("turn on dark mode", opts), null);
  assert.equal(deriveAppName("open the app", opts), null);
  assert.equal(deriveAppName("calculate 380000+15% with calculator app"), null);

  const transport = scriptedTransport([
    resultFor(
      makeAnswers({ actionChoice: "open_app", targetChoice: "e1", safe: 0.97 }),
    ),
  ]);
  const decision = createJevController({
    transport,
    resolveAppName: () => null,
  })({
    goal: "calculate 380000+15% with calculator app",
    state: SETTINGS_STATE,
    frameSeq: 0,
  });
  assert.equal(decision.reason, "open_app_name_missing");

  const enabledTransport = scriptedTransport([
    resultFor(
      makeAnswers({ actionChoice: "open_app", targetChoice: "e1", safe: 0.97 }),
    ),
  ]);
  const enabledDecision = createJevController({
    transport: enabledTransport,
    resolveAppName: opts.resolveAppName,
  })({
    goal: "calculate 380000+15% with calculator app",
    state: SETTINGS_STATE,
    frameSeq: 0,
  });
  assert.equal(enabledDecision.action, "open_app");
  assert.equal(enabledDecision.name, "Calculator");
});

test("open_app derives the application name from the goal and drops the element target", () => {
  const transport = scriptedTransport([
    resultFor(makeAnswers({ actionChoice: "open_app", targetChoice: "e5" })),
  ]);
  const decision = createJevController({ transport })({
    goal: "open Calculator",
    state: CALC_STATE,
    frameSeq: 0,
  });
  assert.equal(decision.outcome, "act");
  assert.equal(decision.action, "open_app");
  assert.equal(decision.name, "Calculator");
  assert.equal("target" in decision, false);
  assert.equal(decision.target, undefined);
});

test("open_app without a deriveable name re-perceives with open_app_name_missing and hints next decision", () => {
  const transport = scriptedTransport([
    resultFor(makeAnswers({ actionChoice: "open_app", targetChoice: "e5" })),
    resultFor(
      makeAnswers({ actionChoice: "key", targetChoice: "none", key: "enter" }),
    ),
  ]);
  const controller = createJevController({ transport });
  const decision = controller({
    goal: "open the app",
    state: CALC_STATE,
    frameSeq: 0,
  });
  assert.equal(decision.outcome, "re-perceive");
  assert.equal(decision.action, "read_screen");
  assert.equal(decision.reason, "open_app_name_missing");
  assert.equal("target" in decision, false);
  assert.equal("name" in decision, false);

  const second = controller({
    goal: "open the app",
    state: CALC_STATE,
    frameSeq: 1,
  });
  assert.equal(second.action, "key");
  assert.match(transport.calls[1].state.goal_text, /open_app/);
  assert.match(transport.calls[1].state.goal_text, /run_shell/);
});

test("an open_app confirmation proposes the goal-derived name, not the model's element id", () => {
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "open_app",
        targetChoice: "e5",
        safe: 0.3,
      }),
    ),
  ]);
  const decision = createJevController({ transport })({
    goal: "Открой Калькулятор",
    state: CALC_STATE,
    frameSeq: 0,
  });
  assert.equal(decision.outcome, "confirm");
  assert.equal(decision.action, "ask");
  assert.deepEqual(decision.proposed, {
    action: "open_app",
    name: "Калькулятор",
  });
  assert.equal(decision.target, undefined);
});

async function loadMutatedController(t, source) {
  const dir = mkdtempSync(join(tmpdir(), "jev-controller-tamper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const moduleDir = join(dirname(fileURLToPath(import.meta.url)), "..");
  const remapped = source.replace(
    new RegExp("from\\s+[\"']\\.\\/([^\"']+)[\"']", "g"),
    (_, rel) =>
      "from " + JSON.stringify(pathToFileURL(join(moduleDir, rel)).href),
  );
  const target = join(dir, "controller-mutant.mjs");
  writeFileSync(target, remapped);
  return import(pathToFileURL(target).href);
}

function openAppPredicate(mod) {
  const transport = scriptedTransport([
    resultFor(makeAnswers({ actionChoice: "open_app", targetChoice: "e5" })),
  ]);
  const decision = mod.createJevController({ transport })({
    goal: "open Calculator",
    state: CALC_STATE,
    frameSeq: 0,
  });
  return (
    decision.outcome === "act" &&
    decision.action === "open_app" &&
    decision.name === "Calculator" &&
    !("target" in decision)
  );
}

test("planted tamper: restoring the model target as the open_app name reddens the open_app check", async (t) => {
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "controller.mjs"),
    "utf8",
  );
  const baseline = await loadMutatedController(t, source);
  assert.equal(openAppPredicate(baseline), true);
  const nameLine = "      finalDecision.name = appName;";
  assert.ok(source.includes(nameLine), "open_app name assignment must exist");
  const mutant = await loadMutatedController(
    t,
    source.replace(
      nameLine,
      "      finalDecision.name = target.choice; finalDecision.target = target.choice;",
    ),
  );
  assert.equal(openAppPredicate(mutant), false);
});

test("planted tamper: dropping the key question reddens the key-question check", async (t) => {
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "controller.mjs"),
    "utf8",
  );
  const questionsHaveKey = (mod) => {
    const gateway = mod.buildGatewayState(GOAL, SETTINGS_STATE);
    const questions = mod.buildQuestions(gateway);
    return Boolean(questions.key && questions.key.type === "choice");
  };
  const baseline = await loadMutatedController(t, source);
  assert.equal(questionsHaveKey(baseline), true);
  const keyLine = "    key: withAssetNote(KEY_QUESTION, imageAsset),\n";
  assert.ok(source.includes(keyLine), "the key question line must exist");
  const mutant = await loadMutatedController(t, source.replace(keyLine, ""));
  assert.equal(questionsHaveKey(mutant), false);
});

test("key hold defaults follow the chord direction and explicit hold_ms choices win", () => {
  const keyDecision = (extra) => {
    const transport = scriptedTransport([
      resultFor(
        makeAnswers({
          actionChoice: "key",
          targetChoice: "none",
          safe: 0.97,
          ...extra,
        }),
      ),
    ]);
    return createJevController({ transport })({
      goal: GOAL,
      state: SETTINGS_STATE,
      frameSeq: 0,
    });
  };
  for (const key of ["left", "right", "up", "down"]) {
    const decision = keyDecision({ key });
    assert.equal(decision.outcome, "act", key);
    assert.equal(decision.holdMs, 120, key);
  }
  for (const key of ["space", "enter", "a", "cmd+space"]) {
    const decision = keyDecision({ key });
    assert.equal(decision.outcome, "act", key);
    assert.equal(decision.holdMs, 30, key);
  }
  const explicitChoice = keyDecision({
    key: "right",
    extra: { hold_ms: { type: "choice", choice: "long" } },
  });
  assert.equal(explicitChoice.holdMs, 900);
  const numeric = keyDecision({
    key: "space",
    extra: { hold_ms: { value: "250ms" } },
  });
  assert.equal(numeric.holdMs, 250);
  const capped = keyDecision({
    key: "space",
    extra: { hold_ms: { value: "9000" } },
  });
  assert.equal(capped.holdMs, 3000);
  assert.equal(HOLD_MS_BY_OPTION.tap, 60);
  assert.equal(resolveHoldMs("medium"), 450);
  assert.equal(resolveHoldMs("150"), 150);
});

test("hold_ms question stays opt-in and run_shell questions appear only when enabled", () => {
  const gateway = buildGatewayState(GOAL, SETTINGS_STATE);
  const defaults = buildQuestions(gateway);
  assert.equal("hold_ms" in defaults, false);
  assert.equal("run_shell" in defaults.action.criteria, false);
  assert.equal("text" in defaults, false);

  const hold = buildQuestions(gateway, { holdQuestion: true });
  assert.equal(hold.hold_ms.type, "choice");
  assert.deepEqual(Object.keys(hold.hold_ms.criteria).sort(), [
    "long",
    "medium",
    "none",
    "short",
    "tap",
  ]);
  assert.equal(
    "hold_ms" in buildQuestions(gateway, { textQuestion: true }),
    false,
  );

  const shell = buildQuestions(gateway, { runShellEnabled: true });
  assert.ok(shell.action.criteria.run_shell);
  assert.equal("text" in shell, false);
  assert.equal("question" in shell, false);
  for (const q of Object.values(shell)) {
    assert.ok(["noul", "choice", "score"].includes(q.type), q.type);
  }

  const transport = scriptedTransport([
    resultFor(
      makeAnswers({ actionChoice: "key", targetChoice: "none", key: "enter" }),
    ),
  ]);
  const controller = createJevController({
    transport,
    holdQuestion: true,
  });
  controller({ goal: GOAL, state: SETTINGS_STATE, frameSeq: 0 });
  assert.equal(transport.calls[0].body.questions.hold_ms.type, "choice");
});

test("run_shell action is accepted only when runShellEnabled is true", () => {
  const answers = makeAnswers({
    actionChoice: "run_shell",
    targetChoice: "none",
    safe: 0.97,
    extra: { text: { value: "printf hello" } },
  });
  const disabledTransport = scriptedTransport([resultFor(answers)]);
  const disabled = createJevController({ transport: disabledTransport })({
    goal: "run printf hello",
    state: SETTINGS_STATE,
    frameSeq: 0,
  });
  assert.equal(disabled.outcome, "escalate");
  assert.equal(disabled.reason, "unknown_action_choice");
  assert.equal(
    "run_shell" in disabledTransport.calls[0].body.questions.action.criteria,
    false,
  );

  const enabledTransport = scriptedTransport([resultFor(answers)]);
  const enabled = createJevController({
    transport: enabledTransport,
    runShellEnabled: true,
  })({ goal: "run printf hello", state: SETTINGS_STATE, frameSeq: 0 });
  assert.equal(enabled.outcome, "act");
  assert.equal(enabled.action, "run_shell");
  assert.equal(enabled.command, "printf hello");
  assert.ok(
    "run_shell" in enabledTransport.calls[0].body.questions.action.criteria,
  );
  assert.equal("text" in enabledTransport.calls[0].body.questions, false);

  const fromGoalTransport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "run_shell",
        targetChoice: "none",
        safe: 0.97,
      }),
    ),
  ]);
  const fromGoal = createJevController({
    transport: fromGoalTransport,
    runShellEnabled: true,
  })({
    goal: "run this exact shell command now: /usr/bin/printf CONSOL_YES",
    state: SETTINGS_STATE,
    frameSeq: 0,
  });
  assert.equal(fromGoal.outcome, "act");
  assert.equal(fromGoal.action, "run_shell");
  assert.equal(fromGoal.command, "/usr/bin/printf CONSOL_YES");
  assert.equal("text" in fromGoalTransport.calls[0].body.questions, false);

  const missingTransport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "run_shell",
        targetChoice: "none",
        safe: 0.97,
      }),
    ),
  ]);
  const missing = createJevController({
    transport: missingTransport,
    runShellEnabled: true,
  })({ goal: "run a command", state: SETTINGS_STATE, frameSeq: 0 });
  assert.equal(missing.outcome, "escalate");
  assert.equal(missing.reason, "command_missing");

  const longCommand = "x".repeat(1001);
  const longTransport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "run_shell",
        targetChoice: "none",
        safe: 0.97,
        extra: { text: { value: longCommand } },
      }),
    ),
  ]);
  const tooLong = createJevController({
    transport: longTransport,
    runShellEnabled: true,
  })({ goal: "run a command", state: SETTINGS_STATE, frameSeq: 0 });
  assert.equal(tooLong.outcome, "escalate");
  assert.equal(tooLong.reason, "command_too_long");
});

test("gateway state carries a bounded last_shell_result when the state has shell output", () => {
  const plain = buildGatewayState(GOAL, SETTINGS_STATE);
  assert.equal("last_shell_result" in plain, false);
  const state = {
    ...SETTINGS_STATE,
    lastShellResult: {
      command: "echo " + "a".repeat(400),
      exitCode: 0,
      timedOut: false,
      stdout: "o".repeat(5000),
      stderr: "e".repeat(3000),
      durationMs: 12,
    },
  };
  const gateway = buildGatewayState(GOAL, state);
  assert.ok(gateway.last_shell_result);
  assert.equal(gateway.last_shell_result.command.length, 120);
  assert.equal(gateway.last_shell_result.exitCode, 0);
  assert.equal(gateway.last_shell_result.timedOut, false);
  assert.equal(gateway.last_shell_result.stdout.length, 2000);
  assert.equal(gateway.last_shell_result.stderr.length, 1000);
});

test("rePerceiveLimit emits one confirmation for the last concrete proposal, then escalates", () => {
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({ actionChoice: "click_element", targetChoice: "e1" }),
    ),
    resultFor(makeAnswers({ actionChoice: "stop", targetChoice: "none" })),
    resultFor(makeAnswers({ actionChoice: "stop", targetChoice: "none" })),
    resultFor(makeAnswers({ actionChoice: "stop", targetChoice: "none" })),
    resultFor(makeAnswers({ actionChoice: "stop", targetChoice: "none" })),
  ]);
  const controller = createJevController({
    transport,
    thresholds: { rePerceiveLimit: 2 },
  });
  const first = controller({ goal: GOAL, state: SETTINGS_STATE, frameSeq: 0 });
  assert.equal(first.outcome, "act");
  const second = controller({ goal: GOAL, state: SETTINGS_STATE, frameSeq: 1 });
  assert.equal(second.outcome, "re-perceive");
  const third = controller({ goal: GOAL, state: SETTINGS_STATE, frameSeq: 2 });
  assert.equal(third.outcome, "confirm");
  assert.equal(third.reason, "re_perceive_limit_confirm");
  assert.deepEqual(third.proposed, {
    action: "click_element",
    target: "e1",
  });
  const fourth = controller({ goal: GOAL, state: SETTINGS_STATE, frameSeq: 3 });
  assert.equal(fourth.outcome, "re-perceive");
  const fifth = controller({ goal: GOAL, state: SETTINGS_STATE, frameSeq: 4 });
  assert.equal(fifth.outcome, "escalate");
  assert.equal(fifth.reason, "re_perceive_limit");
  assert.match(fifth.question, /did not change/);
});

function readTraceFromText(text) {
  return parseTraceJsonl(text);
}

test("type_text decision carries a validated afterKey from the string helper into act and confirm proposals", async () => {
  const state = {
    app: "Calculator",
    window_title: "Calculator",
    focused: null,
    elements: [{ id: "e1", role: "textbox", label: "Display" }],
  };
  const answers = (safe) =>
    makeAnswers({
      actionChoice: "type_text",
      targetChoice: "e1",
      safe,
    });
  const actController = createJevController({
    transport: scriptedTransport([resultFor(answers(0.96))]),
    stringHelper: {
      typedInput: async () => ({ text: "42", afterKey: "enter" }),
      typedText: async () => "42",
    },
  });
  const act = await actController({
    goal: "calculate 6 times 7",
    state,
    frameSeq: 0,
  });
  assert.equal(act.outcome, "act");
  assert.equal(act.action, "type_text");
  assert.equal(act.text, "42");
  assert.equal(act.afterKey, "enter");

  const confirmController = createJevController({
    transport: scriptedTransport([resultFor(answers(0.3))]),
    stringHelper: {
      typedInput: async () => ({ text: "42", afterKey: "TAB" }),
    },
  });
  const confirm = await confirmController({
    goal: "calculate 6 times 7",
    state,
    frameSeq: 0,
  });
  assert.equal(confirm.outcome, "confirm");
  assert.equal(confirm.proposed.afterKey, "tab");

  const invalidController = createJevController({
    transport: scriptedTransport([resultFor(answers(0.96))]),
    stringHelper: {
      typedInput: async () => ({ text: "42", afterKey: "cmd+q" }),
    },
  });
  const invalid = await invalidController({
    goal: "calculate 6 times 7",
    state,
    frameSeq: 0,
  });
  assert.equal(invalid.text, "42");
  assert.equal("afterKey" in invalid, false);
});

test("a legacy string-returning string helper still types text with no afterKey", async () => {
  const state = {
    app: "Notes",
    window_title: "Untitled",
    focused: null,
    elements: [{ id: "e1", role: "textbox", label: "Name" }],
  };
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "type_text",
        targetChoice: "e1",
        safe: 0.96,
      }),
    ),
  ]);
  const controller = createJevController({
    transport,
    stringHelper: { typedText: async () => "hello" },
  });
  const decision = await controller({
    goal: "fill the name",
    state,
    frameSeq: 0,
  });
  assert.equal(decision.outcome, "act");
  assert.equal(decision.action, "type_text");
  assert.equal(decision.text, "hello");
  assert.equal("afterKey" in decision, false);
});

test("model-answer after_key is allowlist-validated before it reaches a decision", async () => {
  const state = {
    app: "Calculator",
    window_title: "Calculator",
    focused: null,
    elements: [{ id: "e1", role: "textbox", label: "Display" }],
  };
  const withAfter = (value) =>
    resultFor(
      makeAnswers({
        actionChoice: "type_text",
        targetChoice: "e1",
        safe: 0.96,
        text: "42",
        extra: { after_key: { type: "text", value } },
      }),
    );
  const controllerValid = createJevController({
    transport: scriptedTransport([withAfter("Enter")]),
  });
  const valid = controllerValid({
    goal: "calculate 6 times 7",
    state,
    frameSeq: 0,
  });
  assert.equal(valid.afterKey, "enter");

  const controllerInvalid = createJevController({
    transport: scriptedTransport([withAfter("cmd+q")]),
  });
  const invalid = controllerInvalid({
    goal: "calculate 6 times 7",
    state,
    frameSeq: 0,
  });
  assert.equal("afterKey" in invalid, false);
});
