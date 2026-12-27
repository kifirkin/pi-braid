import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildGatewayState,
  buildQuestions,
  createJevController,
  createLiveTransport,
} from "../controller.mjs";
import { prepareDecisionImage } from "../asset-prepare.mjs";
import { discoverHostTools, candidateAppTokens } from "../host-tools.mjs";
import { createControllerLoop } from "../loop.mjs";
import { assetFromImage } from "../decision-client.mjs";

const CONTROLLER_DIR = fileURLToPath(new URL("../", import.meta.url));
const SAMPLE_PNG = join(
  CONTROLLER_DIR,
  "perception",
  "fixtures",
  "settings-640x400.png",
);

function jpegHeader(width, height) {
  const buf = Buffer.alloc(23);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xc0;
  buf.writeUInt16BE(17, 4);
  buf[6] = 8;
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[21] = 0xff;
  buf[22] = 0xd9;
  return buf;
}

function withTempDir(t, prefix = "jev-vision-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeAnswers({
  actionChoice = "click_element",
  actionProb = 0.95,
  targetChoice = "e1",
  targetProb = 0.99,
  goalReached = 0.02,
  safe = 0.96,
  extra = {},
} = {}) {
  return {
    action: {
      type: "choice",
      choice: actionChoice,
      probabilities: { [actionChoice]: actionProb },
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
    ...extra,
  };
}

function resultFor(answers) {
  return { answers, latencyMs: 10, model: "jev-latest" };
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

const SCREEN_STATE = {
  app: "Canvas",
  window_title: "Drawing",
  focused: null,
  elements: [],
};

// ── Asset preparation ───────────────────────────────────────────────────────

test("prepareDecisionImage passes a compliant PNG through unchanged and computes its digest", (t) => {
  const dir = withTempDir(t);
  const target = join(dir, "screen.png");
  writeFileSync(target, readFileSync(SAMPLE_PNG));
  const prepared = prepareDecisionImage(
    { path: target },
    { baseDir: dir, name: "screen" },
  );
  assert.ok(prepared.image);
  assert.equal(prepared.image.path, target);
  assert.match(prepared.image.sha256, /^[0-9a-f]{64}$/);
  assert.equal(prepared.assets.screen.format, "png");
  assert.ok(prepared.assets.screen.data_base64.length > 0);
});

test("prepareDecisionImage converts a failing image to a cached JPEG and retries", (t) => {
  const dir = withTempDir(t);
  const cacheDir = join(dir, "cache");
  const target = join(dir, "huge.png");
  writeFileSync(target, Buffer.from("oversized source"));
  const attempts = [];
  const assetBuilder = (ref, options) => {
    attempts.push({ ref, options });
    if (attempts.length === 1) throw new Error("asset: over the byte guard");
    return { assets: { screen: { data_base64: "AA==", format: "jpg" } } };
  };
  let converted;
  const convert = (srcPath, destPath) => {
    converted = { srcPath, destPath };
    writeFileSync(destPath, jpegHeader(800, 600));
    return destPath;
  };
  const prepared = prepareDecisionImage(
    { path: target },
    { baseDir: dir, name: "screen", cacheDir, assetBuilder, convert },
  );
  assert.ok(prepared.image);
  assert.equal(prepared.image.path, converted.destPath);
  assert.equal(prepared.image.sha256.length, 64);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].options.name, "screen");
  assert.equal(attempts[1].ref.path, converted.destPath);
  assert.deepEqual(prepared.assets, {
    screen: { data_base64: "AA==", format: "jpg" },
  });

  const realConvert = convert;
  const second = prepareDecisionImage(
    { path: target },
    {
      baseDir: dir,
      name: "screen",
      cacheDir,
      convert: (src, dest) => {
        realConvert(src, dest);
        return dest;
      },
    },
  );
  assert.ok(second.image);
  assert.equal(second.assets.screen.format, "jpg");
});

test("prepareDecisionImage returns a null image instead of throwing for missing, unreadable or tiny images", (t) => {
  const dir = withTempDir(t);
  assert.deepEqual(prepareDecisionImage(null), {
    image: null,
    assets: undefined,
  });
  assert.deepEqual(
    prepareDecisionImage({ path: join(dir, "missing.png") }, { baseDir: dir }),
    { image: null, assets: undefined },
  );
  const tiny = join(dir, "tiny.png");
  writeFileSync(tiny, Buffer.from("not an image"));
  const prepared = prepareDecisionImage(
    { path: tiny },
    {
      baseDir: dir,
      convert: () => {
        throw new Error("no conversion");
      },
    },
  );
  assert.deepEqual(prepared, { image: null, assets: undefined });
});

test("createLiveTransport direct branch ships prepared assets and strips image_asset when prep fails", async () => {
  const calls = [];
  const directOk = createLiveTransport({
    callGateway: (payload) => {
      calls.push(payload);
      return Promise.resolve(
        resultFor(makeAnswers({ actionChoice: "key", targetChoice: "none" })),
      );
    },
    env: { AGENT_ZERO_API_KEY_P0: "k" },
    zshenvText: "",
    prepareImage: () => ({
      image: { path: "/tmp/x.jpg", sha256: "a".repeat(64) },
      assets: { screen: { data_base64: "AA==", format: "jpg" } },
    }),
  });
  await directOk({
    state: { screen_state: {}, image_asset: "screen" },
    questions: {},
    image: { path: "/tmp/raw.png", sha256: "b".repeat(64) },
    assetName: "screen",
  });
  assert.deepEqual(calls[0].assets, {
    screen: { data_base64: "AA==", format: "jpg" },
  });
  assert.equal(calls[0].state.image_asset, "screen");

  const directFail = createLiveTransport({
    callGateway: (payload) => {
      calls.push(payload);
      return Promise.resolve(
        resultFor(makeAnswers({ actionChoice: "key", targetChoice: "none" })),
      );
    },
    env: { AGENT_ZERO_API_KEY_P0: "k" },
    zshenvText: "",
    prepareImage: () => ({ image: null, assets: undefined }),
  });
  await directFail({
    state: { screen_state: {}, image_asset: "screen" },
    questions: {},
    image: { path: "/tmp/missing.png", sha256: "b".repeat(64) },
    assetName: "screen",
  });
  assert.equal("assets" in calls[1], false);
  assert.equal("image_asset" in calls[1].state, false);
});

test("createLiveTransport routed branch passes assets and skips double encoding, or sends no image", async () => {
  const bodies = [];
  const fetchImpl = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response(
      JSON.stringify({
        model: "jev-latest",
        answers: makeAnswers({ actionChoice: "key", targetChoice: "none" }),
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  const providers = [
    {
      id: "test",
      baseUrl: "http://example.invalid/v1",
      model: "jev-latest",
      keyEnvs: ["TEST_ROUTED_KEY"],
      timeoutMs: 1000,
    },
  ];
  const transportOk = createLiveTransport({
    providers,
    env: { TEST_ROUTED_KEY: "k" },
    fetchImpl,
    prepareImage: () => ({
      image: { path: "/tmp/x.jpg", sha256: "c".repeat(64) },
      assets: { screen: { data_base64: "BB==", format: "jpg" } },
    }),
  });
  await transportOk({
    state: { screen_state: {}, image_asset: "screen" },
    questions: { action: { type: "choice", criteria: {} } },
    image: { path: "/tmp/raw.png", sha256: "d".repeat(64) },
    assetName: "screen",
  });
  assert.deepEqual(bodies[0].assets, {
    screen: { data_base64: "BB==", format: "jpg" },
  });
  assert.equal(bodies[0].state.image_asset, "screen");

  const transportFail = createLiveTransport({
    providers,
    env: { TEST_ROUTED_KEY: "k" },
    fetchImpl,
    prepareImage: () => ({ image: null, assets: undefined }),
  });
  await transportFail({
    state: { screen_state: {}, image_asset: "screen" },
    questions: { action: { type: "choice", criteria: {} } },
    image: { path: "/tmp/missing.png", sha256: "e".repeat(64) },
    assetName: "screen",
  });
  assert.equal("assets" in bodies[1], false);
  assert.equal("image_asset" in bodies[1].state, false);
});

// ── String enrichment in the controller ─────────────────────────────────────

test("sync transport without string helper keeps the synchronous decision contract", () => {
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "type_text",
        targetChoice: "none",
        extra: { text: { value: "hello" } },
      }),
    ),
  ]);
  const controller = createJevController({
    transport,
    includeHostTools: false,
  });
  const decision = controller({
    goal: "type hello",
    state: SCREEN_STATE,
    frameSeq: 0,
  });
  assert.equal(typeof decision.then, "undefined");
  assert.equal(decision.outcome, "act");
  assert.equal(decision.action, "type_text");
  assert.equal(decision.text, "hello");
});

test("sync transport with string helper enriches missing typed text without mutating the result", async () => {
  const originalResult = resultFor(
    makeAnswers({ actionChoice: "type_text", targetChoice: "none" }),
  );
  const seen = [];
  const stringHelper = {
    async typedText(context) {
      seen.push(context);
      return "generated text";
    },
  };
  const controller = createJevController({
    transport: () => originalResult,
    stringHelper,
    includeHostTools: false,
  });
  const pending = controller({
    goal: "fill the name field",
    state: SCREEN_STATE,
    frameSeq: 0,
  });
  assert.equal(typeof pending.then, "function");
  const decision = await pending;
  assert.equal(decision.outcome, "act");
  assert.equal(decision.action, "type_text");
  assert.equal(decision.text, "generated text");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].goal, "fill the name field");
  assert.equal(originalResult.answers.text, undefined);
});

test("explicit typed text wins over the string helper and keeps sync return", () => {
  let called = 0;
  const stringHelper = {
    async typedText() {
      called += 1;
      return "helper";
    },
  };
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "type_text",
        targetChoice: "none",
        extra: { text: { value: "answer" } },
      }),
    ),
  ]);
  const decision = createJevController({
    transport,
    stringHelper,
    includeHostTools: false,
  })({ goal: "type something", state: SCREEN_STATE, frameSeq: 0 });
  assert.equal(typeof decision.then, "undefined");
  assert.equal(decision.text, "answer");
  assert.equal(called, 0);
});

test("ask enrichment fills the model question and shell enrichment passes host tools", async () => {
  const askHelper = {
    async question(context) {
      assert.equal(context.goal, "do the thing");
      return "Which account should I use?";
    },
  };
  const askDecision = await createJevController({
    transport: () =>
      resultFor(makeAnswers({ actionChoice: "ask", targetChoice: "none" })),
    stringHelper: askHelper,
    includeHostTools: false,
  })({ goal: "do the thing", state: SCREEN_STATE, frameSeq: 0 });
  assert.equal(askDecision.outcome, "escalate");
  assert.equal(askDecision.action, "ask");
  assert.equal(askDecision.question, "Which account should I use?");

  const shellSeen = [];
  const hostTools = [
    { token: "democli", kind: "cli", path: "/opt/bin/democli" },
  ];
  const shellHelper = {
    async shellCommand(context) {
      shellSeen.push(context);
      return "/opt/bin/democli --flag";
    },
  };
  const transport = scriptedTransport([
    resultFor(makeAnswers({ actionChoice: "run_shell", targetChoice: "none" })),
  ]);
  const shellDecision = await createJevController({
    transport,
    runShellEnabled: true,
    stringHelper: shellHelper,
    hostToolsProvider: () => hostTools,
  })({ goal: "launch the tool", state: SCREEN_STATE, frameSeq: 0 });
  assert.equal(shellDecision.outcome, "act");
  assert.equal(shellDecision.action, "run_shell");
  assert.equal(shellDecision.command, "/opt/bin/democli --flag");
  assert.deepEqual(shellSeen[0].hostTools, hostTools);
  assert.deepEqual(transport.calls[0].state.screen_state.host_tools, hostTools);
  const criterion = transport.calls[0].questions.action.criteria.run_shell;
  assert.match(criterion, /host_tools/);
  assert.equal(criterion.includes("democli"), false);
});

test("a throwing or empty string helper never crashes the decision", async () => {
  const throwing = {
    async typedText() {
      throw new Error("boom");
    },
  };
  const transport = scriptedTransport([
    resultFor(makeAnswers({ actionChoice: "type_text", targetChoice: "none" })),
  ]);
  const decision = await createJevController({
    transport,
    stringHelper: throwing,
    includeHostTools: false,
  })({ goal: "fill the field", state: SCREEN_STATE, frameSeq: 0 });
  assert.equal(decision.outcome, "escalate");
  assert.equal(decision.reason, "text_missing");

  const empty = {
    async typedText() {
      return "";
    },
  };
  const transport2 = scriptedTransport([
    resultFor(makeAnswers({ actionChoice: "type_text", targetChoice: "none" })),
  ]);
  const decision2 = await createJevController({
    transport: transport2,
    stringHelper: empty,
    includeHostTools: false,
  })({ goal: "fill the field", state: SCREEN_STATE, frameSeq: 0 });
  assert.equal(decision2.outcome, "escalate");
  assert.equal(decision2.reason, "text_missing");
});

// ── Target and type resilience ──────────────────────────────────────────────

test("click_element with an unresolved target falls back to a point click with the audit marker", () => {
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "click_element",
        targetChoice: "e99",
        extra: {
          point_x: { type: "choice", choice: "8" },
          point_y: { type: "choice", choice: "5" },
        },
      }),
    ),
  ]);
  const state = { ...SCREEN_STATE, screen: { width: 1600, height: 1000 } };
  const decision = createJevController({
    transport,
    includeHostTools: false,
  })({ goal: "click the canvas", state, frameSeq: 0 });
  assert.equal(decision.outcome, "act");
  assert.equal(decision.action, "click_point");
  assert.equal(decision.fallbackFrom, "click_element");
  assert.equal(decision.target, undefined);
  assert.equal(decision.x, 850);
  assert.equal(decision.y, 550);
});

test("click_element point fallback still passes the safety and confidence gates", () => {
  const transport = scriptedTransport([
    resultFor(
      makeAnswers({
        actionChoice: "click_element",
        targetChoice: "none",
        safe: 0.2,
        extra: {
          point_x: { type: "choice", choice: "1" },
          point_y: { type: "choice", choice: "1" },
        },
      }),
    ),
  ]);
  const state = { ...SCREEN_STATE, screen: { width: 320, height: 200 } };
  const decision = createJevController({
    transport,
    includeHostTools: false,
  })({ goal: "click the canvas", state, frameSeq: 0 });
  assert.equal(decision.outcome, "confirm");
  assert.equal(decision.reason, "unsafe_requires_confirmation");
  assert.equal(decision.proposed.action, "click_point");
  assert.equal(decision.proposed.x, 30);
  assert.equal(decision.proposed.y, 30);
  assert.equal("target" in decision.proposed, false);
  assert.equal(decision.fallbackFrom, "click_element");
});

test("click_element with no resolvable target and no point re-perceives then escalates at the limit", () => {
  const answers = makeAnswers({
    actionChoice: "click_element",
    targetChoice: "none",
  });
  const transport = scriptedTransport([
    resultFor(answers),
    resultFor(answers),
    resultFor(answers),
  ]);
  const controller = createJevController({
    transport,
    thresholds: { rePerceiveLimit: 2 },
    includeHostTools: false,
  });
  const first = controller({ goal: "click", state: SCREEN_STATE, frameSeq: 0 });
  assert.equal(first.outcome, "re-perceive");
  assert.equal(first.action, "read_screen");
  assert.equal(first.reason, "no_resolvable_target");
  const second = controller({
    goal: "click",
    state: SCREEN_STATE,
    frameSeq: 1,
  });
  assert.equal(second.outcome, "escalate");
  assert.equal(second.reason, "re_perceive_limit");
});

test("type_text needs no element target and keeps a resolved element target when given", () => {
  const withText = resultFor(
    makeAnswers({
      actionChoice: "type_text",
      targetChoice: "none",
      extra: { text: { value: "hello" } },
    }),
  );
  const noTarget = createJevController({
    transport: scriptedTransport([withText]),
    includeHostTools: false,
  })({ goal: "type hello", state: SCREEN_STATE, frameSeq: 0 });
  assert.equal(noTarget.outcome, "act");
  assert.equal(noTarget.action, "type_text");
  assert.equal(noTarget.text, "hello");
  assert.equal("target" in noTarget, false);

  const state = {
    ...SCREEN_STATE,
    elements: [{ id: "e1", role: "textbox", label: "Name", value: "" }],
  };
  const withTarget = createJevController({
    transport: scriptedTransport([
      resultFor(
        makeAnswers({
          actionChoice: "type_text",
          targetChoice: "e1",
          extra: { text: { value: "hello" } },
        }),
      ),
    ]),
    includeHostTools: false,
  })({ goal: "type hello", state, frameSeq: 0 });
  assert.equal(withTarget.outcome, "act");
  assert.equal(withTarget.target, "e1");
});

test("re-perceive fingerprint counts screenshot sha changes and ignores screenshot path", () => {
  const answers = makeAnswers({ actionChoice: "stop", targetChoice: "none" });
  const transport = scriptedTransport([
    resultFor(answers),
    resultFor(answers),
    resultFor(answers),
  ]);
  const controller = createJevController({
    transport,
    thresholds: { rePerceiveLimit: 2 },
    includeHostTools: false,
  });
  const first = controller({
    goal: "wait",
    state: { ...SCREEN_STATE, screenshot: { path: "a.png", sha256: "s1" } },
    frameSeq: 0,
  });
  assert.equal(first.outcome, "re-perceive");
  const second = controller({
    goal: "wait",
    state: { ...SCREEN_STATE, screenshot: { path: "b.png", sha256: "s2" } },
    frameSeq: 1,
  });
  assert.equal(second.outcome, "re-perceive");
  const third = controller({
    goal: "wait",
    state: { ...SCREEN_STATE, screenshot: { path: "c.png", sha256: "s2" } },
    frameSeq: 2,
  });
  assert.equal(third.outcome, "escalate");
  assert.equal(third.reason, "re_perceive_limit");
});

// ── Host tools ──────────────────────────────────────────────────────────────

test("candidateAppTokens extracts bounded lowercase tokens and drops generic verbs", () => {
  assert.deepEqual(
    candidateAppTokens("Open Alpha and run Beta with Beta app please"),
    ["alpha", "beta"],
  );
  const many = candidateAppTokens(
    "open one two three four five six seven eight",
  );
  assert.equal(many.length, 6);
  assert.ok(many.every((token) => token === token.toLowerCase()));
  assert.deepEqual(candidateAppTokens("Открой приложение Калькулятор"), [
    "калькулятор",
  ]);
});

test("discoverHostTools reports app bundles and executable PATH tools with injected probes", () => {
  const seenPaths = [];
  const tools = discoverHostTools("launch toolx please", {
    pathEnv: "/opt/tools:/usr/local/bin",
    appResolver: (name) => (name === "toolx" ? "Toolx Studio" : null),
    fsCheck: (fullPath) => {
      seenPaths.push(fullPath);
      return fullPath === "/opt/tools/toolx";
    },
  });
  assert.deepEqual(tools, [
    { token: "toolx", kind: "app", name: "Toolx Studio" },
    { token: "toolx", kind: "cli", path: "/opt/tools/toolx" },
  ]);
  assert.ok(seenPaths.includes("/opt/tools/toolx"));
});

test("controller attaches host_tools only when non-empty and includeHostTools is not false", () => {
  const baseResult = resultFor(
    makeAnswers({
      actionChoice: "key",
      targetChoice: "none",
      extra: { key: "enter" },
    }),
  );
  const tools = [{ token: "democli", kind: "cli", path: "/opt/bin/democli" }];
  const transport = scriptedTransport([baseResult]);
  createJevController({
    transport,
    hostToolsProvider: () => tools,
  })({ goal: "launch demo", state: SCREEN_STATE, frameSeq: 0 });
  assert.deepEqual(transport.calls[0].state.screen_state.host_tools, tools);

  const disabledTransport = scriptedTransport([baseResult]);
  createJevController({
    transport: disabledTransport,
    hostToolsProvider: () => tools,
    includeHostTools: false,
  })({ goal: "launch demo", state: SCREEN_STATE, frameSeq: 0 });
  assert.equal(
    "host_tools" in disabledTransport.calls[0].state.screen_state,
    false,
  );

  const gateway = buildGatewayState("launch demo", SCREEN_STATE, {
    hostTools: tools,
  });
  assert.deepEqual(gateway.screen_state.host_tools, tools);
  const questions = buildQuestions(gateway, { runShellEnabled: true });
  assert.match(questions.action.criteria.run_shell, /host_tools/);
});

// ── Loop screenshot fingerprint and cursor takeover ─────────────────────────

function createStubExecutor(onExecute = null) {
  const executed = [];
  return {
    executed,
    async execute({ decision }) {
      executed.push(decision.action);
      if (onExecute) onExecute(decision);
      return {
        ok: true,
        status: "executed",
        kind: decision.action,
        intentId: `intent-${executed.length}`,
        params: {},
        effect: null,
      };
    },
    async verifyEffect() {
      return { verified: true, reason: "state_changed" };
    },
  };
}

function frameSource(states) {
  let index = 0;
  return () => {
    const state = states[index];
    if (!state) return null;
    const seq = index;
    index += 1;
    return { state, frame: { seq, state } };
  };
}

test("loop screen signature treats a changed screenshot sha as visible progress", async () => {
  const states = [0, 1, 2, 3].map((i) => ({
    app: "Canvas",
    window_title: "Game",
    elements: [],
    screenshot: { path: `shot-${i}.png`, sha256: `sha-${i}` },
  }));
  const executor = createStubExecutor();
  const loop = createControllerLoop({
    goal: "move right",
    perceive: frameSource(states),
    decide: () => ({ outcome: "act", action: "key", key: "right" }),
    executor,
    limits: { maxSteps: 3 },
  });
  const result = await loop.run();
  assert.equal(result.status, "max_steps");
  assert.equal(result.steps.length, 3);
  assert.equal(executor.executed.length, 3);
});

test("loop screen signature ignores screenshot path churn and stops unchanged repeats", async () => {
  const states = [0, 1, 2, 3].map((i) => ({
    app: "Canvas",
    window_title: "Game",
    elements: [],
    screenshot: { path: `different-${i}.png`, sha256: "same-pixels" },
  }));
  const executor = createStubExecutor();
  const loop = createControllerLoop({
    goal: "move right",
    perceive: frameSource(states),
    decide: () => ({ outcome: "act", action: "key", key: "right" }),
    executor,
    limits: { maxSteps: 5 },
  });
  const result = await loop.run();
  assert.equal(result.status, "needs_owner");
  assert.equal(result.reason, "no_progress");
  assert.equal(executor.executed.length, 2);
});

test("cursor takeover pauses before the next execute after a non-mouse action", async () => {
  const states = ["s0", "s1", "s2", "s3"].map((id) => ({
    app: "Notes",
    window_title: id,
    elements: [],
  }));
  const executor = createStubExecutor();
  let reads = 0;
  const cursorPosition = async () => {
    reads += 1;
    return reads === 1 ? { x: 100, y: 100 } : { x: 140, y: 100 };
  };
  const decisions = [
    { outcome: "act", action: "type_text", text: "hello" },
    { outcome: "act", action: "type_text", text: "again" },
    { outcome: "stop", action: "stop" },
  ];
  let decisionIndex = 0;
  const loop = createControllerLoop({
    goal: "type two things",
    perceive: frameSource(states),
    decide: () => decisions[decisionIndex++],
    executor,
    cursorPosition,
    limits: { maxSteps: 4 },
  });
  const runPromise = loop.run();
  for (let i = 0; i < 200 && loop.result().status !== "paused"; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const paused = loop.result();
  assert.equal(paused.status, "paused");
  assert.equal(paused.reason, "user_takeover");
  assert.equal(paused.paused, true);
  assert.equal(executor.executed.length, 1);
  assert.equal(executor.executed[0], "type_text");

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(
    executor.executed.length,
    1,
    "no execute while run stays paused",
  );

  const resumed = loop.resume();
  assert.equal(resumed.ok, true);
  const settled = await runPromise;
  assert.equal(settled.status, "done");
  assert.equal(
    executor.executed.filter((action) => action === "type_text").length,
    2,
  );
});

test("unchanged cursor after type_text never pauses the loop", async () => {
  const states = ["s0", "s1", "s2"].map((id) => ({
    app: "Notes",
    window_title: id,
    elements: [],
  }));
  const executor = createStubExecutor();
  const decisions = [
    { outcome: "act", action: "type_text", text: "hello" },
    { outcome: "act", action: "type_text", text: "world" },
    { outcome: "stop", action: "stop" },
  ];
  let decisionIndex = 0;
  const loop = createControllerLoop({
    goal: "type",
    perceive: frameSource(states),
    decide: () => decisions[decisionIndex++],
    executor,
    cursorPosition: () => ({ x: 50, y: 50 }),
    limits: { maxSteps: 4 },
  });
  const result = await loop.run();
  assert.equal(result.status, "done");
  assert.equal(
    executor.executed.filter((action) => action === "type_text").length,
    2,
  );
});

test("a click_point cursor jump is not a takeover while a later jump after a key is", async () => {
  const states = ["s0", "s1", "s2", "s3"].map((id) => ({
    app: "Canvas",
    window_title: id,
    elements: [],
  }));
  let cursor = { x: 20, y: 20 };
  let keyExecutions = 0;
  const executor = createStubExecutor((decision) => {
    if (decision.action === "click_point") cursor = { x: 300, y: 200 };
    if (decision.action === "key") {
      keyExecutions += 1;
      if (keyExecutions === 1) cursor = { x: 360, y: 200 };
    }
  });
  const decisions = [
    { outcome: "act", action: "click_point", x: 300, y: 200 },
    { outcome: "act", action: "key", key: "right" },
    { outcome: "act", action: "key", key: "right" },
    { outcome: "stop", action: "stop" },
  ];
  let decisionIndex = 0;
  const loop = createControllerLoop({
    goal: "click then move",
    perceive: frameSource(states),
    decide: () => decisions[decisionIndex++],
    executor,
    cursorPosition: () => ({ ...cursor }),
    limits: { maxSteps: 5 },
  });
  const runPromise = loop.run();
  for (let i = 0; i < 200 && loop.result().status !== "paused"; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const paused = loop.result();
  assert.equal(paused.status, "paused");
  assert.equal(paused.reason, "user_takeover");
  assert.deepEqual(executor.executed, ["click_point", "key"]);
  loop.abort("test_done");
  const settled = await runPromise;
  assert.equal(settled.status, "stopped_by_owner");
});
