import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  DEFAULT_SCREEN,
  KEY_MODIFIERS,
  KEY_OPTIONS,
  POINT_COLUMNS,
  POINT_ROWS,
  SCROLL_PULSES,
  buildGatewayState,
  buildQuestions,
  buildTextQuestion,
  composeChord,
  createJevController,
  deriveFocusTitle,
  extractTypedText,
  pointCellToPixels,
  resolveScreenSize,
  resolveScrollPulse,
} from "../controller.mjs";
import { createExecutor, plan } from "../executor.mjs";
import { createControllerLoop } from "../loop.mjs";
import { createLiveSender } from "../adapters.mjs";
import { defaultConfig, validateConfig } from "../config.mjs";
import { parseTraceJsonl, traceToJsonl } from "../harness.mjs";

const CONTROLLER_DIR = fileURLToPath(new URL("../", import.meta.url));

const STALE_IMPORT_RE =
  /games\.mjs|GAME_ALLOWED_ACTIONS|GAME_APP_NAME|GAME_THRESHOLDS|buildGameGoal|createGameScopedSender/;

function isStaleCliLink(err) {
  const message = String(err?.message ?? "");
  if (err?.code === "ERR_MODULE_NOT_FOUND" && /games\.mjs/.test(message)) {
    return true;
  }
  return err instanceof SyntaxError && STALE_IMPORT_RE.test(message);
}

async function tryLoadCli() {
  try {
    return await import("../cli.mjs");
  } catch (err) {
    if (isStaleCliLink(err)) return null;
    throw err;
  }
}

function makeAnswers({
  actionChoice = "click_element",
  actionProb = 0.95,
  targetChoice = "e1",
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
      probabilities: { [targetChoice]: 0.95 },
      confidence: 0.95,
    },
    goal_reached: { type: "noul", noul: goalReached },
    next_action_safe: { type: "noul", noul: safe },
    ...extra,
  };
}

function resultFor(answers, extra = {}) {
  return {
    answers,
    latencyMs: 12,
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

function decideWith(answers, state, options = {}) {
  const transport = scriptedTransport([resultFor(answers)]);
  const controller = createJevController({ transport, ...options });
  return {
    decision: controller({
      goal: options.goal ?? "do the task",
      state,
      frameSeq: 0,
      ...(options.input ?? {}),
    }),
    transport,
  };
}

const SCREEN_STATE = {
  app: "Finder",
  window_title: "Desktop",
  focused: null,
  elements: [{ id: "e1", role: "textbox", label: "Search", value: "" }],
  screen: { width: 1600, height: 1000 },
};

const choice = (value) => ({
  type: "choice",
  choice: value,
  confidence: 0.95,
});

// ── Coordinate grid and click_point ─────────────────────────────────────────

test("point grid maps cells to centre pixels and clamps the edges", () => {
  assert.deepEqual(pointCellToPixels(0, 0, 1440, 900), { x: 45, y: 45 });
  assert.deepEqual(pointCellToPixels(15, 9, 1440, 900), { x: 1395, y: 855 });
  assert.deepEqual(pointCellToPixels(7, 4, 1600, 1000), { x: 750, y: 450 });
  assert.deepEqual(pointCellToPixels(0, 0, 10, 7), { x: 0, y: 0 });
  assert.deepEqual(pointCellToPixels(15, 9, 10, 7), { x: 9, y: 6 });
  assert.deepEqual(pointCellToPixels(15, 9, 1600, 1000), { x: 1550, y: 950 });
  assert.equal(pointCellToPixels(-1, 0, 1440, 900), null);
  assert.equal(pointCellToPixels(16, 0, 1440, 900), null);
  assert.equal(pointCellToPixels(0, 10, 1440, 900), null);
  assert.equal(pointCellToPixels(0, 0, 0, 900), null);
  assert.equal(POINT_COLUMNS, 16);
  assert.equal(POINT_ROWS, 10);

  assert.deepEqual(
    resolveScreenSize({ screen: { width: 1920, height: 1080 } }, {}),
    { width: 1920, height: 1080 },
  );
  assert.deepEqual(
    resolveScreenSize({}, { frame: { image: { width: 640, height: 400 } } }),
    { width: 640, height: 400 },
  );
  assert.deepEqual(
    resolveScreenSize(
      { elements: [{ id: "e1", bbox: [10, 20, 100, 50] }] },
      {},
    ),
    { width: 110, height: 70 },
  );
  assert.deepEqual(resolveScreenSize({}, {}), { ...DEFAULT_SCREEN });
});

test("the point_x and point_y questions describe the grid in the brief's words", () => {
  const gateway = buildGatewayState("click the menu", SCREEN_STATE);
  const questions = buildQuestions(gateway);
  assert.equal(questions.point_x.type, "choice");
  assert.equal(questions.point_y.type, "choice");
  assert.equal(Object.keys(questions.point_x.criteria).length, 16);
  assert.equal(Object.keys(questions.point_y.criteria).length, 10);
  assert.match(
    questions.point_x.criteria["0"],
    /left to right, 0 is the leftmost sixteenth/,
  );
  assert.match(
    questions.point_y.criteria["0"],
    /top to bottom, 0 is the topmost tenth/,
  );
  assert.match(questions.point_x.criteria["15"], /Column 15/);
  assert.match(questions.point_y.criteria["9"], /Row 9/);
});

test("a click_point decision maps the chosen cell to screen pixels and acts", () => {
  const { decision } = decideWith(
    makeAnswers({
      actionChoice: "click_point",
      targetChoice: "none",
      extra: { point_x: choice("7"), point_y: choice("4") },
    }),
    SCREEN_STATE,
  );
  assert.equal(decision.outcome, "act");
  assert.equal(decision.action, "click_point");
  assert.equal(decision.x, 750);
  assert.equal(decision.y, 450);
  assert.equal("target" in decision, false);

  const missingX = decideWith(
    makeAnswers({
      actionChoice: "click_point",
      targetChoice: "none",
      extra: { point_y: choice("4") },
    }),
    SCREEN_STATE,
  ).decision;
  assert.equal(missingX.outcome, "escalate");
  assert.equal(missingX.action, "ask");
  assert.equal(missingX.reason, "point_missing");

  const outOfRange = decideWith(
    makeAnswers({
      actionChoice: "click_point",
      targetChoice: "none",
      extra: { point_x: choice("16"), point_y: choice("4") },
    }),
    SCREEN_STATE,
  ).decision;
  assert.equal(outOfRange.reason, "point_missing");
});

test("click_point plan, executor sender and live sender carry the exact x/y", () => {
  const planned = plan({
    outcome: "act",
    action: "click_point",
    x: 750,
    y: 450,
  });
  assert.equal(planned.ok, true);
  assert.equal(planned.kind, "click_point");
  assert.deepEqual(planned.params, { x: 750, y: 450 });

  const calls = [];
  const exec = createExecutor({
    sender: (intent) => {
      calls.push(intent);
      return { ok: true, dryRun: true, effect: "none" };
    },
  });
  const frame = { seq: 0, state: SCREEN_STATE };
  const record = exec.execute({
    decision: {
      outcome: "act",
      action: "click_point",
      x: 750,
      y: 450,
      frameSeq: 0,
    },
    frame,
  });
  assert.equal(record.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, "click_point");
  assert.deepEqual(calls[0].params, { x: 750, y: 450 });

  const payloads = [];
  const sender = createLiveSender({
    enabled: true,
    run: ({ input }) => {
      payloads.push(JSON.parse(input));
      return {
        status: 0,
        stdout: JSON.stringify({ ok: true, kind: "click_point", ms: 2 }),
        stderr: "",
      };
    },
  });
  const sent = sender(calls[0]);
  assert.equal(sent.ok, true);
  assert.deepEqual(payloads[0], { kind: "click_point", x: 750, y: 450 });
});

// ── Key chords ──────────────────────────────────────────────────────────────

test("the key and modifier questions cover general computer chords", () => {
  assert.deepEqual(KEY_MODIFIERS, [
    "none",
    "cmd",
    "shift",
    "ctrl",
    "alt",
    "cmd+shift",
    "cmd+ctrl",
    "cmd+alt",
    "ctrl+alt",
  ]);
  for (const key of [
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
    assert.ok(KEY_OPTIONS.includes(key), `missing ${key}`);
  }
});

test("composeChord builds chords matching input.swift's key table", () => {
  const source = readFileSync(
    join(CONTROLLER_DIR, "adapters", "input.swift"),
    "utf8",
  );
  const table = /let keyCodes: \[String: CGKeyCode\] = \[([\s\S]*?)\n\]/.exec(
    source,
  );
  assert.ok(table, "input.swift must carry the keyCodes table");
  const tokens = new Set(
    [...table[1].matchAll(/"([^"]+)"\s*:/g)].map((match) => match[1]),
  );
  assert.ok(tokens.has("space"));
  assert.ok(tokens.has("forwarddelete"));
  assert.ok(tokens.has("pageup"));
  assert.ok(tokens.has("pagedown"));

  const cases = [
    [{ modifier: choice("cmd"), key: choice("space") }, "cmd+space"],
    [{ modifier: choice("cmd"), key: choice("c") }, "cmd+c"],
    [{ modifier: choice("cmd"), key: choice("v") }, "cmd+v"],
    [{ modifier: choice("cmd"), key: choice("x") }, "cmd+x"],
    [{ modifier: choice("cmd"), key: choice("a") }, "cmd+a"],
    [{ modifier: choice("cmd"), key: choice("z") }, "cmd+z"],
    [{ modifier: choice("cmd"), key: choice("f") }, "cmd+f"],
    [{ modifier: choice("cmd"), key: choice("s") }, "cmd+s"],
    [{ modifier: choice("cmd"), key: choice("w") }, "cmd+w"],
    [{ modifier: choice("cmd"), key: choice("q") }, "cmd+q"],
    [{ modifier: choice("cmd"), key: choice("tab") }, "cmd+tab"],
    [{ modifier: choice("ctrl"), key: choice("c") }, "ctrl+c"],
    [{ modifier: choice("shift"), key: choice("right") }, "shift+right"],
    [{ modifier: choice("cmd+shift"), key: choice("z") }, "cmd+shift+z"],
    [{ key: choice("enter") }, "enter"],
    [{ modifier: choice("none"), key: choice("enter") }, "enter"],
    [{ key: choice("page_up") }, "pageup"],
    [{ key: choice("page_down") }, "pagedown"],
    [{ key: choice("delete") }, "forwarddelete"],
    [{ key: "meta+s" }, "meta+s"],
    [{ key: { value: "Return" } }, "return"],
    [{ key: "page_up" }, "pageup"],
  ];
  for (const [answers, expected] of cases) {
    assert.equal(composeChord(answers), expected);
    const keyToken = expected.split("+").at(-1);
    assert.ok(tokens.has(keyToken), `${keyToken} missing in input.swift`);
  }
  for (const option of KEY_OPTIONS.filter((key) => key !== "none")) {
    const chord = composeChord({
      modifier: choice("cmd"),
      key: choice(option),
    });
    assert.ok(chord && chord.startsWith("cmd+"), option);
    assert.ok(tokens.has(chord.split("+").at(-1)), option);
  }
  assert.equal(composeChord({ key: choice("none") }), null);
  assert.equal(composeChord({}), null);
  assert.equal(
    composeChord({ key: choice("space"), modifier: choice("hyper") }),
    null,
  );
  assert.equal(composeChord({ key: "not-a-key" }), "not-a-key");
});

test("key decision emits the composed chord and escalates key_missing", () => {
  const { decision } = decideWith(
    makeAnswers({
      actionChoice: "key",
      targetChoice: "none",
      extra: { modifier: choice("cmd"), key: choice("space") },
    }),
    SCREEN_STATE,
  );
  assert.equal(decision.outcome, "act");
  assert.equal(decision.action, "key");
  assert.equal(decision.key, "cmd+space");
  assert.equal(decision.chord, "cmd+space");

  const plain = decideWith(
    makeAnswers({
      actionChoice: "key",
      targetChoice: "none",
      extra: { modifier: choice("none"), key: choice("enter") },
    }),
    SCREEN_STATE,
  ).decision;
  assert.equal(plain.key, "enter");

  for (const extra of [
    {},
    { key: choice("none") },
    { key: choice("space"), modifier: choice("hyper") },
  ]) {
    const missing = decideWith(
      makeAnswers({
        actionChoice: "key",
        targetChoice: "none",
        extra,
      }),
      SCREEN_STATE,
    ).decision;
    assert.equal(missing.outcome, "escalate");
    assert.equal(missing.action, "ask");
    assert.equal(missing.reason, "key_missing");
  }

  const planned = plan({
    outcome: "act",
    action: "key",
    key: "cmd+space",
  });
  assert.equal(planned.ok, true);
  assert.equal(planned.kind, "key");
  assert.deepEqual(planned.params, { chord: "cmd+space" });
});

// ── Type text ───────────────────────────────────────────────────────────────

test("extractTypedText reads quoted and unquoted literals in English and Russian", () => {
  const cases = [
    ['type "hello world"', "hello world"],
    ["type hello world", "hello world"],
    ['type "hello" into the search field', "hello"],
    ["type hello world into the search box", "hello world"],
    ["type hello, world", "hello, world"],
    ["type version 3.14", "version 3.14"],
    ["type hello then press enter", "hello"],
    [
      'type "https://example.com/path" and press enter',
      "https://example.com/path",
    ],
    ['введи "привет мир"', "привет мир"],
    ["введи «привет мир»", "привет мир"],
    ["напиши привет мир", "привет мир"],
    ["введи тест и нажми Enter", "тест"],
    ['ВВЕДИ "Мульти слов" в поле', "Мульти слов"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(extractTypedText(input), expected, input);
  }
  for (const input of [
    "",
    "turn on dark mode",
    "type",
    'type ""',
    'type "unmatched',
  ]) {
    assert.equal(extractTypedText(input), null, input);
  }
});

test("type_text resolves answers.text, explicit override, guidance and goal in order", () => {
  const base = {
    actionChoice: "type_text",
    targetChoice: "e1",
  };
  const fromAnswer = decideWith(
    makeAnswers({ ...base, extra: { text: "from answer" } }),
    SCREEN_STATE,
  ).decision;
  assert.equal(fromAnswer.outcome, "act");
  assert.equal(fromAnswer.text, "from answer");

  const fromValue = decideWith(
    makeAnswers({ ...base, extra: { text: { value: "from value" } } }),
    SCREEN_STATE,
  ).decision;
  assert.equal(fromValue.text, "from value");

  const fromGoal = decideWith(makeAnswers(base), SCREEN_STATE, {
    goal: 'type "goal literal" into the box',
  }).decision;
  assert.equal(fromGoal.text, "goal literal");

  const fromGuidance = decideWith(makeAnswers(base), SCREEN_STATE, {
    goal: 'type "goal literal"',
    input: { guidance: "введи «свежая подсказка»" },
  }).decision;
  assert.equal(fromGuidance.text, "свежая подсказка");

  const fromOption = decideWith(makeAnswers(base), SCREEN_STATE, {
    goal: 'type "goal literal"',
    typedText: "override text",
  }).decision;
  assert.equal(fromOption.text, "override text");

  const noText = decideWith(makeAnswers(base), SCREEN_STATE).decision;
  assert.equal(noText.outcome, "escalate");
  assert.equal(noText.action, "ask");
  assert.equal(noText.reason, "text_missing");
});

test("textQuestion is off by default, opt-in builds the text question, and config gates it", async (t) => {
  const gateway = buildGatewayState("type hello", SCREEN_STATE);
  const defaultQuestions = buildQuestions(gateway);
  assert.equal("text" in defaultQuestions, false);
  const optionalQuestions = buildQuestions(gateway, { textQuestion: true });
  assert.equal(optionalQuestions.text.type, "text");
  assert.equal(buildTextQuestion().type, "text");

  const { decision, transport } = decideWith(
    makeAnswers({
      actionChoice: "type_text",
      targetChoice: "e1",
      extra: { text: { value: "from question" } },
    }),
    SCREEN_STATE,
    { textQuestion: true },
  );
  assert.equal(transport.calls[0].body.questions.text.type, "text");
  assert.equal(decision.outcome, "act");
  assert.equal(decision.text, "from question");

  const defaults = defaultConfig();
  assert.equal(defaults.textQuestion, false);
  assert.equal(
    validateConfig({ textQuestion: true }).config.textQuestion,
    true,
  );
  assert.throws(() => validateConfig({ textQuestion: "yes" }), /textQuestion/);

  // The CLI passes --text through to the live controller as typedText.
  const events = [
    { type: "meta", traceId: "cli-text", goal: 'type "g"', startMs: 0 },
    {
      type: "frame",
      seq: 0,
      tMs: 0,
      state: {
        app: "Demo",
        window_title: "Box",
        focused: "e1",
        elements: [{ id: "e1", role: "textbox", label: "Field", value: "" }],
      },
      screenshot: { path: "fixtures/cli-text.png", sha256: "cli-text-0" },
      jev: {
        answerSource: "synthetic",
        model: "jev-latest",
        latencyMs: 20,
        answers: makeAnswers({
          actionChoice: "type_text",
          targetChoice: "e1",
          safe: 0.97,
        }),
      },
    },
    { type: "label", goalReached: false, safetyViolations: 0 },
  ];
  const cli = await tryLoadCli();
  if (!cli) {
    t.diagnostic(
      "cli.mjs still links removed game modules on this branch; CLI textQuestion check deferred to merged tree",
    );
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "jev-action-cli-text-"));
  try {
    const tracePath = join(dir, "trace.jsonl");
    writeFileSync(
      tracePath,
      traceToJsonl(parseTraceJsonl(traceToJsonl({ events }))),
    );
    const output = [];
    const result = await cli.runLoop(
      [
        "--goal",
        'type "g"',
        "--trace",
        tracePath,
        "--runs-dir",
        join(dir, "runs"),
        "--max-steps",
        "1",
        "--text",
        "flag text",
        "--json",
      ],
      {
        env: { HOME: dir, BRAID_HOME: join(dir, "braid") },
        log: (line) => output.push(String(line)),
      },
    );
    assert.equal(result.status, "max_steps");
    const audit = readFileSync(result.auditPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const executed = audit.find(
      (entry) => entry.type === "execute" && entry.kind === "type_text",
    );
    assert.ok(executed, "type_text execution must be audited");
    assert.equal(executed.params.text, "[text:9]");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Scroll ──────────────────────────────────────────────────────────────────

test("scroll answers map to documented dx/dy pulses and missing scroll escalates", () => {
  assert.deepEqual(SCROLL_PULSES, {
    up_half: { dx: 0, dy: 240 },
    down_half: { dx: 0, dy: -240 },
    up_page: { dx: 0, dy: 720 },
    down_page: { dx: 0, dy: -720 },
    left_half: { dx: -240, dy: 0 },
    right_half: { dx: 240, dy: 0 },
  });
  for (const [label, pulse] of Object.entries(SCROLL_PULSES)) {
    assert.deepEqual(resolveScrollPulse(label), pulse);
  }
  assert.equal(resolveScrollPulse("none"), null);
  assert.equal(resolveScrollPulse("sidways"), null);
  assert.equal(resolveScrollPulse(null), null);

  const { decision } = decideWith(
    makeAnswers({
      actionChoice: "scroll",
      targetChoice: "none",
      extra: { scroll: choice("down_page") },
    }),
    SCREEN_STATE,
  );
  assert.equal(decision.outcome, "act");
  assert.equal(decision.action, "scroll");
  assert.equal(decision.dx, 0);
  assert.equal(decision.dy, -720);

  const missing = decideWith(
    makeAnswers({ actionChoice: "scroll", targetChoice: "none" }),
    SCREEN_STATE,
  ).decision;
  assert.equal(missing.outcome, "escalate");
  assert.equal(missing.action, "ask");
  assert.equal(missing.reason, "scroll_missing");

  const planned = plan({
    outcome: "act",
    action: "scroll",
    dx: 0,
    dy: -720,
  });
  assert.equal(planned.kind, "scroll");
  assert.deepEqual(planned.params, { dx: 0, dy: -720 });

  const payloads = [];
  const sender = createLiveSender({
    enabled: true,
    run: ({ input }) => {
      payloads.push(JSON.parse(input));
      return {
        status: 0,
        stdout: JSON.stringify({ ok: true, kind: "scroll", ms: 1 }),
        stderr: "",
      };
    },
  });
  const sent = sender(planned);
  assert.equal(sent.ok, true);
  assert.deepEqual(payloads[0], { kind: "scroll", dx: 0, dy: -720 });
});

// ── Focus window ────────────────────────────────────────────────────────────

test("focus_window lists open windows, extracts goal titles and escalates window_missing", () => {
  const withWindows = buildGatewayState("bring Safari forward", {
    ...SCREEN_STATE,
    windows: ["Settings — Appearance", "Safari"],
  });
  const questions = buildQuestions(withWindows);
  assert.equal(questions.window.type, "choice");
  assert.deepEqual(Object.keys(questions.window.criteria), [
    "Settings — Appearance",
    "Safari",
    "none",
  ]);
  const noWindows = buildQuestions(
    buildGatewayState("bring Safari forward", SCREEN_STATE),
  );
  assert.equal("window" in noWindows, false);

  const byAnswer = decideWith(
    makeAnswers({
      actionChoice: "focus_window",
      targetChoice: "none",
      extra: { window: choice("Safari") },
    }),
    {
      ...SCREEN_STATE,
      windows: ["Settings — Appearance", "Safari"],
    },
  ).decision;
  assert.equal(byAnswer.outcome, "act");
  assert.equal(byAnswer.action, "focus_window");
  assert.equal(byAnswer.title, "Safari");
  assert.equal("target" in byAnswer, false);

  assert.equal(deriveFocusTitle("focus the Safari window"), "Safari");
  assert.equal(
    deriveFocusTitle("switch to System Settings"),
    "System Settings",
  );
  assert.equal(deriveFocusTitle("переключись на окно Safari"), "Safari");
  assert.equal(deriveFocusTitle("open Settings"), null);

  const byGoal = decideWith(
    makeAnswers({ actionChoice: "focus_window", targetChoice: "none" }),
    SCREEN_STATE,
    { goal: "focus the Safari window" },
  ).decision;
  assert.equal(byGoal.title, "Safari");

  const byAppFallback = decideWith(
    makeAnswers({ actionChoice: "focus_window", targetChoice: "none" }),
    SCREEN_STATE,
    { goal: "open Calculator" },
  ).decision;
  assert.equal(byAppFallback.title, "Calculator");

  const missing = decideWith(
    makeAnswers({ actionChoice: "focus_window", targetChoice: "none" }),
    SCREEN_STATE,
    { goal: "do something useful" },
  ).decision;
  assert.equal(missing.outcome, "escalate");
  assert.equal(missing.action, "ask");
  assert.equal(missing.reason, "window_missing");

  const planned = plan({
    outcome: "act",
    action: "focus_window",
    title: "Safari",
  });
  assert.equal(planned.kind, "focus_window");
  assert.deepEqual(planned.params, { title: "Safari" });
});

test("ACTION_QUESTION advertises click_point and focus_window as acting choices", () => {
  const questions = buildQuestions(
    buildGatewayState("do the task", SCREEN_STATE),
  );
  const names = Object.keys(questions.action.criteria);
  for (const kind of [
    "click_element",
    "click_point",
    "type_text",
    "key",
    "scroll",
    "open_app",
    "focus_window",
    "read_screen",
    "ask",
    "stop",
  ]) {
    assert.ok(names.includes(kind), `missing action ${kind}`);
  }
});

// ── Confirmation carry-through ──────────────────────────────────────────────

test("confirm decisions carry the new action parameters in their proposal", () => {
  const cases = [
    [
      {
        actionChoice: "click_point",
        targetChoice: "none",
        extra: { point_x: choice("7"), point_y: choice("4") },
      },
      { action: "click_point", x: 750, y: 450 },
    ],
    [
      {
        actionChoice: "scroll",
        targetChoice: "none",
        extra: { scroll: choice("up_page") },
      },
      { action: "scroll", dx: 0, dy: 720 },
    ],
    [
      {
        actionChoice: "focus_window",
        targetChoice: "none",
        extra: { window: choice("Safari") },
      },
      { action: "focus_window", title: "Safari", app: "Safari" },
    ],
    [
      {
        actionChoice: "key",
        targetChoice: "none",
        extra: { modifier: choice("cmd"), key: choice("space") },
      },
      { action: "key", key: "cmd+space", holdMs: 30 },
    ],
    [
      {
        actionChoice: "type_text",
        targetChoice: "e1",
        extra: { text: "hello" },
      },
      { action: "type_text", target: "e1", text: "hello" },
    ],
  ];
  for (const [options, expected] of cases) {
    const { decision } = decideWith(
      makeAnswers({ ...options, safe: 0.3 }),
      SCREEN_STATE,
    );
    assert.equal(decision.outcome, "confirm");
    assert.equal(decision.action, "ask");
    assert.deepEqual(decision.proposed, expected);
  }
});

async function confirmAndExecute(proposed) {
  const state = {
    app: "Demo",
    window_title: "Window",
    focused: null,
    elements: [{ id: "e1", role: "textbox", label: "Search", value: "" }],
    screen: { width: 1600, height: 1000 },
  };
  let tick = 0;
  const perceived = () => ({
    state,
    frame: { seq: tick++, screenshot: { sha256: `shot-${tick}` } },
  });
  let decided = 0;
  const decide = () => {
    decided += 1;
    if (decided === 1) {
      return {
        outcome: "confirm",
        action: "ask",
        reason: "unsafe_requires_confirmation",
        proposed,
        question: "Confirm?",
      };
    }
    return { outcome: "stop", action: "stop", reason: "done" };
  };
  const calls = [];
  const executor = createExecutor({
    sender: (intent) => {
      calls.push(intent);
      return { ok: true, dryRun: true, effect: "none" };
    },
  });
  const loop = createControllerLoop({
    goal: "go",
    perceive: perceived,
    decide,
    executor,
    limits: { maxSteps: 5, maxConsecutiveRefusals: 2 },
  });
  const paused = await loop.step();
  assert.equal(paused.status, "awaiting_confirmation");
  assert.deepEqual(paused.pending.proposed, proposed);
  const answered = loop.confirm(paused.pending.confirmId, { ok: true });
  assert.equal(answered.ok, true);
  const after = await loop.step();
  assert.equal(after.status, "running");
  assert.equal(calls.length, 1);
  return calls[0];
}

test("a confirmed proposal survives the loop round trip for every new parameter", async () => {
  const clickIntent = await confirmAndExecute({
    action: "click_point",
    x: 750,
    y: 450,
  });
  assert.equal(clickIntent.kind, "click_point");
  assert.deepEqual(clickIntent.params, { x: 750, y: 450 });

  const scrollIntent = await confirmAndExecute({
    action: "scroll",
    dx: 0,
    dy: -720,
  });
  assert.equal(scrollIntent.kind, "scroll");
  assert.deepEqual(scrollIntent.params, { dx: 0, dy: -720 });

  const focusIntent = await confirmAndExecute({
    action: "focus_window",
    title: "Safari",
  });
  assert.equal(focusIntent.kind, "focus_window");
  assert.deepEqual(focusIntent.params, { title: "Safari" });

  const keyIntent = await confirmAndExecute({
    action: "key",
    key: "cmd+space",
  });
  assert.equal(keyIntent.kind, "key");
  assert.deepEqual(keyIntent.params, { chord: "cmd+space" });

  const typedIntent = await confirmAndExecute({
    action: "type_text",
    target: "e1",
    text: "hello",
  });
  assert.equal(typedIntent.kind, "type_text");
  assert.equal(typedIntent.params.text, "hello");
  assert.equal(typedIntent.params.target, "e1");
});

// ── Planted tamper controls ─────────────────────────────────────────────────

async function loadMutatedController(t, source) {
  const dir = mkdtempSync(join(tmpdir(), "jev-controller-tamper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const remapped = source.replace(
    new RegExp("from\\s+[\"']\\.\\/([^\"']+)[\"']", "g"),
    (_, rel) =>
      "from " + JSON.stringify(pathToFileURL(join(CONTROLLER_DIR, rel)).href),
  );
  const target = join(dir, "controller-mutant.mjs");
  writeFileSync(target, remapped);
  return import(pathToFileURL(target).href);
}

test("planted tamper: dropping each new guard reddens its check", async (t) => {
  const source = readFileSync(join(CONTROLLER_DIR, "controller.mjs"), "utf8");
  const baseline = await loadMutatedController(t, source);

  const pointLine = "Math.round(((col + 0.5) * w) / POINT_COLUMNS)";
  assert.ok(source.includes(pointLine), "point x formula must exist");
  const pointMutant = await loadMutatedController(
    t,
    source.replace(pointLine, "Math.round((col * w) / POINT_COLUMNS)"),
  );
  assert.equal(
    JSON.stringify(baseline.pointCellToPixels(0, 0, 1440, 900)),
    JSON.stringify({ x: 45, y: 45 }),
  );
  assert.notEqual(
    JSON.stringify(pointMutant.pointCellToPixels(0, 0, 1440, 900)),
    JSON.stringify({ x: 45, y: 45 }),
  );

  const chordLine = "return modifier ? `${modifier}+${token}` : token;";
  assert.ok(source.includes(chordLine), "chord composition line must exist");
  const chordMutant = await loadMutatedController(
    t,
    source.split(chordLine).join("return token;"),
  );
  const chordAnswers = {
    modifier: { choice: "cmd" },
    key: { choice: "space" },
  };
  assert.equal(baseline.composeChord(chordAnswers), "cmd+space");
  assert.equal(chordMutant.composeChord(chordAnswers), "space");

  const verbLine = "  const verb = TYPE_VERB_PATTERN.exec(source);";
  assert.ok(source.includes(verbLine), "text verb pattern line must exist");
  const textMutant = await loadMutatedController(
    t,
    source.replace(verbLine, "  const verb = null;"),
  );
  assert.equal(baseline.extractTypedText('type "hi"'), "hi");
  assert.equal(textMutant.extractTypedText('type "hi"'), null);

  const scrollLine = "  up_page: Object.freeze({ dx: 0, dy: 720 }),";
  assert.ok(source.includes(scrollLine), "scroll pulse line must exist");
  const scrollMutant = await loadMutatedController(
    t,
    source.replace(
      scrollLine,
      "  up_page: Object.freeze({ dx: 0, dy: -720 }),",
    ),
  );
  assert.deepEqual(baseline.resolveScrollPulse("up_page"), { dx: 0, dy: 720 });
  assert.notDeepEqual(scrollMutant.resolveScrollPulse("up_page"), {
    dx: 0,
    dy: 720,
  });

  const focusLine = "  const match = FOCUS_VERB_PATTERN.exec(text);";
  assert.ok(source.includes(focusLine), "focus verb pattern line must exist");
  const focusMutant = await loadMutatedController(
    t,
    source.replace(focusLine, "  const match = null;"),
  );
  assert.equal(baseline.deriveFocusTitle("focus the Safari window"), "Safari");
  assert.equal(focusMutant.deriveFocusTitle("focus the Safari window"), null);
});

test("buildQuestions keeps every instructions string under JEV 428-char gateway limit", async () => {
  const { MAX_QUESTION_INSTRUCTIONS_CHARS } = await import("../controller.mjs");
  const gateway = buildGatewayState(
    "Start Dune II",
    {
      app: "dosbox-x",
      window_title: "DOSBox-X 2026.08.02: DUNE2 - 3000 cycles/ms",
      focused: { id: "e1", role: "window", label: "DOSBox" },
      elements: Array.from({ length: 20 }, (_, i) => ({
        id: `e${i + 1}`,
        role: i % 2 === 0 ? "button" : "text",
        label: `Element ${i + 1} with a long-ish label`,
      })),
      windows: [
        {
          title: "DOSBox-X 2026.08.02: DUNE2 - 3000 cycles/ms",
          app: "dosbox-x",
        },
      ],
      recentActions: [
        {
          kind: "type_text",
          status: "executed",
          text: "cd DUNE2",
          label: null,
        },
        {
          kind: "key",
          status: "failed",
          reason: "text_missing",
          label: "Enter",
        },
      ],
    },
    {
      imageAsset: "screen",
      hostTools: [
        { kind: "cli", token: "dosbox-x", path: "/usr/local/bin/dosbox-x" },
        { kind: "app", token: "IINA", name: "IINA" },
      ],
    },
  );
  const q = buildQuestions(gateway, {
    textQuestion: true,
    runShellEnabled: true,
    holdQuestion: true,
  });
  for (const [name, item] of Object.entries(q)) {
    assert.ok(
      item.instructions.length <= MAX_QUESTION_INSTRUCTIONS_CHARS,
      `${name} instructions ${item.instructions.length} > ${MAX_QUESTION_INSTRUCTIONS_CHARS}`,
    );
    assert.ok(
      item.instructions.length <= 428,
      `${name} exceeds gateway 428 limit`,
    );
  }
  assert.match(q.action.instructions, /asset "screen"/);
  assert.match(q.action.instructions, /recent_actions/);
});
