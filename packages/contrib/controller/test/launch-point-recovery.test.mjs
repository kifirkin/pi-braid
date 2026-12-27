import test from "node:test";
import assert from "node:assert/strict";

import { discoverHostTools } from "../host-tools.mjs";
import { resolveMacAppName } from "../tools.mjs";
import {
  createJevController,
  buildGatewayState,
  buildQuestions,
} from "../controller.mjs";
import { createExecutor } from "../executor.mjs";
import { createControllerLoop } from "../loop.mjs";
import { createStringHelper } from "../string-helper.mjs";
import { validateConfig } from "../config.mjs";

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

function scriptedTransport(results) {
  const calls = [];
  const transport = (request) => {
    calls.push(request);
    return results[Math.min(calls.length - 1, results.length - 1)];
  };
  transport.calls = calls;
  return transport;
}

test("discoverHostTools resolves one unique suffix executable when exact token binary is absent", () => {
  const files = { "/bin1": ["toolx-pro", "other"], "/bin2": ["toolx-pro"] };
  const tools = discoverHostTools("launch toolx", {
    pathEnv: "/bin1:/bin2",
    appResolver: () => null,
    listDir: (dir) => files[dir] ?? [],
    fsCheck: (p) => p === "/bin1/toolx-pro" || p === "/bin2/toolx-pro",
  });
  assert.deepEqual(tools, [
    { token: "toolx", kind: "cli", path: "/bin1/toolx-pro" },
  ]);
});

test("discoverHostTools skips ambiguous suffix executables and non-separator lookalikes", () => {
  const ambiguous = discoverHostTools("launch toolx", {
    pathEnv: "/bin1",
    appResolver: () => null,
    listDir: () => ["toolx-alpha", "toolx-beta"],
    fsCheck: (p) => p !== "/bin1/toolx",
  });
  assert.deepEqual(ambiguous, []);

  const lookalike = discoverHostTools("launch toolx", {
    pathEnv: "/bin1",
    appResolver: () => null,
    listDir: () => ["toolxbox"],
    fsCheck: (p) => p === "/bin1/toolxbox",
  });
  assert.deepEqual(lookalike, []);
});

test("discoverHostTools prefers exact executable over suffix matches and finds real CLI binary", () => {
  const exact = discoverHostTools("launch toolx", {
    pathEnv: "/bin1",
    appResolver: () => null,
    listDir: () => ["toolx-next"],
    fsCheck: (p) => p === "/bin1/toolx" || p === "/bin1/toolx-next",
  });
  assert.deepEqual(exact, [
    { token: "toolx", kind: "cli", path: "/bin1/toolx" },
  ]);

  const cliGoal = discoverHostTools("play toolx game", {
    pathEnv: "/opt/emu",
    appResolver: () => null,
    listDir: () => ["toolx-x"],
    fsCheck: (p) => p === "/opt/emu/toolx-x",
  });
  assert.deepEqual(cliGoal, [
    { token: "toolx", kind: "cli", path: "/opt/emu/toolx-x" },
  ]);
});

test("resolveMacAppName maps Russian app and category words to installed candidates", () => {
  const candidates = ["Calculator", "Mail", "Safari", "System Settings"];
  assert.equal(resolveMacAppName("Калькулятор", { candidates }), "Calculator");
  assert.equal(resolveMacAppName("Почта", { candidates }), "Mail");
  assert.equal(
    resolveMacAppName("Настройки", { candidates }),
    "System Settings",
  );
  assert.equal(resolveMacAppName("браузер", { candidates }), "Safari");
});

test("controller open_app name miss re-perceives with one-shot recovery hint into next goal text", () => {
  const transport = scriptedTransport([
    {
      answers: makeAnswers({ actionChoice: "open_app", targetChoice: "none" }),
    },
    {
      answers: makeAnswers({
        actionChoice: "key",
        targetChoice: "none",
        extra: { key: "enter" },
      }),
    },
    {
      answers: makeAnswers({
        actionChoice: "key",
        targetChoice: "none",
        extra: { key: "enter" },
      }),
    },
  ]);
  const controller = createJevController({
    transport,
    resolveAppName: () => null,
  });
  const state = { app: "Finder", window_title: "Desktop", elements: [] };

  const first = controller({
    goal: "play unknowncli game",
    state,
    frameSeq: 0,
  });
  assert.equal(first.outcome, "re-perceive");
  assert.equal(first.reason, "open_app_name_missing");

  const second = controller({
    goal: "play unknowncli game",
    state,
    frameSeq: 1,
  });
  assert.equal(second.action, "key");
  assert.match(transport.calls[1].state.goal_text, /run_shell/);
  assert.match(transport.calls[1].state.goal_text, /host_tools/);

  controller({ goal: "play unknowncli game", state, frameSeq: 2 });
  assert.doesNotMatch(transport.calls[2].state.goal_text, /Last open_app/);
});

test("click_element unresolved target re-perceives on rich AX screens but keeps point fallback on sparse screens", () => {
  const richElements = Array.from({ length: 10 }, (_, i) => ({
    id: `e${i + 1}`,
    role: "button",
    label: String(i),
  }));
  const richTransport = scriptedTransport([
    {
      answers: makeAnswers({
        actionChoice: "click_element",
        targetChoice: "none",
        extra: { point_x: { choice: "0" }, point_y: { choice: "0" } },
      }),
    },
  ]);
  const rich = createJevController({
    transport: richTransport,
    includeHostTools: false,
  })({
    goal: "click button",
    state: {
      app: "Calculator",
      window_title: "Calculator",
      screen: { width: 1440, height: 900 },
      elements: richElements,
    },
    frameSeq: 0,
  });
  assert.equal(rich.outcome, "re-perceive");
  assert.equal(rich.action, "read_screen");
  assert.equal(rich.reason, "no_resolvable_target");

  const sparseTransport = scriptedTransport([
    {
      answers: makeAnswers({
        actionChoice: "click_element",
        targetChoice: "none",
        extra: { point_x: { choice: "0" }, point_y: { choice: "0" } },
      }),
    },
  ]);
  const sparse = createJevController({
    transport: sparseTransport,
    includeHostTools: false,
  })({
    goal: "click canvas",
    state: {
      app: "Canvas",
      window_title: "Draw",
      screen: { width: 1440, height: 900 },
      elements: [],
    },
    frameSeq: 0,
  });
  assert.equal(sparse.outcome, "act");
  assert.equal(sparse.action, "click_point");
  assert.equal(sparse.fallbackFrom, "click_element");
  assert.equal(sparse.x, 45);
  assert.equal(sparse.y, 45);
});

test("window-scoped click_point maps grid cells using window bounds size not screen size", () => {
  const transport = scriptedTransport([
    {
      answers: makeAnswers({
        actionChoice: "click_point",
        targetChoice: "none",
        extra: { point_x: { choice: "0" }, point_y: { choice: "0" } },
      }),
    },
  ]);
  const decision = createJevController({ transport, includeHostTools: false })({
    goal: "click window cell",
    state: {
      app: "Demo",
      captureScope: "window",
      windowBounds: { x: 400, y: 200, w: 200, h: 300 },
      screen: { width: 1440, height: 900 },
      elements: [],
    },
    frameSeq: 0,
  });
  assert.equal(decision.action, "click_point");
  assert.equal(decision.x, 406);
  assert.equal(decision.y, 215);
});

test("focus_window carries app name from decision into executor sender params", async () => {
  const sent = [];
  const executor = createExecutor({
    sender: (intent) => {
      sent.push(intent);
      return { ok: true };
    },
  });
  const result = await executor.execute({
    decision: {
      outcome: "act",
      action: "focus_window",
      title: "Calculator",
      app: "Calculator",
    },
    frame: {
      seq: 1,
      state: { app: "Finder", window_title: "Desktop", elements: [] },
    },
  });
  assert.equal(result.refused, false);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].params.app, "Calculator");
});

test("loop stops A-B-A-B alternation over an unchanged screen as no_progress before maxSteps", async () => {
  let seq = 0;
  const state = {
    app: "Demo",
    window_title: "Main",
    focused: null,
    elements: [{ id: "e1", role: "button", label: "Go" }],
  };
  const perceive = () => ({ state, frame: { seq: seq++ } });
  let calls = 0;
  const decide = (input) => {
    const turn = calls++;
    return {
      outcome: "act",
      action: "open_app",
      name: turn % 2 === 0 ? "AlphaApp" : "BetaApp",
      frameSeq: input.frame.seq,
    };
  };
  const executor = {
    async execute() {
      return {
        ok: true,
        status: "executed",
        kind: "open_app",
        params: { name: "x" },
      };
    },
    async verifyEffect() {
      return { verified: false, reason: "no_change" };
    },
  };
  const loop = createControllerLoop({
    goal: "launch app",
    perceive,
    decide,
    executor,
    limits: { maxSteps: 40, maxConsecutiveRefusals: 4 },
  });
  const result = await loop.run();
  assert.equal(result.status, "needs_owner");
  assert.equal(result.reason, "no_progress");
  assert.ok(calls <= 5, `expected stop by cycle 4, got ${calls} decisions`);
});

test("loop passes refusal reason in recentActions and decision coordinates in audit", async () => {
  let seq = 0;
  const auditEntries = [];
  const decideInputs = [];
  const perceive = () => ({
    state: {
      app: "Demo",
      window_title: "Main",
      elements: [{ id: "e1", role: "button", label: "B" }],
    },
    frame: { seq: seq++ },
  });
  const decide = (input) => {
    decideInputs.push(input);
    if (decideInputs.length === 1) {
      return {
        outcome: "act",
        action: "click_point",
        x: 123,
        y: 234,
        frameSeq: input.frame.seq,
      };
    }
    return {
      outcome: "stop",
      action: "stop",
      reason: "done",
      frameSeq: input.frame.seq,
    };
  };
  const executor = {
    async execute() {
      return {
        ok: false,
        refused: true,
        status: "refused",
        reason: "custom_refusal",
        kind: "click_point",
        params: { x: 123, y: 234 },
      };
    },
    async verifyEffect() {
      return { verified: true };
    },
  };
  const loop = createControllerLoop({
    goal: "click",
    perceive,
    decide,
    executor,
    audit: { append: (entry) => auditEntries.push(entry) },
    limits: { maxSteps: 5, maxConsecutiveRefusals: 10 },
  });
  await loop.run();
  assert.equal(decideInputs[1].state.recentActions[0].reason, "custom_refusal");
  const dec = auditEntries.find(
    (e) => e.type === "decision" && e.action === "click_point",
  );
  assert.ok(dec, "expected decision audit entry");
  assert.equal(dec.x, 123);
  assert.equal(dec.y, 234);
});

test("buildGatewayState strips bidi marks and normalizes NBSP in labels and values", () => {
  const gw = buildGatewayState("calc", {
    app: "Calculator",
    elements: [
      {
        id: "e9",
        role: "text",
        label: "\u200e437\u00a0000\u200f",
        value: "\u200e437\u00a0000\u200e",
      },
    ],
  });
  assert.equal(gw.screen_state.elements[0].value, "437 000");
  assert.equal(gw.screen_state.elements[0].label, "437 000");
});

test("loop.stepIntervalMs defaults to 150 and validates range and zero disable", () => {
  const base = validateConfig({});
  assert.equal(base.config.loop.stepIntervalMs, 150);
  const zero = validateConfig({ loop: { stepIntervalMs: 0 } });
  assert.equal(zero.config.loop.stepIntervalMs, 0);
  assert.throws(
    () => validateConfig({ loop: { stepIntervalMs: -1 } }),
    /stepIntervalMs/,
  );
  assert.throws(
    () => validateConfig({ loop: { stepIntervalMs: 1.5 } }),
    /stepIntervalMs/,
  );
});

test("action criteria steer multi-character entry to type_text and warn click_element off digit-by-digit", () => {
  const q = buildQuestions(buildGatewayState("compute", { elements: [] }));
  assert.match(
    q.action.criteria.type_text,
    /even when no text field is focused/,
  );
  assert.match(q.action.criteria.click_element, /choose type_text for that/);
});

test("string helper shellCommand prompt includes last shell stdout tail, refusal reason and host tools", async () => {
  const requests = [];
  const helper = createStringHelper({
    chat: async (request) => {
      requests.push(request);
      return { content: '{"command":"echo ok"}' };
    },
    resolveKey: () => "k",
    env: {},
    timeoutMs: 500,
  });
  const command = await helper.shellCommand({
    goal: "launch game",
    state: {
      app: "Terminal",
      lastShellResult: { stdout: `head\n${"a".repeat(700)}\nFOUND_ENTRY` },
      recentActions: [
        {
          kind: "open_app",
          status: "refused",
          reason: "app_not_found",
          name: "foo",
        },
      ],
    },
    hostTools: [{ kind: "cli", path: "/usr/local/bin/emu-x" }],
  });
  assert.equal(command, "echo ok");
  const user = requests[0].messages[1].content;
  assert.match(user, /Last shell stdout \(tail\):/);
  assert.match(user, /FOUND_ENTRY/);
  assert.match(user, /app_not_found/);
  assert.match(user, /\/usr\/local\/bin\/emu-x/);
});
