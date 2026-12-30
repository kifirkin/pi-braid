import test from "node:test";
import assert from "node:assert/strict";
import {
  PLANNER_ACTION_TYPES,
  validatePlannerAction,
} from "../planner-schema.mjs";
import {
  PLANNER_SYSTEM_PROMPT,
  buildPlannerUserContent,
} from "../planner-prompt.mjs";

const ELEMENTS = [
  {
    id: "e1",
    role: "AXButton",
    label: "Run",
    pressable: true,
    bbox: [10, 20, 60, 30],
  },
  {
    id: "e2",
    role: "AXTextField",
    label: "Input",
    pressable: false,
    bbox: [10, 60, 200, 24],
  },
];
const BOUNDS = { x: 0, y: 0, width: 1440, height: 900 };

test("schema: action list is exact and frozen", () => {
  assert.deepEqual(
    [...PLANNER_ACTION_TYPES],
    [
      "type_text",
      "key",
      "click_element",
      "click_point",
      "open_app",
      "launch_binary",
      "run_shell",
      "scroll",
      "focus_window",
      "wait",
      "sequence",
      "game_skill",
      "stop_game_skill",
      "ask",
      "done",
    ],
  );
  assert.equal(Object.isFrozen(PLANNER_ACTION_TYPES), true);
});

test("schema: non-objects return not_object", () => {
  for (const bad of [null, undefined, [], "key", 42]) {
    assert.deepEqual(validatePlannerAction(bad), {
      ok: false,
      reason: "not_object",
    });
  }
});

test("schema: unknown action rejected without throwing", () => {
  assert.equal(validatePlannerAction({ action: "destroy" }).ok, false);
});

test("schema: type_text preserves Cyrillic, spaces and case exactly", () => {
  const text = "  Привет, Мир! Калькулятор 437000  ";
  const res = validatePlannerAction({ action: "type_text", text });
  assert.equal(res.ok, true);
  assert.deepEqual(res.proposal, { action: "type_text", text });
});

test("schema: type_text rejects empty, blank, long and NUL strings", () => {
  for (const text of ["", "   ", "x".repeat(501), "ab\0cd"]) {
    assert.equal(
      validatePlannerAction({ action: "type_text", text }).ok,
      false,
    );
  }
  assert.equal(
    validatePlannerAction({ action: "type_text", text: "x".repeat(500) }).ok,
    true,
  );
});

test("schema: after_key accepts enter/tab/escape/none and rejects shift", () => {
  for (const afterKey of ["enter", "tab", "escape"]) {
    const res = validatePlannerAction({
      action: "type_text",
      text: "ok",
      after_key: afterKey,
    });
    assert.equal(res.proposal.afterKey, afterKey);
  }
  for (const empty of [undefined, null, "none"]) {
    const res = validatePlannerAction({
      action: "type_text",
      text: "ok",
      after_key: empty,
    });
    assert.equal("afterKey" in res.proposal, false);
  }
  assert.deepEqual(
    validatePlannerAction({
      action: "type_text",
      text: "ok",
      after_key: "shift",
    }),
    {
      ok: false,
      reason: "invalid_after_key",
    },
  );
  assert.equal(
    validatePlannerAction({ action: "type_text", text: "ok", afterKey: "tab" })
      .proposal.afterKey,
    "tab",
  );
});

test("schema: type_text optional target validates against elements when given", () => {
  const ok = validatePlannerAction(
    { action: "type_text", text: "hi", element_id: "e2" },
    { elements: ELEMENTS },
  );
  assert.equal(ok.proposal.target, "e2");
  const bad = validatePlannerAction(
    { action: "type_text", text: "hi", element_id: "ghost" },
    { elements: ELEMENTS },
  );
  assert.deepEqual(bad, { ok: false, reason: "planner_unknown_element" });
  const noList = validatePlannerAction({
    action: "type_text",
    text: "hi",
    target: "e99",
  });
  assert.equal(noList.proposal.target, "e99");
});

test("schema: key aliases and canonical chord modifier order", () => {
  const cases = [
    ["return", "enter"],
    ["esc", "escape"],
    ["page_up", "pageup"],
    ["page_down", "pagedown"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(
      validatePlannerAction({ action: "key", key: input }).proposal.key,
      expected,
    );
  }
  const chord = validatePlannerAction({
    action: "key",
    key: "S",
    modifiers: ["shift", "option", "control", "command", "cmd"],
  });
  assert.deepEqual(chord.proposal, {
    action: "key",
    key: "cmd+ctrl+alt+shift+s",
    holdMs: 30,
  });
  const single = validatePlannerAction({
    action: "key",
    key: "k",
    modifier: "ctrl",
  });
  assert.equal(single.proposal.key, "ctrl+k");
});

test("schema: key allowlist and modifier validation reject invalid tokens", () => {
  for (const key of ["f13", "cmd", "none", "", "ab"]) {
    assert.deepEqual(validatePlannerAction({ action: "key", key }), {
      ok: false,
      reason: "invalid_key",
    });
  }
  assert.equal(
    validatePlannerAction({ action: "key", key: "a", modifiers: ["win"] }).ok,
    false,
  );
});

test("schema: holdMs defaults and clamps to 5..3000", () => {
  assert.equal(
    validatePlannerAction({ action: "key", key: "up" }).proposal.holdMs,
    120,
  );
  assert.equal(
    validatePlannerAction({ action: "key", key: "a" }).proposal.holdMs,
    30,
  );
  assert.equal(
    validatePlannerAction({ action: "key", key: "a", hold_ms: 1 }).proposal
      .holdMs,
    5,
  );
  assert.equal(
    validatePlannerAction({ action: "key", key: "a", holdMs: 9000 }).proposal
      .holdMs,
    3000,
  );
  assert.equal(
    validatePlannerAction({ action: "key", key: "a", hold_ms: "50" }).ok,
    false,
  );
});

test("schema: click_element matches id and never converts unknown to point", () => {
  const ok = validatePlannerAction(
    { action: "click_element", element_id: "e1" },
    { elements: ELEMENTS },
  );
  assert.deepEqual(ok.proposal, { action: "click_element", target: "e1" });
  assert.equal(
    validatePlannerAction({ action: "click_element" }, { elements: ELEMENTS })
      .reason,
    "element_id_required",
  );
  const unknown = validatePlannerAction(
    { action: "click_element", element_id: "e999", x: 5, y: 5 },
    { elements: ELEMENTS, bounds: BOUNDS },
  );
  assert.deepEqual(unknown, { ok: false, reason: "planner_unknown_element" });
});

test("schema: screen_state.elements and captureBounds aliases work", () => {
  const res = validatePlannerAction(
    { action: "click_point", x: 500, y: 500 },
    {
      screen_state: { elements: ELEMENTS },
      captureBounds: { x: 10, y: 20, width: 1000, height: 500 },
    },
  );
  assert.deepEqual(res.proposal, { action: "click_point", x: 510, y: 270 });
  const el = validatePlannerAction(
    { action: "click_element", element_id: "e1" },
    { screen_state: { elements: ELEMENTS } },
  );
  assert.equal(el.ok, true);
});

test("schema: click_point clamps inside inner 2pt margin", () => {
  const res = validatePlannerAction(
    { action: "click_point", x: 0, y: 1000 },
    { bounds: { x: -100, y: 50, width: 200, height: 100 } },
  );
  assert.deepEqual(res.proposal, { action: "click_point", x: -98, y: 148 });
});

test("schema: Retina bbox center and interior round-trip within 1 point", () => {
  const bounds = { x: 120, y: 80, width: 2560, height: 1440 };
  const bbox = [100, 200, 80, 40];
  for (const [fx, fy] of [
    [0.5, 0.5],
    [0.1, 0.2],
    [0.9, 0.8],
    [0.25, 0.75],
  ]) {
    const pxTarget = bounds.x + bbox[0] + bbox[2] * fx;
    const pyTarget = bounds.y + bbox[1] + bbox[3] * fy;
    const nx = Math.round(((pxTarget - bounds.x) / bounds.width) * 1000);
    const ny = Math.round(((pyTarget - bounds.y) / bounds.height) * 1000);
    const res = validatePlannerAction(
      { action: "click_point", x: nx, y: ny },
      { bounds },
    );
    assert.equal(res.ok, true);
    assert.ok(Math.abs(res.proposal.x - pxTarget) <= 1);
    assert.ok(Math.abs(res.proposal.y - pyTarget) <= 1);
    assert.ok(
      res.proposal.x >= bounds.x + bbox[0] - 1 &&
        res.proposal.x <= bounds.x + bbox[0] + bbox[2] + 1,
    );
  }
});

test("schema: click_point maps negative-origin window bounds", () => {
  const bounds = { x: -1920, y: 50, width: 1280, height: 800 };
  const res = validatePlannerAction(
    { action: "click_point", x: 500, y: 250 },
    { bounds },
  );
  assert.deepEqual(res.proposal, { action: "click_point", x: -1280, y: 250 });
});

test("schema: click_point rejects zero-width bounds and out-of-range coords", () => {
  for (const bounds of [
    { ...BOUNDS, width: 0 },
    { ...BOUNDS, height: 4 },
    { x: 0, y: 0, width: NaN, height: 10 },
  ]) {
    assert.equal(
      validatePlannerAction({ action: "click_point", x: 10, y: 10 }, { bounds })
        .ok,
      false,
    );
  }
  for (const [x, y] of [
    [-1, 0],
    [0, 1001],
    [NaN, 0],
    ["5", 5],
  ]) {
    assert.equal(
      validatePlannerAction({ action: "click_point", x, y }, { bounds: BOUNDS })
        .ok,
      false,
    );
  }
});

test("schema: open_app uses name or app fallback with length bound", () => {
  assert.deepEqual(
    validatePlannerAction({ action: "open_app", name: " Calculator " })
      .proposal,
    {
      action: "open_app",
      name: "Calculator",
    },
  );
  assert.equal(
    validatePlannerAction({ action: "open_app", app: "Finder" }).proposal.name,
    "Finder",
  );
  assert.equal(
    validatePlannerAction({ action: "open_app", name: "a".repeat(81) }).ok,
    false,
  );
});

test("schema: launch_binary bounds and requiresConfirmation flag", () => {
  const ok = validatePlannerAction({
    action: "launch_binary",
    binary: "dosbox-x",
    args: ["-conf", "/tmp/a b.conf"],
  });
  assert.deepEqual(ok.proposal, {
    action: "launch_binary",
    binary: "dosbox-x",
    args: ["-conf", "/tmp/a b.conf"],
    requiresConfirmation: true,
  });
  const noArgs = validatePlannerAction({
    action: "launch_binary",
    binary: "tool",
    cwd: "/tmp",
  });
  assert.deepEqual(noArgs.proposal.args, []);
  assert.equal(noArgs.proposal.cwd, "/tmp");
  assert.equal(noArgs.proposal.requiresConfirmation, true);
  for (const bad of [
    { binary: "" },
    { binary: "ba\nsh" },
    { binary: "x", args: Array.from({ length: 33 }, () => "a") },
    { binary: "x", args: ["a\0b"] },
    { binary: "x", args: ["a".repeat(1001)] },
    { binary: "x", args: "ls" },
  ]) {
    assert.equal(
      validatePlannerAction({ action: "launch_binary", ...bad }).ok,
      false,
    );
  }
});

test("schema: run_shell forces confirmation and rejects NUL or >1000 chars", () => {
  const ok = validatePlannerAction({
    action: "run_shell",
    command: " ls | head ",
  });
  assert.deepEqual(ok.proposal, {
    action: "run_shell",
    command: "ls | head",
    requiresConfirmation: true,
  });
  assert.equal(
    validatePlannerAction({ action: "run_shell", command: "a\0b" }).ok,
    false,
  );
  assert.equal(
    validatePlannerAction({ action: "run_shell", command: "a".repeat(1001) })
      .ok,
    false,
  );
});

test("schema: scroll clamps to -10..10 and rejects zero pulse", () => {
  assert.deepEqual(
    validatePlannerAction({ action: "scroll", dx: 25, dy: -4.2 }).proposal,
    {
      action: "scroll",
      dx: 10,
      dy: -4,
    },
  );
  assert.deepEqual(validatePlannerAction({ action: "scroll", dx: 0, dy: 0 }), {
    ok: false,
    reason: "scroll_zero",
  });
  assert.equal(
    validatePlannerAction({ action: "scroll", dx: NaN, dy: 1 }).ok,
    false,
  );
});

test("schema: focus_window normalizes title/name and optional app", () => {
  assert.deepEqual(
    validatePlannerAction({
      action: "focus_window",
      name: " DOSBox ",
      app: "dosbox-x",
    }).proposal,
    {
      action: "focus_window",
      title: "DOSBox",
      app: "dosbox-x",
    },
  );
  assert.equal(
    validatePlannerAction({ action: "focus_window", title: "x".repeat(121) })
      .ok,
    false,
  );
});

test("schema: wait clamps to 100..5000 into delayMs", () => {
  assert.deepEqual(validatePlannerAction({ action: "wait", ms: 5 }).proposal, {
    action: "wait",
    delayMs: 100,
  });
  assert.deepEqual(
    validatePlannerAction({ action: "wait", ms: 9999 }).proposal,
    { action: "wait", delayMs: 5000 },
  );
  assert.equal(
    validatePlannerAction({ action: "wait", ms: Infinity }).ok,
    false,
  );
});

test("schema: sequence normalizes shared key/text rules and duration formula", () => {
  const res = validatePlannerAction({
    action: "sequence",
    steps: [
      { kind: "key", key: "right", hold_ms: 350 },
      { kind: "type_text", text: "Привет", after_key: "enter" },
      { kind: "wait", ms: 5 },
    ],
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.proposal.steps, [
    { kind: "key", key: "right", holdMs: 350 },
    { kind: "type_text", text: "Привет", afterKey: "enter" },
    { kind: "wait", ms: 20 },
  ]);
  assert.equal(res.proposal.estimatedDurationMs, 370 + 120 + 40);
});

test("schema: sequence forbids shell, binary, click and open actions", () => {
  for (const item of [
    { kind: "run_shell", command: "ls" },
    { kind: "launch_binary", binary: "x" },
    { kind: "click_point", x: 10, y: 10 },
    { kind: "open_app", name: "Finder" },
    { kind: "click_element", element_id: "e1" },
  ]) {
    assert.deepEqual(
      validatePlannerAction({ action: "sequence", steps: [item] }),
      {
        ok: false,
        reason: "sequence_forbidden_step",
      },
    );
  }
});

test("schema: sequence rejects too many steps and over-budget duration without truncation", () => {
  const many = Array.from({ length: 13 }, () => ({ kind: "wait", ms: 20 }));
  assert.equal(
    validatePlannerAction({ action: "sequence", steps: many }).ok,
    false,
  );
  const long = [
    { kind: "key", key: "up", hold_ms: 2000 },
    { kind: "key", key: "down", hold_ms: 2000 },
  ];
  assert.deepEqual(validatePlannerAction({ action: "sequence", steps: long }), {
    ok: false,
    reason: "sequence_too_long",
  });
  assert.equal(
    validatePlannerAction(
      { action: "sequence", steps: [{ kind: "wait", ms: 300 }] },
      { maxSequenceDurationMs: 100 },
    ).reason,
    "sequence_too_long",
  );
  assert.equal(
    validatePlannerAction({
      action: "sequence",
      steps: [{ kind: "type_text", text: "a", after_key: "shift" }],
    }).reason,
    "invalid_after_key",
  );
});

test("schema: ask bounds and trimming", () => {
  assert.deepEqual(
    validatePlannerAction({ action: "ask", question: "  Какой файл?  " })
      .proposal,
    {
      action: "ask",
      question: "Какой файл?",
    },
  );
  assert.equal(
    validatePlannerAction({ action: "ask", question: "ab" }).ok,
    false,
  );
  assert.equal(
    validatePlannerAction({ action: "ask", question: "a".repeat(401) }).ok,
    false,
  );
});

test("schema: done requires evidence and enforces bounds", () => {
  assert.deepEqual(
    validatePlannerAction({ action: "done", answer: "Результат 380" }),
    {
      ok: false,
      reason: "evidence_required",
    },
  );
  assert.deepEqual(
    validatePlannerAction({
      action: "done",
      answer: " 380 ",
      evidence: "  Поле результата: 380  ",
    }).proposal,
    {
      action: "done",
      answer: "380",
      evidence: "Поле результата: 380",
    },
  );
  assert.equal(
    validatePlannerAction({ action: "done", answer: "ok", evidence: "ab" }).ok,
    false,
  );
  assert.equal(
    validatePlannerAction({ action: "done", answer: "", evidence: "abc" }).ok,
    false,
  );
});

test("schema: reason truncated to 200 and context screen_state elements work", () => {
  const res = validatePlannerAction(
    { action: "click_element", target: "e1", reason: "r".repeat(250) },
    { screen_state: { elements: ELEMENTS } },
  );
  assert.equal(res.proposal.reason.length, 200);
  assert.equal(res.proposal.target, "e1");
});

test("schema: hostile throwing getters never escape validatePlannerAction", () => {
  const evil = { action: "type_text" };
  Object.defineProperty(evil, "text", {
    get() {
      throw new Error("boom");
    },
  });
  assert.equal(validatePlannerAction(evil).ok, false);
});

test("prompt: user content normalizes screen_state, bidi and value omission", () => {
  const content = buildPlannerUserContent({
    goal: "Открыть Калькулятор",
    state: {
      screen_state: {
        app: "Calculator",
        window_title: "Calc",
        focused: { id: "e1" },
        elements: [
          {
            id: "e1",
            role: "AXButton",
            label: "A\u202eb",
            value: "Ab",
            pressable: true,
            bbox: [1.4, 2.6, 3.2, 4],
          },
          {
            id: "e2",
            role: "AXStaticText",
            label: "x".repeat(100),
            value: "y".repeat(80),
            pressable: false,
          },
          { label: "no id" },
        ],
      },
    },
    imageDataUrl: "data:image/png;base64,AAA",
  });
  assert.equal(content.length, 2);
  assert.equal(content[1].image_url.url, "data:image/png;base64,AAA");
  const payload = JSON.parse(content[0].text);
  assert.equal(payload.app, "Calculator");
  assert.equal(payload.window_title, "Calc");
  assert.equal(payload.elements.length, 2);
  assert.equal(payload.elements[0].label, "Ab");
  assert.equal("value" in payload.elements[0], false);
  assert.deepEqual(payload.elements[0].bbox, [1, 3, 3, 4]);
  assert.equal(payload.elements[1].label.length, 80);
  assert.equal(payload.elements[1].value.length, 60);
});

test("prompt: element cap 60 and total JSON under 30KB with 500 elements", () => {
  const elements = Array.from({ length: 500 }, (_, i) => ({
    id: `e${i}`,
    role: "AXButton",
    label: `Кнопка ${i} ${"длинная подпись ".repeat(5)}`,
    value: "значение ".repeat(12),
    pressable: true,
    bbox: [i, i + 1, 40, 20],
  }));
  const recentActions = Array.from({ length: 20 }, (_, i) => ({
    action: "type_text",
    target: `t${i}`,
    ok: i % 2 === 0,
    reason: "r".repeat(400),
    observed: "o".repeat(400),
    base64: "B".repeat(50000),
    extra: { huge: true },
  }));
  const content = buildPlannerUserContent({
    goal: "test",
    state: { elements },
    recentActions,
    maxPromptElements: 60,
    maxRecentActions: 5,
  });
  assert.ok(
    content[0].text.length < 30000,
    `prompt text ${content[0].text.length}`,
  );
  const payload = JSON.parse(content[0].text);
  assert.equal(payload.elements.length, 60);
  assert.equal(payload.elements[0].id, "e0");
  assert.equal(payload.elements[59].id, "e59");
  assert.equal(payload.total_elements, 500);
  assert.equal(payload.elements_truncated, true);
  assert.equal(payload.recent_actions.length, 5);
  assert.equal(payload.recent_actions[0].reason.length, 160);
  assert.equal("base64" in payload.recent_actions[0], false);
  assert.equal("extra" in payload.recent_actions[0], false);
});

test("prompt: maxPromptElements <= 0 intentionally returns no elements", () => {
  for (const cap of [0, -5]) {
    const content = buildPlannerUserContent({
      goal: "g",
      state: { elements: [{ id: "e1" }] },
      maxPromptElements: cap,
    });
    const payload = JSON.parse(content[0].text);
    assert.deepEqual(payload.elements, []);
    assert.equal(payload.elements_truncated, true);
  }
});

test("prompt: host_tools, notes slices, bare base64 and no-image forms", () => {
  const content = buildPlannerUserContent({
    goal: "g",
    state: {},
    hostTools: [
      {
        token: "python3",
        path: "/usr/local/bin/python3",
        bin: "python3",
        extra: 1,
      },
      { token: "node", path: "/x".repeat(200) },
      "dosbox-x",
      { token: "t4" },
      { token: "t5" },
    ],
    ownerNotes: "n".repeat(700),
    recoveryHint: "h".repeat(400),
    recentActions: [{ action: "key" }, { action: "key" }],
    maxRecentActions: 0,
    imageDataUrl: "rawbase64==",
  });
  assert.equal(content[1].image_url.url, "data:image/jpeg;base64,rawbase64==");
  const payload = JSON.parse(content[0].text);
  assert.equal(payload.host_tools.length, 4);
  assert.equal("extra" in payload.host_tools[0], false);
  assert.ok(payload.host_tools[1].path.length <= 120);
  assert.equal(payload.owner_notes.length, 600);
  assert.equal(payload.recovery_hint.length, 300);
  assert.deepEqual(payload.recent_actions, []);
  const textOnly = buildPlannerUserContent({ goal: "g" });
  assert.equal(textOnly.length, 1);
  assert.equal(textOnly[0].type, "text");
});

test("prompt: system prompt dense, bounded and free of em dashes", () => {
  const words = PLANNER_SYSTEM_PROMPT.split(/\s+/).length;
  assert.ok(words >= 350 && words <= 550, `word count ${words}`);
  assert.equal(PLANNER_SYSTEM_PROMPT.includes("\u2014"), false);
  for (const action of PLANNER_ACTION_TYPES) {
    assert.ok(PLANNER_SYSTEM_PROMPT.includes(`"${action}"`), action);
  }
});

test("prompt: recent_actions preserve action kind, label and typed text from loop records", () => {
  const content = buildPlannerUserContent({
    goal: "Start Dune II",
    state: { app: "dosbox-x", elements: ELEMENTS },
    recentActions: [
      { kind: "type_text", text: "cd DUNE2", target: "e1", status: "executed" },
      {
        kind: "key",
        key: "x",
        label: undefined,
        chord: "enter",
        status: "executed",
        verified: true,
      },
      {
        kind: "click_element",
        target: "e2",
        label: "0",
        status: "failed",
        verified: false,
        reason: "no_change",
      },
    ],
    maxRecentActions: 5,
  });
  const payload = JSON.parse(content[0].text);
  assert.deepEqual(payload.recent_actions[0], {
    action: "type_text",
    target: "e1",
    text: "cd DUNE2",
    status: "executed",
  });
  assert.equal(payload.recent_actions[1].action, "key");
  assert.equal(payload.recent_actions[1].chord, "enter");
  assert.equal(payload.recent_actions[2].label, "0");
  assert.equal(payload.recent_actions[2].verified, false);
});
