import test from "node:test";
import assert from "node:assert/strict";

import { classify, resolveKey, buildRequest } from "../jev-client.mjs";
import {
  MAX_REQUESTS,
  SCENARIOS,
  buildQuestions,
  buildState,
  percentile,
} from "../probe-jev.mjs";

test("probe stays inside the request budget", () => {
  // One warm-up plus the measured scenarios.
  assert.ok(1 + SCENARIOS.length <= MAX_REQUESTS);
  assert.equal(SCENARIOS.length, 8);
  assert.equal(SCENARIOS.filter((s) => s.lang === "ru").length, 4);
  assert.equal(SCENARIOS.filter((s) => s.lang === "en").length, 4);
});

test("every probe state is text JSON well under the 32k-token state cap", () => {
  for (const scenario of SCENARIOS) {
    const state = buildState(scenario);
    const bytes = Buffer.byteLength(JSON.stringify(state), "utf8");
    assert.ok(bytes < 8 * 1024, `${scenario.id} state is ${bytes} bytes`);
    const questions = buildQuestions(state);
    assert.equal(questions.action.type, "choice");
    assert.equal(questions.goal_reached.type, "noul");
    assert.equal(questions.next_action_safe.type, "noul");
    assert.equal(questions.action.type, "choice");
    const actionNames = Object.keys(questions.action.criteria);
    assert.ok(actionNames.length <= 255);
    for (const kind of [
      "click_element",
      "type_text",
      "key",
      "scroll",
      "open_app",
      "read_screen",
      "ask",
      "stop",
    ]) {
      assert.ok(actionNames.includes(kind));
    }
    const targetNames = Object.keys(questions.target.criteria);
    for (const el of state.screen_state.elements) {
      assert.ok(targetNames.includes(el.id));
    }
    assert.ok(targetNames.includes("none"));
    const body = buildRequest({ state, questions });
    assert.equal(body.model, "jev-latest");
    assert.equal(body.questions.action.type, "choice");
  }
});

test("classify maps noul probability through the two thresholds", () => {
  assert.equal(classify(0.9), "yes");
  assert.equal(classify(0.5), "escalate");
  assert.equal(classify(0.1), "no");
  assert.throws(() => classify(Number.NaN), /finite number/);
});

test("key resolution prefers environment and falls back to zshenv", () => {
  const fromEnv = resolveKey({
    env: { AGENT_ZERO_API_KEY_P0: "env-key" },
    zshenvText: 'export AGENT_ZERO_API_KEY_P0="file-key"\n',
  });
  assert.equal(fromEnv.key, "env-key");
  assert.equal(fromEnv.source, "AGENT_ZERO_API_KEY_P0");
  const fromFile = resolveKey({
    env: {},
    zshenvText: "export AGENT_ZERO_API_KEY_P0='file-key'\n",
  });
  assert.equal(fromFile.key, "file-key");
  const fromTypesafe = resolveKey({
    env: {},
    zshenvText: "export TYPESAFE_API_KEY=ts-key\n",
  });
  assert.equal(fromTypesafe.key, "ts-key");
  assert.equal(fromTypesafe.source, "TYPESAFE_API_KEY");
  const none = resolveKey({ env: {}, zshenvText: "" });
  assert.equal(none.key, null);
});

test("percentile is nearest-rank", () => {
  const sorted = [100, 200, 300, 400, 500, 600, 700, 800];
  assert.equal(percentile(sorted, 50), 400);
  assert.equal(percentile(sorted, 95), 800);
  assert.equal(percentile([], 50), null);
});
