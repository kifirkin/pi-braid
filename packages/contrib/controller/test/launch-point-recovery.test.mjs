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
import { buildState } from "../perception/perception.mjs";
import { createLiveSession } from "../voice.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

test("focus_window app fallback never substitutes frontmost state.app for target window title", async () => {
  const state = {
    app: "Finder",
    window_title: "Desktop",
    windows: ["Safari"],
    elements: [{ id: "e1", role: "window", label: "Desktop" }],
    screen: { width: 1440, height: 900 },
  };
  const answers = makeAnswers({
    actionChoice: "focus_window",
    targetChoice: "none",
    safe: 0.3,
    extra: {
      window: {
        type: "choice",
        choice: "Safari",
        probabilities: { Safari: 0.97 },
      },
    },
  });
  const withoutResolver = createJevController({
    transport: scriptedTransport([{ answers }]),
    includeImage: false,
    resolveAppName: () => null,
  });
  const d1 = await withoutResolver({
    goal: "Focus Safari",
    state,
    frameSeq: 0,
  });
  assert.equal(d1.outcome, "confirm");
  assert.deepEqual(d1.proposed, {
    action: "focus_window",
    title: "Safari",
    app: "Safari",
  });

  const withResolver = createJevController({
    transport: scriptedTransport([{ answers }]),
    includeImage: false,
    resolveAppName: () => "Safari",
  });
  const d2 = await withResolver({ goal: "Focus Safari", state, frameSeq: 0 });
  assert.equal(d2.proposed.app, "Safari");
});

test("buildState over-cap compaction keeps labeled text and interactive controls ahead of sidebar wrappers in original order", () => {
  const axNodes = [];
  for (let i = 0; i < 30; i++) {
    const y = 80 + i * 26;
    axNodes.push({ role: "row", label: "", bbox: { x: 10, y, w: 260, h: 24 } });
    axNodes.push({
      role: "cell",
      label: `Sidebar box ${i}`,
      bbox: { x: 14, y, w: 240, h: 20 },
    });
    axNodes.push({
      role: "text",
      label: `Sidebar label ${i}`,
      value: `Sidebar label ${i}`,
      bbox: { x: 24, y: y + 2, w: 180, h: 16 },
    });
  }
  const messageLabels = [];
  for (let i = 0; i < 40; i++) {
    const label = `Sender ${i}`;
    const subject = `Subject ${i}`;
    messageLabels.push(label, subject);
    axNodes.push({
      role: "text",
      label,
      value: label,
      bbox: { x: 320, y: 130 + i * 80, w: 120, h: 18 },
    });
    axNodes.push({
      role: "text",
      label: subject,
      value: subject,
      bbox: { x: 320, y: 150 + i * 80, w: 200, h: 16 },
    });
  }
  const full = buildState({
    app: "Mail",
    windowTitle: "Inbox",
    width: 1440,
    height: 900,
    axNodes,
    caps: { maxElements: 200, maxLabelChars: 200, maxValueChars: 200 },
  });
  assert.equal(full.truncated, false);
  assert.equal(full.elements.length, axNodes.length);
  assert.equal(full.elements[0].role, "row");
  assert.equal(full.elements[0].label, "");

  const capped = buildState({
    app: "Mail",
    windowTitle: "Inbox",
    width: 1440,
    height: 900,
    axNodes,
    caps: { maxElements: 120, maxLabelChars: 200, maxValueChars: 200 },
  });
  assert.equal(capped.truncated, true);
  assert.equal(capped.elements.length, 120);
  const labels = capped.elements.map((e) => e.label);
  for (const label of messageLabels) {
    assert.ok(labels.includes(label), `missing informative label ${label}`);
  }
  // Unique message labels must appear in their original relative DFS order.
  const msgIndices = capped.elements
    .map((e) =>
      e.label.startsWith("Sender ") || e.label.startsWith("Subject ")
        ? messageLabels.indexOf(e.label)
        : null,
    )
    .filter((v) => v !== null);
  assert.deepEqual(
    msgIndices,
    messageLabels.map((_, index) => index),
  );
});

test("cursor takeover keeps run pending with truthful pause fields and resumes via session.resume or stops via abort", async () => {
  const baseCfg = validateConfig({}).config;
  const config = {
    ...baseCfg,
    live: {
      ...baseCfg.live,
      enabled: true,
      userTakeover: true,
      userTakeoverPx: 15,
      escStop: false,
    },
    loop: { ...baseCfg.loop, stepIntervalMs: 0, maxSteps: 200 },
  };

  async function runScenario({ resumeBeforeAbort }) {
    const root = mkdtempSync(join(tmpdir(), "takeover-test-"));
    let cursor = { x: 500, y: 400 };
    let seq = 0;
    const session = createLiveSession({
      goal: "takeover test",
      config,
      runsDir: join(root, "runs"),
      stateDir: join(root, "state"),
      maxSteps: 200,
      cursorPosition: async () => ({ ...cursor }),
      perceive: async () => {
        seq += 1;
        const st = {
          app: "Demo",
          elements: [{ id: "e1", role: "button", label: `tick ${seq}` }],
        };
        return { state: st, frame: { seq, state: st } };
      },
      decide: async () => {
        await new Promise((r) => setTimeout(r, 25));
        return { outcome: "act", action: "key", key: "tab" };
      },
      sender: () => ({ ok: true }),
      escMonitorFactory: null,
    });
    let settledResult = null;
    const settledWatch = session.settled.then((r) => {
      settledResult = r;
      return r;
    });
    try {
      const deadline = Date.now() + 4000;
      while (session.status().steps < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(
        session.status().steps >= 2,
        "loop started executing baseline steps",
      );

      cursor = { x: 560, y: 450 }; // 78px controlled pointer delta (> 15px userTakeoverPx)
      const pDeadline = Date.now() + 3000;
      while (!session.status().paused && Date.now() < pDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const pausedSnap = session.status();
      assert.equal(pausedSnap.paused, true, "takeover paused session");
      assert.equal(pausedSnap.status, "paused");
      assert.equal(pausedSnap.pauseReason, "user_takeover");
      assert.equal(pausedSnap.userTakeover, true);
      const stepsAtPause = pausedSnap.steps;
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(
        settledResult,
        null,
        "session.settled stays pending during takeover pause",
      );
      assert.equal(
        session.status().steps,
        stepsAtPause,
        "no steps execute while paused on takeover",
      );

      if (resumeBeforeAbort) {
        // Owner moves cursor again (e.g. returns pointer to its pre-takeover spot) while paused.
        cursor = { x: 500, y: 400 };
        session.resume();
        const rDeadline = Date.now() + 3000;
        while (
          (session.status().paused || session.status().steps <= stepsAtPause) &&
          Date.now() < rDeadline
        ) {
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.equal(
          session.status().paused,
          false,
          "session.resume unpaused takeover",
        );
        assert.ok(
          session.status().steps > stepsAtPause,
          "steps resumed after session.resume",
        );
        session.abort("test_done");
      } else {
        // Abort directly while paused (owner stop while cursor has control)
        session.abort("owner_stop_during_takeover");
      }
      const res = await Promise.race([
        settledWatch,
        new Promise((r) => setTimeout(() => r({ timeout: true }), 4000)),
      ]);
      assert.equal(
        res.timeout,
        undefined,
        "loop.run settled after abort without hanging in pause",
      );
      assert.equal(res.status, "stopped_by_owner");
    } finally {
      try {
        session.abort("test_cleanup");
      } catch {
        void 0;
      }
      try {
        await settledWatch;
      } catch {
        void 0;
      }
      rmSync(root, { recursive: true, force: true });
    }
  }

  await runScenario({ resumeBeforeAbort: true });
  await runScenario({ resumeBeforeAbort: false });
});

test("action criteria describe text fields for type_text and buttons for click_element", () => {
  const q = buildQuestions(buildGatewayState("compute", { elements: [] }));
  assert.match(q.action.criteria.type_text, /focused text field/);
  assert.match(q.action.criteria.click_element, /keypad buttons/);
  assert.doesNotMatch(
    q.action.criteria.click_element,
    /choose type_text for that/,
  );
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
