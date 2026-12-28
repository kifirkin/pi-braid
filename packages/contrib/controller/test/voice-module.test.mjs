// Controller voice driver: deterministic EN/RU router, bounded loop steering
// and abort, the voice-status.json Desk feed, the parent IPC driver over a
// fake voice child, and the CLI dry run. No audio, network, screen or DOSBox
// is opened by any test here.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import { createAuditLog } from "../audit.mjs";
import {
  answerConfirm,
  clearAnswer,
  clearPending,
  PENDING_FILE,
  readAnswer,
  readPending,
  writePending,
  ANSWER_FILE,
} from "../confirm-channel.mjs";
import { defaultConfig } from "../config.mjs";
import {
  composeGoalWithGuidance,
  createJevController,
  extractTypedText,
  GUIDANCE_MAX_CHARS,
  GUIDANCE_MAX_NOTES,
  normalizeOwnerNotes,
  OWNER_GUIDANCE_LABEL,
} from "../controller.mjs";
import { createControllerLoop } from "../loop.mjs";
import {
  buildVoicePlan,
  classifyGoal,
  classifyVoiceRequest,
  clipText,
  confirmRefusalText,
  createVoiceDriver,
  DEFAULT_POLL_MS,
  defaultVoiceClientPath,
  describePending,
  describeProposal,
  formatStatusText,
  HELP_TEXT,
  isSteeringDirective,
  normalizeVoiceStatus,
  readVoiceStatus,
  requiresFishKey,
  resolveFishKey,
  resolveVoiceDir,
  resolveVoiceStateDir,
  routeUtterance,
  runVoiceDriver,
  sessionSettledSpeech,
  speechFriendly,
  STATUS_TEXT_MAX,
  VOICE_DRIVER_LOG,
  VOICE_STATUS_FILE,
  writeVoiceStatus,
} from "../voice.mjs";
import { runVoice, USAGE } from "../cli.mjs";

const MODULE_DIR = fileURLToPath(new URL("../", import.meta.url));
const CLI = join(MODULE_DIR, "cli.mjs");

// ── Helpers ─────────────────────────────────────────────────────────────────

function tempDir(t, prefix = "jev-voice-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeClock(startMs = Date.parse("2026-03-01T00:00:00.000Z")) {
  let value = startMs;
  return {
    now: () => {
      value += 10;
      return value;
    },
    peek: () => value,
    advance(ms) {
      value += ms;
      return value;
    },
    set(value) {
      value = value;
      return value;
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, what, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error(`timeout waiting for ${what}`);
}

function minimalEnv(dir, extra = {}) {
  const env = {
    HOME: dir,
    BRAID_HOME: join(dir, "braid"),
    PATH: process.env.PATH ?? "",
    ...extra,
  };
  return env;
}

function auditLines(path) {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function jevAnswers({
  action = "read_screen",
  actionProb = 0.95,
  target = null,
  goalReached = 0.02,
  safe = 0.97,
  text = null,
} = {}) {
  const answers = {
    action: {
      type: "choice",
      choice: action,
      probabilities: { [action]: actionProb },
      confidence: actionProb,
    },
    target: {
      type: "choice",
      choice: target ?? "none",
      probabilities: target ? { [target]: 0.95 } : { none: 0.95 },
      confidence: 0.95,
    },
    goal_reached: { type: "noul", noul: goalReached },
    next_action_safe: { type: "noul", noul: safe },
  };
  if (text != null) answers.text = { value: text };
  return { model: "jev-test", latencyMs: 5, answers };
}

class FakeVoiceChild extends EventEmitter {
  constructor() {
    super();
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.sent = [];
    this.exitCode = null;
    this.signalCode = null;
    this.killed = null;
    let text = "";
    this.stdin.on("data", (chunk) => {
      text += chunk.toString();
      let idx;
      while ((idx = text.indexOf("\n")) >= 0) {
        const line = text.slice(0, idx);
        text = text.slice(idx + 1);
        let msg = null;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        this.sent.push(msg);
        if (msg?.type === "stop") this.exit(0, null);
      }
    });
  }

  emitAsk(msg) {
    this.stdout.write(`${JSON.stringify({ type: "ask", ...msg })}\n`);
  }

  emitRaw(text) {
    this.stdout.write(text);
  }

  exit(code = 0, signal = null) {
    if (this.exitCode != null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.end();
    process.nextTick(() => this.emit("exit", code, signal));
  }

  kill(signal) {
    this.killed = signal;
    this.exit(null, signal);
    return true;
  }

  answers() {
    return this.sent.filter((m) => m.type === "answer");
  }

  says() {
    return this.sent.filter((m) => m.type === "say");
  }

  answerFor(id) {
    const found = this.answers().find((m) => m.id === id);
    return found ? found.text : null;
  }
}

function makeFakeSessionFactory({ autoSettle = true } = {}) {
  const runner = (ctx) => {
    let settleFn = null;
    const settled = new Promise((resolve) => {
      settleFn = resolve;
    });
    const session = {
      goal: ctx.goal,
      kind: ctx.kind,
      game: ctx.game,
      startedAt: ctx.startedAt,
      settled,
      autoSettle,
      settledDone: false,
      aborts: [],
      steers: [],
      pauses: 0,
      resumes: 0,
      released: [],
      steerResult: undefined,
      statusObj: {
        status: "running",
        paused: false,
        steps: 0,
        lastAction: null,
        pending: null,
        question: null,
      },
      steer(text) {
        this.steers.push(text);
        if (this.steerResult !== undefined) return this.steerResult;
        return { ok: true, text };
      },
      pause() {
        this.pauses++;
        this.statusObj.paused = true;
      },
      resume() {
        this.resumes++;
        this.statusObj.paused = false;
      },
      abort(reason) {
        this.aborts.push(reason ?? "abort");
        if (this.autoSettle) {
          this.finish({
            status: "stopped_by_owner",
            reason: reason ?? "owner_stop",
            steps: [],
          });
        }
      },
      status() {
        return { ...this.statusObj };
      },
      release(opts) {
        this.released.push(opts);
        return { ok: true };
      },
      finish(result) {
        if (this.settledDone) return;
        this.settledDone = true;
        settleFn(result);
      },
    };
    runner.sessions.push(session);
    return session;
  };
  runner.sessions = [];
  runner.autoSettle = autoSettle;
  return runner;
}

function deterministicDecider(input) {
  const base = classifyVoiceRequest(input.text);
  if (base.intent === "new_goal") {
    return Promise.resolve({
      ok: true,
      action: "goal.new",
      text: "",
      goal: base.goal,
      confirmOk: null,
    });
  }
  if (base.intent === "chat") {
    return Promise.resolve({
      ok: true,
      action: "chat",
      text: base.answer ?? "",
      goal: "",
      confirmOk: null,
    });
  }
  if (base.intent === "goal" || base.intent === "free") {
    if (isSteeringDirective(input.text)) {
      return Promise.resolve({
        ok: true,
        action: "goal.steer",
        text: "",
        goal: input.text,
        confirmOk: null,
      });
    }
    return Promise.resolve({
      ok: true,
      action: "goal.new",
      text: "",
      goal: base.goal ?? base.text,
      confirmOk: null,
    });
  }
  return Promise.resolve({
    ok: false,
    action: "chat",
    text: "",
    goal: "",
    confirmOk: null,
  });
}

async function startDriver(t, overrides = {}) {
  const dir = tempDir(t, "jev-voice-driver-");
  const voiceDir = join(dir, "voice");
  const stateDir = join(dir, "state");
  const runsDir = join(dir, "runs");
  mkdirSync(voiceDir, { recursive: true });
  const child = overrides.child ?? new FakeVoiceChild();
  const logs = [];
  const clock = overrides.clock ?? makeClock();
  const sessionRunner = overrides.sessionRunner ?? makeFakeSessionFactory();
  const driver = await createVoiceDriver({
    voiceDir,
    stateDir,
    runsDir,
    env: minimalEnv(dir, { FISH_API_KEY: "test-key" }),
    fishKey: "test-key",
    now: clock.now,
    pollMs: 5,
    childFactory: () => child,
    sessionRunner,
    chatDecider: deterministicDecider,
    config: {
      ...defaultConfig(),
      voice: { ...defaultConfig().voice, acks: "echo" },
    },
    log: (kind, data) => logs.push({ kind, data }),
    logFile: join(dir, "driver.log"),
    installSignals: false,
    watchParentStdin: false,
    childStopTimeoutMs: 80,
    childKillTimeoutMs: 40,
    settleTimeoutMs: 400,
    ...(overrides.driver ?? {}),
  });
  t.after(async () => {
    try {
      await driver.shutdown("test_done");
    } catch {
      /* already stopped */
    }
  });
  return {
    dir,
    voiceDir,
    stateDir,
    runsDir,
    child,
    driver,
    clock,
    logs,
    sessionRunner,
    statusFile: join(stateDir, VOICE_STATUS_FILE),
    readStatus: () => readVoiceStatus(stateDir),
    events: (kind) => logs.filter((entry) => entry.kind === kind),
  };
}

// ── Router grammar ──────────────────────────────────────────────────────────

test("router: EN and RU stop, pause, resume, status, help and confirmation phrases", () => {
  const stops = [
    "stop",
    "STOP!",
    "Stop it.",
    "quit",
    "abort",
    "please stop",
    "Бри, стоп!",
    "хватит",
    "Остановись.",
    "прекрати",
  ];
  for (const text of stops) {
    assert.equal(routeUtterance(text).intent, "stop", text);
  }
  for (const text of [
    "pause",
    "hold on",
    "wait a second",
    "Пауза!",
    "подожди",
    "приостанови",
  ]) {
    assert.equal(routeUtterance(text).intent, "pause", text);
  }
  for (const text of [
    "resume",
    "continue",
    "go on",
    "продолжай",
    "дальше",
    "Продолжаем!",
  ]) {
    assert.equal(routeUtterance(text).intent, "resume", text);
  }
  for (const text of [
    "status",
    "what are you doing",
    "Where are you?",
    "статус",
    "что делаешь",
    "где ты",
    "Что происходит?",
  ]) {
    assert.equal(routeUtterance(text).intent, "status", text);
  }
  for (const text of [
    "help",
    "what can you do",
    "помощь",
    "что умеешь",
    "Что ты умеешь?",
  ]) {
    assert.equal(routeUtterance(text).intent, "help", text);
  }
  for (const text of [
    "да",
    "Да!",
    "yes",
    "Yes please",
    "подтверждаю",
    "confirm",
    "ок",
    "конечно",
    "OK.",
    "конечно да",
    "Бри, да",
  ]) {
    const route = routeUtterance(text);
    assert.equal(route.intent, "confirm", text);
    assert.equal(route.ok, true, text);
  }
  for (const text of [
    "нет",
    "Нет.",
    "no",
    "no thanks",
    "отмена",
    "decline",
    "cancel",
    "не надо",
    "Не подтверждаю",
  ]) {
    const route = routeUtterance(text);
    assert.equal(route.intent, "confirm", text);
    assert.equal(route.ok, false, text);
  }
});

test("router: new goal and play forms produce ordinary computer goals", () => {
  const play = routeUtterance("play Dune 2");
  assert.deepEqual(
    { intent: play.intent, goal: play.goal, kind: play.kind, game: play.game },
    { intent: "new_goal", goal: "Play Dune 2", kind: "computer", game: null },
  );
  const ruPlay = routeUtterance("Поиграй в Prince of Persia!");
  assert.equal(ruPlay.intent, "new_goal");
  assert.equal(ruPlay.goal, "Play Prince of Persia");
  assert.equal(ruPlay.kind, "computer");
  assert.equal(ruPlay.game, null);

  const goalEn = routeUtterance("new goal: open Calculator");
  assert.equal(goalEn.intent, "new_goal");
  assert.equal(goalEn.goal, "open Calculator");
  assert.equal(goalEn.kind, "computer");
  assert.equal(goalEn.game, null);

  const goalChange = routeUtterance("change goal turn on dark mode");
  assert.equal(goalChange.goal, "turn on dark mode");

  const goalRu = routeUtterance("Другая цель: открой калькулятор");
  assert.equal(goalRu.intent, "new_goal");
  assert.equal(goalRu.goal, "открой калькулятор");
  assert.equal(goalRu.kind, "computer");

  const goalRuChange = routeUtterance("смени цель на открыть блокнот");
  assert.equal(goalRuChange.goal, "открыть блокнот");

  const gameChange = routeUtterance("change game to Prince of Persia");
  assert.equal(gameChange.intent, "new_goal");
  assert.equal(gameChange.goal, "Play Prince of Persia");
  assert.equal(gameChange.kind, "computer");
  assert.equal(gameChange.game, null);

  const gameRu = routeUtterance("смени игру на Doom");
  assert.equal(gameRu.goal, "Play Doom");
  assert.equal(gameRu.game, null);

  const pathPlay = routeUtterance(
    "play Prince of Persia from ~/projects/dosbox/PERSIA",
  );
  assert.equal(
    pathPlay.goal,
    "Play Prince of Persia from ~/projects/dosbox/PERSIA",
  );
});

test("router: steering utterances stay free and keyword lookalikes are not controls", () => {
  for (const text of [
    "go left",
    "jump",
    "нажми вправо",
    "type: dosbox-x then enter",
    "use the sword",
    "open Calculator",
  ]) {
    const route = routeUtterance(text);
    assert.equal(route.intent, "free", text);
    assert.equal(route.text, text);
  }
  for (const text of [
    "",
    "   ",
    "!!!",
    "stopwatch is broken",
    "nonstop music",
    "statusline",
    "description",
    "maybe",
    "не останавливайся",
    "нетерпение",
    "да погоди",
    "хм",
  ]) {
    const route = routeUtterance(text);
    assert.notEqual(route.intent, "stop", text);
    assert.notEqual(route.intent, "pause", text);
    assert.notEqual(route.intent, "resume", text);
    assert.notEqual(route.intent, "confirm", text);
    assert.notEqual(route.intent, "status", text);
    assert.notEqual(route.intent, "help", text);
    assert.notEqual(route.intent, "new_goal", text);
  }
  assert.equal(routeUtterance("").intent, "none");
  assert.equal(routeUtterance("   ").intent, "none");
  assert.equal(routeUtterance("!!!").intent, "none");
  assert.equal(routeUtterance("stopwatch is broken").intent, "free");
  assert.equal(routeUtterance("не останавливайся").intent, "free");
});

test("classifyGoal treats every goal as an ordinary computer session", () => {
  assert.deepEqual(classifyGoal("Play Dune 2"), {
    kind: "computer",
    game: null,
  });
  assert.deepEqual(classifyGoal("поиграй в Doom"), {
    kind: "computer",
    game: null,
  });
  assert.deepEqual(classifyGoal("open Calculator"), {
    kind: "computer",
    game: null,
  });
});

// ── Guidance and controller request wiring ──────────────────────────────────

test("owner notes are bounded to five trimmed notes and compose one guidance line", () => {
  assert.equal(GUIDANCE_MAX_NOTES, 5);
  assert.equal(GUIDANCE_MAX_CHARS, 200);
  assert.equal(OWNER_GUIDANCE_LABEL, "Owner guidance:");
  assert.equal(
    composeGoalWithGuidance("open Calculator", []),
    "open Calculator",
  );
  assert.equal(
    composeGoalWithGuidance("open Calculator", null),
    "open Calculator",
  );
  assert.equal(
    composeGoalWithGuidance("open Calculator", ["go left", "jump"]),
    "open Calculator\n\nOwner guidance: go left | jump",
  );
  assert.equal(
    composeGoalWithGuidance("", ["go left"]),
    "Owner guidance: go left",
  );
  const long = "x".repeat(300);
  assert.equal(normalizeOwnerNotes([long])[0].length, 200);
  const seven = normalizeOwnerNotes(["1", "2", "3", "4", "5", "6", "7"]);
  assert.deepEqual(seven, ["3", "4", "5", "6", "7"]);
  assert.deepEqual(normalizeOwnerNotes([" keep ", "", 42, null, "x"]), [
    "keep",
    "x",
  ]);
});

test("the JEV request carries owner guidance only when notes exist", async () => {
  const state = {
    app: "Settings",
    window_title: "Appearance",
    focused: null,
    elements: [{ id: "e1", role: "switch", label: "Dark mode" }],
  };
  const requests = [];
  const transport = (request) => {
    requests.push(request);
    return jevAnswers({ action: "read_screen" });
  };
  const controller = createJevController({ transport });
  await controller({ goal: "turn on dark mode", state, frameSeq: 0 });
  assert.equal(requests[0].state.goal_text, "turn on dark mode");
  assert.equal(requests[0].body.state.goal_text, "turn on dark mode");
  assert.equal(requests[0].goal, "turn on dark mode");

  await controller({
    goal: "turn on dark mode",
    state,
    frameSeq: 1,
    ownerNotes: ["click the toggle", "use the sword"],
  });
  assert.equal(
    requests[1].state.goal_text,
    "turn on dark mode\n\nOwner guidance: click the toggle | use the sword",
  );
  assert.equal(requests[1].body.state.goal_text, requests[1].state.goal_text);
  assert.equal(requests[1].frameSeq, 1);
});

test("a guidance note supplies typed text and accepts the type: form", () => {
  assert.equal(extractTypedText("type: dosbox-x"), "dosbox-x");
  const requests = [];
  const transport = (request) => {
    requests.push(request);
    return jevAnswers({
      action: "type_text",
      target: "e1",
      text: null,
      safe: 0.97,
    });
  };
  const controller = createJevController({ transport });
  return Promise.resolve(
    controller({
      goal: "type the path",
      state: {
        app: "Terminal",
        window_title: "zsh",
        focused: "e1",
        elements: [{ id: "e1", role: "textbox", label: "prompt" }],
      },
      frameSeq: 0,
      ownerNotes: ["type: dosbox-x"],
    }),
  ).then((decision) => {
    assert.equal(decision.outcome, "act");
    assert.equal(decision.action, "type_text");
    assert.equal(decision.text, "dosbox-x");
  });
});

// ── Loop steering and abort ─────────────────────────────────────────────────

function scriptedLoop({
  decisions,
  states,
  auditDir,
  guidance = null,
  confirmationChannel = null,
  clock = null,
  decideImpl = null,
} = {}) {
  let frame = 0;
  const decideInputs = [];
  const audit = createAuditLog({ dir: auditDir, runId: "steer-run", clock });
  const perceive = () => {
    if (frame >= states.length) return null;
    const seq = frame++;
    return { state: states[seq], frame: { seq } };
  };
  const queue = [...decisions];
  const decide = (input) => {
    decideInputs.push(input);
    if (decideImpl) return decideImpl(input, decideInputs.length);
    return queue.shift() ?? { outcome: "stop", action: "stop", reason: "done" };
  };
  const executeCalls = [];
  const executor = {
    execute: async (args) => {
      executeCalls.push(args);
      const action = args?.decision?.action ?? "read_screen";
      return {
        ok: true,
        status: "executed",
        kind: action,
        action,
        intentId: `intent-${executeCalls.length}`,
        params: {},
        frameSeq: args?.frame?.seq ?? null,
      };
    },
    verifyEffect: () => ({ verified: true, reason: "no_os_effect" }),
  };
  const loop = createControllerLoop({
    goal: "turn on dark mode",
    runId: "steer-run",
    perceive,
    decide,
    executor,
    audit,
    clock,
    confirmationChannel,
    guidance,
    limits: { maxSteps: 10 },
  });
  return { loop, audit, decideInputs, executeCalls };
}

const STEER_STATES = [
  { app: "A", window_title: "1", focused: null, elements: [] },
  { app: "A", window_title: "2", focused: null, elements: [] },
  { app: "A", window_title: "3", focused: null, elements: [] },
  { app: "A", window_title: "4", focused: null, elements: [] },
];

const STEER_DECISIONS = [
  { outcome: "act", action: "read_screen", reason: "model_choice" },
  { outcome: "act", action: "read_screen", reason: "model_choice" },
  { outcome: "act", action: "read_screen", reason: "model_choice" },
  { outcome: "stop", action: "stop", reason: "done" },
];

test("steering between frames changes the next decision context and writes a guidance audit entry", async (t) => {
  const auditDir = tempDir(t, "jev-steer-audit-");
  const clock = { now: () => 1000 };
  const run = scriptedLoop({
    decisions: STEER_DECISIONS,
    states: STEER_STATES,
    auditDir,
    clock,
  });
  await run.loop.step();
  assert.equal(run.decideInputs[0].ownerNotes, undefined);
  const steered = run.loop.steer("go left");
  assert.equal(steered.ok, true);
  assert.deepEqual(steered.guidance, ["go left"]);
  await run.loop.step();
  assert.deepEqual(run.decideInputs[1].ownerNotes, ["go left"]);
  const entries = auditLines(run.audit.path);
  const guidance = entries.filter((e) => e.type === "guidance");
  assert.deepEqual(guidance, [
    { at: 1000, type: "guidance", frameSeq: 0, text: "go left" },
  ]);
  await run.loop.run();
  const result = run.loop.result();
  assert.deepEqual(result.summary.guidance, ["go left"]);
});

test("no guidance keeps the decision input and summary byte-identical to the baseline", async (t) => {
  const clock = { now: () => 2000 };
  const a = scriptedLoop({
    decisions: STEER_DECISIONS,
    states: STEER_STATES,
    auditDir: tempDir(t, "jev-steer-base-a-"),
    clock,
  });
  const b = scriptedLoop({
    decisions: STEER_DECISIONS,
    states: STEER_STATES,
    auditDir: tempDir(t, "jev-steer-base-b-"),
    clock,
  });
  const resultA = await a.loop.run();
  const resultB = await b.loop.run();
  assert.deepEqual(resultA, resultB);
  assert.equal("guidance" in resultA.summary, false);
  assert.equal(
    a.decideInputs.every((input) => !("ownerNotes" in input)),
    true,
  );
  assert.equal(
    readFileSync(a.audit.path, "utf8"),
    readFileSync(b.audit.path, "utf8"),
  );
  assert.equal(
    auditLines(a.audit.path).some((e) => e.type === "guidance"),
    false,
  );
});

test("multiple steers keep the last five trimmed notes and are injected in order", async (t) => {
  const run = scriptedLoop({
    decisions: STEER_DECISIONS,
    states: STEER_STATES,
    auditDir: tempDir(t, "jev-steer-many-"),
    guidance: ["seed note"],
  });
  run.loop.steer("n1");
  run.loop.steer("n2");
  run.loop.steer("n3");
  run.loop.steer("n4");
  run.loop.steer("n5");
  const long = "L".repeat(300);
  const last = run.loop.steer(`  ${long}  `);
  assert.equal(last.ok, true);
  assert.equal(last.guidance.length, 5);
  assert.equal(last.guidance[4].length, 200);
  assert.deepEqual(last.guidance.slice(0, 4), ["n2", "n3", "n4", "n5"]);
  await run.loop.step();
  const notes = run.decideInputs[0].ownerNotes;
  assert.equal(notes.length, 5);
  assert.deepEqual(notes.slice(0, 4), ["n2", "n3", "n4", "n5"]);
  assert.equal(notes[4], "L".repeat(200));
  assert.equal(run.loop.steer("").ok, false);
  assert.equal(run.loop.steer(42).ok, false);
});

test("guidance seeded at the factory reaches the first decision", async (t) => {
  const run = scriptedLoop({
    decisions: [{ outcome: "stop", action: "stop", reason: "done" }],
    states: [STEER_STATES[0]],
    auditDir: tempDir(t, "jev-steer-seed-"),
    guidance: ["use the sword"],
  });
  await run.loop.run();
  assert.deepEqual(run.decideInputs[0].ownerNotes, ["use the sword"]);
  assert.deepEqual(run.loop.result().summary.guidance, ["use the sword"]);
  assert.equal(
    auditLines(run.audit.path).some((e) => e.type === "guidance"),
    false,
    "seeded guidance is not audited as a steer event",
  );
});

test("steer is safe after the run finished and a new loop starts with no guidance", async (t) => {
  const run = scriptedLoop({
    decisions: [{ outcome: "stop", action: "stop", reason: "done" }],
    states: [STEER_STATES[0]],
    auditDir: tempDir(t, "jev-steer-after-"),
  });
  await run.loop.run();
  const after = run.loop.steer("too late");
  assert.deepEqual(after, {
    ok: false,
    reason: "loop_finished",
    status: "done",
  });
  assert.equal(
    auditLines(run.audit.path).some((e) => e.type === "guidance"),
    false,
  );
  const fresh = scriptedLoop({
    decisions: [{ outcome: "stop", action: "stop", reason: "done" }],
    states: [STEER_STATES[0]],
    auditDir: tempDir(t, "jev-steer-fresh-"),
  });
  await fresh.loop.step();
  assert.equal(fresh.decideInputs[0].ownerNotes, undefined);
});

test("steer during awaiting_confirmation survives for the decision after the answer", async (t) => {
  const dir = tempDir(t, "jev-steer-confirm-");
  const clock = { now: () => 5000 };
  const run = scriptedLoop({
    decisions: [
      {
        outcome: "confirm",
        action: "ask",
        reason: "unsafe_requires_confirmation",
        proposed: { action: "click_element", target: "e1" },
        question: "Confirm click_element on e1?",
      },
      { outcome: "stop", action: "stop", reason: "done" },
    ],
    states: [
      {
        app: "Settings",
        window_title: "Appearance",
        focused: null,
        elements: [{ id: "e1", role: "switch", label: "Dark mode" }],
      },
      {
        app: "Settings",
        window_title: "Appearance",
        focused: null,
        elements: [{ id: "e1", role: "switch", label: "Dark mode" }],
      },
      {
        app: "Settings",
        window_title: "Appearance",
        focused: null,
        elements: [{ id: "e1", role: "switch", label: "Dark mode" }],
      },
    ],
    auditDir: tempDir(t, "jev-steer-confirm-audit-"),
    clock,
    confirmationChannel: { dir, pollMs: 5, keepAlive: false },
  });
  const running = run.loop.run();
  await waitFor(
    () => readPending(dir) !== null,
    "pending confirmation written",
  );
  assert.equal(run.loop.status, "awaiting_confirmation");
  const pendingBefore = readPending(dir);
  assert.ok(pendingBefore);
  const steered = run.loop.steer("use the sword");
  assert.equal(steered.ok, true);
  assert.equal(steered.withdrawnConfirmId, pendingBefore.confirmId);
  assert.equal(readPending(dir), null);
  const answered = answerConfirm(dir, {
    confirmId: pendingBefore.confirmId,
    ok: true,
    now: 5000,
  });
  assert.equal(answered.refused, true);
  const result = await running;
  assert.equal(result.status, "done");
  assert.equal(result.steps[0].refusal, "withdrawn_by_steer");
  assert.equal(run.decideInputs.length, 2);
  assert.deepEqual(run.decideInputs[1].ownerNotes, ["use the sword"]);
  assert.equal(result.summary.guidance[0], "use the sword");
  const guidance = auditLines(run.audit.path).filter(
    (e) => e.type === "guidance",
  );
  assert.equal(guidance.length, 1);
  assert.equal(guidance[0].text, "use the sword");
});

test("abort while awaiting confirmation stops the run and clears the mailbox", async (t) => {
  const dir = tempDir(t, "jev-abort-confirm-");
  const clock = { now: () => 8000 };
  const run = scriptedLoop({
    decisions: [
      {
        outcome: "confirm",
        action: "ask",
        reason: "unsafe_requires_confirmation",
        proposed: { action: "click_element", target: "e1" },
        question: "Confirm click_element on e1?",
      },
    ],
    states: [
      {
        app: "Settings",
        window_title: "Appearance",
        focused: null,
        elements: [{ id: "e1", role: "button", label: "Apply" }],
      },
    ],
    auditDir: tempDir(t, "jev-abort-confirm-audit-"),
    clock,
    confirmationChannel: { dir, pollMs: 5 },
  });
  const running = run.loop.run();
  await waitFor(
    () => readPending(dir) !== null,
    "pending confirmation written",
  );
  const aborted = run.loop.abort("owner_stop");
  assert.equal(aborted.ok, true);
  const result = await running;
  assert.equal(result.status, "stopped_by_owner");
  assert.equal(result.reason, "owner_stop");
  assert.equal(result.pending, null);
  assert.equal(existsSync(join(dir, PENDING_FILE)), false);
  assert.equal(existsSync(join(dir, ANSWER_FILE)), false);
  assert.equal(run.executeCalls.length, 0);
  const declined = auditLines(run.audit.path).filter(
    (e) => e.type === "confirm" && e.accepted === false,
  );
  assert.equal(declined.length, 1);
  assert.equal(declined[0].reason, "owner_stop");
  assert.equal(run.loop.abort("again").reason, "loop_finished");
});

test("abort during a slow decision drops the decision and executes nothing", async (t) => {
  let releaseDecide = null;
  const run = scriptedLoop({
    states: [STEER_STATES[0], STEER_STATES[1]],
    decisions: [],
    auditDir: tempDir(t, "jev-abort-decide-"),
    decideImpl: () =>
      new Promise((resolve) => {
        releaseDecide = () =>
          resolve({ outcome: "act", action: "read_screen", reason: "x" });
      }),
  });
  const running = run.loop.run();
  await waitFor(() => releaseDecide !== null, "decide called");
  const aborted = run.loop.abort("owner_stop");
  assert.equal(aborted.ok, true);
  releaseDecide();
  const result = await running;
  assert.equal(result.status, "stopped_by_owner");
  assert.equal(result.reason, "owner_stop");
  assert.equal(run.executeCalls.length, 0);
});

// ── voice-status.json ───────────────────────────────────────────────────────

test("writeVoiceStatus writes the exact Desk shape atomically with mode 0600", (t) => {
  const root = tempDir(t, "jev-status-");
  const dir = join(root, "state");
  const updatedAt = "2026-03-01T00:00:05.000Z";
  const { path, status } = writeVoiceStatus(dir, {
    running: true,
    listening: true,
    pid: 4321,
    startedAt: "2026-03-01T00:00:00.000Z",
    updatedAt,
    lastAsk: { text: "x".repeat(500), at: "2026-03-01T00:00:02.000Z" },
    lastReply: { text: "OK.", at: "2026-03-01T00:00:03.000Z" },
    activeSession: {
      goal: "g".repeat(500),
      steps: 3,
      startedAt: "2026-03-01T00:00:01.000Z",
      kind: "game",
      game: "Dune 2",
    },
    pendingConfirmId: "confirm-0123456789abcdef",
    extra: "ignored",
  });
  assert.equal(path, join(dir, VOICE_STATUS_FILE));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const raw = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(Object.keys(raw), [
    "running",
    "listening",
    "listeningReason",
    "connection",
    "pid",
    "startedAt",
    "updatedAt",
    "lastAsk",
    "lastReply",
    "activeSession",
    "pendingConfirmId",
  ]);
  assert.deepEqual(Object.keys(raw.activeSession), [
    "goal",
    "steps",
    "startedAt",
  ]);
  assert.equal(raw.lastAsk.text.length, STATUS_TEXT_MAX);
  assert.equal(raw.activeSession.goal.length, STATUS_TEXT_MAX);
  assert.equal(raw.activeSession.steps, 3);
  assert.equal(raw.activeSession.kind, undefined);
  assert.equal(raw.activeSession.game, undefined);
  assert.equal(raw.extra, undefined);
  assert.deepEqual(Object.keys(status), Object.keys(raw));
  assert.deepEqual(readVoiceStatus(dir), raw);
});

test("voice status normalization clips text, keeps ISO timestamps and nulls missing fields", () => {
  const record = normalizeVoiceStatus(
    {
      running: true,
      listening: false,
      pid: "not-a-number",
      startedAt: 1772323200000,
      updatedAt: 1772323205000,
      lastAsk: { text: "  hello   world  ", at: 1772323201000 },
      lastReply: { text: "" },
      activeSession: {
        goal: "open Calculator",
        steps: -2,
        startedAt: 1772323200000,
      },
      pendingConfirmId: "",
    },
    0,
  );
  assert.deepEqual(record, {
    running: true,
    listening: false,
    listeningReason: null,
    connection: null,
    pid: null,
    startedAt: new Date(1772323200000).toISOString(),
    updatedAt: new Date(1772323205000).toISOString(),
    lastAsk: { text: "hello world", at: new Date(1772323201000).toISOString() },
    lastReply: null,
    activeSession: {
      goal: "open Calculator",
      steps: 0,
      startedAt: new Date(1772323200000).toISOString(),
    },
    pendingConfirmId: null,
  });
  assert.equal(clipText("a".repeat(300)).length, 200);
  assert.equal(clipText(null), "");
  assert.equal(readVoiceStatus(join("/nonexistent", "dir")), null);
});

test("confirmation and status speech helpers describe actions and TTLs", () => {
  assert.equal(
    describeProposal({ action: "click_element", target: "e1" }),
    "click_element e1",
  );
  assert.equal(
    describeProposal({ action: "open_app", name: "Calculator" }),
    "open_app Calculator",
  );
  assert.equal(describeProposal({ action: "key", key: "cmd+q" }), "key cmd+q");
  const pending = {
    confirmId: "confirm-0123456789abcdef",
    goal: "delete the draft",
    proposed: { action: "click_element", target: "e2" },
    label: "Delete",
    expiresAt: 10000,
  };
  assert.equal(
    describePending(pending, 4000),
    'Confirmation needed: click_element e2 "Delete" for goal "delete the draft". Say yes or no within 6 seconds.',
  );
  const text = formatStatusText({
    session: {
      goal: "open Calculator",
      status: "running",
      paused: true,
      steps: 4,
      lastAction: "key cmd+c",
      pending: { question: "Confirm click_element on e1?" },
    },
    pending,
  });
  assert.match(text, /Goal: open Calculator\./);
  assert.match(text, /Status: paused\./);
  assert.match(text, /Steps: 4\./);
  assert.match(text, /Last action: key cmd\+c\./);
  assert.match(text, /Question: Confirm click_element on e1\?/);
  assert.match(text, /Pending confirmation: click_element e2 "Delete"\./);
  assert.match(
    formatStatusText({ session: null, pending: null }),
    /No session is running\./,
  );
  assert.equal(
    sessionSettledSpeech("open Calculator", {
      status: "done",
      reason: "goal_reached",
    }),
    "Done.",
  );
  assert.equal(
    sessionSettledSpeech("open Calculator", { status: "done", reason: "stop" }),
    "Done.",
  );
  assert.equal(
    sessionSettledSpeech("open Calculator", {
      status: "done",
      reason: "goal_reached",
      answer: "Calculator is open.",
    }),
    "Calculator is open.",
  );
  assert.match(
    sessionSettledSpeech("open Calculator", {
      status: "error",
      reason: "decide_error",
    }),
    /decide_error/,
  );
  assert.equal(
    confirmRefusalText("confirmation_expired"),
    "That confirmation expired.",
  );
});

// ── Driver over a fake voice child ──────────────────────────────────────────

test("driver: stop aborts the active session, replies stopped and clears the status feed", async (t) => {
  const h = await startDriver(t);
  h.child.emitAsk({ id: "a1", request: "play Dune 2" });
  await waitFor(() => h.child.answerFor("a1") !== null, "start reply");
  assert.equal(h.child.answerFor("a1"), "On it, starting now.");
  assert.equal(h.sessionRunner.sessions.length, 1);
  const session = h.sessionRunner.sessions[0];
  assert.equal(session.goal, "Play Dune 2");
  assert.equal(session.kind, "computer");
  assert.equal(session.game, null);
  let status = h.readStatus();
  assert.equal(status.activeSession.goal, "Play Dune 2");
  assert.deepEqual(Object.keys(status.activeSession), [
    "goal",
    "steps",
    "startedAt",
  ]);

  h.child.emitAsk({ id: "a2", request: "Стоп!" });
  await waitFor(() => h.child.answerFor("a2") !== null, "stop reply");
  assert.equal(h.child.answerFor("a2"), "Stopped.");
  await waitFor(() => session.aborts.length === 1, "session abort");
  assert.equal(session.aborts[0], "owner_stop");
  await waitFor(() => h.readStatus().activeSession === null, "status cleared");
  status = h.readStatus();
  assert.equal(status.activeSession, null);
  assert.equal(status.pendingConfirmId, null);
  assert.equal(
    session.released.length,
    0,
    "default keep leaves the window open",
  );
  assert.equal(
    h.child.says().some((m) => m.text.startsWith("Stopped:")),
    false,
    "the ask answer is the only stop speech",
  );
});

test("driver: stop with --no-keep releases the session target", async (t) => {
  const h = await startDriver(t, { driver: { keep: false } });
  h.child.emitAsk({ id: "a1", request: "play Doom" });
  await waitFor(() => h.child.answerFor("a1") !== null, "start reply");
  const session = h.sessionRunner.sessions[0];
  h.child.emitAsk({ id: "a2", request: "stop" });
  await waitFor(() => h.child.answerFor("a2") !== null, "stop reply");
  await waitFor(() => session.released.length === 1, "release call");
  assert.deepEqual(session.released[0], { keep: false });
});

test("driver: pause, resume, status and help over EN and RU asks", async (t) => {
  const h = await startDriver(t);
  h.child.emitAsk({ id: "h1", request: "что умеешь?" });
  await waitFor(() => h.child.answerFor("h1") !== null, "help reply");
  assert.equal(h.child.answerFor("h1"), speechFriendly(HELP_TEXT));
  assert.equal(h.driver.status().lastReply.text, clipText(HELP_TEXT));
  assert.match(h.child.answerFor("h1"), /stop, pause, continue, status/);

  h.child.emitAsk({ id: "p0", request: "pause" });
  await waitFor(() => h.child.answerFor("p0") !== null, "pause idle reply");
  assert.equal(h.child.answerFor("p0"), "Nothing is running.");

  h.child.emitAsk({ id: "s1", request: "open Calculator" });
  await waitFor(() => h.child.answerFor("s1") !== null, "start reply");
  const session = h.sessionRunner.sessions[0];
  h.child.emitAsk({ id: "p1", request: "Пауза" });
  await waitFor(() => h.child.answerFor("p1") !== null, "pause reply");
  assert.equal(h.child.answerFor("p1"), "Paused.");
  assert.equal(session.pauses, 1);
  h.child.emitAsk({ id: "r1", request: "продолжай" });
  await waitFor(() => h.child.answerFor("r1") !== null, "resume reply");
  assert.equal(h.child.answerFor("r1"), "Resumed.");
  assert.equal(session.resumes, 1);

  session.statusObj.steps = 3;
  session.statusObj.lastAction = "key cmd+c";
  h.child.emitAsk({ id: "st1", request: "что делаешь?" });
  await waitFor(() => h.child.answerFor("st1") !== null, "status reply");
  const statusText = h.child.answerFor("st1");
  assert.match(statusText, /Goal: open Calculator\./);
  assert.match(statusText, /Steps: 3\./);
  assert.match(statusText, /Last action: key cmd\+c\./);
});

test("driver: free speech steers the active session with a language-matched ack", async (t) => {
  const h = await startDriver(t);
  h.child.emitAsk({ id: "a1", request: "play Dune 2" });
  await waitFor(() => h.child.answerFor("a1") !== null, "start reply");
  const session = h.sessionRunner.sessions[0];
  h.child.emitAsk({ id: "g1", request: "go left" });
  await waitFor(() => h.child.answerFor("g1") !== null, "steer reply");
  assert.equal(h.child.answerFor("g1"), "Got it.");
  assert.deepEqual(session.steers, ["go left"]);
  h.clock.advance(9000);
  h.child.emitAsk({ id: "g2", request: "нажми вправо" });
  await waitFor(() => h.child.answerFor("g2") !== null, "ru steer reply");
  assert.equal(h.child.answerFor("g2"), "Принял.");
  assert.deepEqual(session.steers, ["go left", "нажми вправо"]);
  assert.equal(h.sessionRunner.sessions.length, 1);
});

test("driver: free speech with no session starts one with the spoken goal verbatim", async (t) => {
  const h = await startDriver(t);
  h.child.emitAsk({ id: "s1", request: "open Calculator" });
  await waitFor(() => h.child.answerFor("s1") !== null, "start reply");
  assert.equal(h.child.answerFor("s1"), "On it, starting now.");
  const first = h.sessionRunner.sessions[0];
  assert.equal(first.goal, "open Calculator");
  assert.equal(first.kind, "computer");
  assert.equal(first.game, null);
  assert.equal(h.readStatus().activeSession.goal, "open Calculator");

  h.child.emitAsk({ id: "s2", request: "стоп" });
  await waitFor(() => h.child.answerFor("s2") !== null, "stop reply");

  h.clock.advance(9000);
  h.child.emitAsk({
    id: "s3",
    request: "play Prince of Persia from ~/projects/dosbox/PERSIA",
  });
  await waitFor(() => h.child.answerFor("s3") !== null, "play start reply");
  assert.equal(h.child.answerFor("s3"), "On it, starting now.");
  const second = h.sessionRunner.sessions[1];
  assert.equal(
    second.goal,
    "Play Prince of Persia from ~/projects/dosbox/PERSIA",
  );
  assert.equal(second.kind, "computer");
  assert.equal(second.game, null);
});

test("driver: replacing the goal stops the old session cleanly, awaits settle and starts the new one", async (t) => {
  const runner = makeFakeSessionFactory({ autoSettle: false });
  const h = await startDriver(t, { sessionRunner: runner });
  h.child.emitAsk({ id: "a1", request: "play Dune 2" });
  await waitFor(() => h.child.answerFor("a1") !== null, "first start");
  const first = runner.sessions[0];
  assert.equal(first.goal, "Play Dune 2");

  h.clock.advance(9000);
  h.child.emitAsk({ id: "a2", request: "change game to Prince of Persia" });
  await waitFor(() => first.aborts.length === 1, "old session abort");
  await sleep(30);
  assert.equal(
    runner.sessions.length,
    1,
    "new session waits for the old settle",
  );
  assert.equal(h.child.answerFor("a2"), null);

  first.finish({ status: "stopped_by_owner", reason: "owner_stop", steps: [] });
  await waitFor(() => h.child.answerFor("a2") !== null, "change answer");
  assert.equal(runner.sessions.length, 2);
  assert.equal(h.child.answerFor("a2"), "On it, starting now.");
  const second = runner.sessions[1];
  assert.equal(second.goal, "Play Prince of Persia");
  assert.equal(second.kind, "computer");
  assert.equal(second.game, null);
  assert.equal(
    h.child.says().some((m) => /^Stopped:/.test(m.text)),
    false,
    "an aborted old session does not speak a natural finish",
  );
});

test("driver: explicit new goal and RU new goal replace the active session", async (t) => {
  const h = await startDriver(t);
  h.child.emitAsk({ id: "a1", request: "play Dune 2" });
  await waitFor(() => h.child.answerFor("a1") !== null, "start reply");
  h.clock.advance(9000);
  h.child.emitAsk({ id: "a2", request: "new goal: open Calculator" });
  await waitFor(() => h.child.answerFor("a2") !== null, "new goal reply");
  assert.equal(h.child.answerFor("a2"), "On it, starting now.");
  assert.equal(h.sessionRunner.sessions.length, 2);
  assert.equal(h.sessionRunner.sessions[0].aborts.length, 1);
  assert.equal(h.sessionRunner.sessions[1].goal, "open Calculator");
  assert.equal(h.sessionRunner.sessions[1].kind, "computer");
  h.child.emitAsk({ id: "a3", request: "другая цель: открой блокнот" });
  await waitFor(() => h.child.answerFor("a3") !== null, "ru goal reply");
  assert.equal(h.sessionRunner.sessions.length, 3);
  assert.equal(h.sessionRunner.sessions[2].goal, "открой блокнот");
});

test("driver: stop stays responsive while a change-game transition waits on settle", async (t) => {
  const runner = makeFakeSessionFactory({ autoSettle: false });
  const h = await startDriver(t, { sessionRunner: runner });
  h.child.emitAsk({ id: "a1", request: "play Dune 2" });
  await waitFor(() => h.child.answerFor("a1") !== null, "first start");
  const first = runner.sessions[0];
  h.child.emitAsk({ id: "a2", request: "play Doom" });
  await waitFor(() => first.aborts.length === 1, "old session abort");
  h.child.emitAsk({ id: "a3", request: "stop" });
  await waitFor(() => h.child.answerFor("a3") !== null, "stop reply");
  assert.equal(h.child.answerFor("a3"), "Nothing is running.");
  first.finish({ status: "stopped_by_owner", reason: "owner_stop", steps: [] });
  await waitFor(() => h.child.answerFor("a2") !== null, "cancelled reply");
  assert.equal(h.child.answerFor("a2"), "Cancelled.");
  assert.equal(runner.sessions.length, 1);
});

test("driver: confirmation questions are spoken once and yes/no answers write the mailbox", async (t) => {
  const h = await startDriver(t);
  h.child.emitAsk({ id: "s1", request: "open Calculator" });
  await waitFor(() => h.child.answerFor("s1") !== null, "start reply");
  const confirmId = "confirm-0123456789abcdef";
  const now = h.clock.peek();
  writePending(h.stateDir, {
    runId: "voice-computer-1",
    goal: "turn on dark mode",
    confirmId,
    proposed: { action: "click_element", target: "e1" },
    label: "Dark mode",
    frameSeq: 0,
    askedAt: now,
    expiresAt: now + 60000,
  });
  h.driver.tick();
  const spoken = h.child.says();
  assert.equal(spoken.length, 1);
  assert.match(
    spoken[0].text,
    /^Confirmation needed: click_element e1 "Dark mode"/,
  );
  assert.match(spoken[0].text, /Say yes or no within 60 seconds\./);
  assert.equal(h.readStatus().pendingConfirmId, confirmId);
  h.driver.tick();
  assert.equal(
    h.child.says().length,
    1,
    "the same question is not spoken twice",
  );

  h.child.emitAsk({ id: "yes1", request: "да" });
  await waitFor(() => h.child.answerFor("yes1") !== null, "yes reply");
  assert.equal(h.child.answerFor("yes1"), "Confirmed.");
  const answer = readAnswer(h.stateDir);
  assert.equal(answer.confirmId, confirmId);
  assert.equal(answer.ok, true);
  assert.equal(Number.isFinite(answer.at), true);

  clearAnswer(h.stateDir);
  clearPending(h.stateDir);
  h.driver.tick();
  assert.equal(h.readStatus().pendingConfirmId, null);

  const secondId = "confirm-fedcba9876543210";
  writePending(h.stateDir, {
    runId: "voice-computer-1",
    goal: "turn on dark mode",
    confirmId: secondId,
    proposed: { action: "click_element", target: "e2" },
    label: "Send",
    frameSeq: 1,
    askedAt: h.clock.peek(),
    expiresAt: h.clock.peek() + 60000,
  });
  h.driver.tick();
  assert.equal(h.child.says().length, 2);
  h.child.emitAsk({ id: "no1", request: "нет" });
  await waitFor(() => h.child.answerFor("no1") !== null, "no reply");
  assert.equal(h.child.answerFor("no1"), "Declined.");
  const declined = readAnswer(h.stateDir);
  assert.equal(declined.confirmId, secondId);
  assert.equal(declined.ok, false);

  h.child.emitAsk({ id: "yes2", request: "yes" });
  await waitFor(() => h.child.answerFor("yes2") !== null, "already answered");
  assert.equal(
    h.child.answerFor("yes2"),
    "That confirmation was already answered.",
  );
});

test("driver: a yes or no with no pending confirmation answers without writing files", async (t) => {
  const h = await startDriver(t);
  h.child.emitAsk({ id: "y0", request: "yes" });
  await waitFor(() => h.child.answerFor("y0") !== null, "no pending reply");
  assert.equal(h.child.answerFor("y0"), "There is no pending confirmation.");
  assert.equal(existsSync(join(h.stateDir, ANSWER_FILE)), false);
});

test("driver: an expired confirmation is spoken once and a late yes is refused", async (t) => {
  const h = await startDriver(t);
  const confirmId = "confirm-aaaaaaaaaaaaaaaa";
  const now = h.clock.peek();
  writePending(h.stateDir, {
    runId: "voice-computer-1",
    goal: "open Calculator",
    confirmId,
    proposed: { action: "click_element", target: "e1" },
    label: "Apply",
    frameSeq: 0,
    askedAt: now,
    expiresAt: now + 1000,
  });
  h.clock.advance(5000);
  h.driver.tick();
  const says = h.child.says();
  assert.equal(says.length, 1);
  assert.match(says[0].text, /^Confirmation expired:/);
  assert.equal(h.readStatus().pendingConfirmId, confirmId);
  h.driver.tick();
  assert.equal(h.child.says().length, 1, "expiry is spoken once per id");

  h.child.emitAsk({ id: "late", request: "да" });
  await waitFor(() => h.child.answerFor("late") !== null, "late reply");
  assert.equal(h.child.answerFor("late"), "That confirmation expired.");
  assert.equal(existsSync(join(h.stateDir, ANSWER_FILE)), false);
  clearPending(h.stateDir);
  h.driver.tick();
  assert.equal(h.readStatus().pendingConfirmId, null);
});

test("driver: an answer written elsewhere (CLI or Desk) clears the pending status", async (t) => {
  const h = await startDriver(t);
  const confirmId = "confirm-bbbbbbbbbbbbbbbb";
  const now = h.clock.peek();
  writePending(h.stateDir, {
    runId: "voice-computer-1",
    goal: "open Calculator",
    confirmId,
    proposed: { action: "open_app", name: "Calculator" },
    label: null,
    frameSeq: 0,
    askedAt: now,
    expiresAt: now + 60000,
  });
  h.driver.tick();
  assert.equal(h.readStatus().pendingConfirmId, confirmId);
  const answer = answerConfirm(h.stateDir, {
    confirmId,
    ok: true,
    now: h.clock.peek(),
  });
  assert.equal(answer.refused, undefined);
  clearPending(h.stateDir);
  clearAnswer(h.stateDir);
  h.driver.tick();
  assert.equal(h.readStatus().pendingConfirmId, null);
});

test("driver: natural session finish speaks a summary via say and clears the session", async (t) => {
  const h = await startDriver(t);
  h.child.emitAsk({ id: "a1", request: "open Calculator" });
  await waitFor(() => h.child.answerFor("a1") !== null, "start reply");
  const session = h.sessionRunner.sessions[0];
  session.statusObj.steps = 2;
  h.driver.tick();
  assert.equal(h.readStatus().activeSession.steps, 2);
  session.finish({
    status: "done",
    reason: "goal_reached",
    steps: [{ action: "stop" }, { action: "stop" }],
  });
  await waitFor(() => h.child.says().length === 1, "finish say");
  assert.equal(h.child.says()[0].text, "Done.");
  assert.equal(h.readStatus().activeSession, null);
  await waitFor(() => h.readStatus().activeSession === null, "status cleared");
  const settled = h.events("voice_session_settled");
  assert.equal(settled.length, 1);
  assert.equal(settled[0].data.status, "done");
});

test("driver: a long controller step does not block reading the next ask", async (t) => {
  const h = await startDriver(t);
  h.child.emitAsk({ id: "a1", request: "open Calculator" });
  h.child.emitAsk({ id: "a2", request: "status" });
  await waitFor(() => h.child.answerFor("a2") !== null, "status answered fast");
  assert.match(h.child.answerFor("a2"), /Goal: open Calculator|No session/);
  await waitFor(() => h.child.answerFor("a1") !== null, "start answered");
  assert.equal(h.child.answerFor("a1"), "On it, starting now.");
});

test("driver: child exit shuts down the session and writes a not-running status", async (t) => {
  const h = await startDriver(t);
  h.child.emitAsk({ id: "a1", request: "open Calculator" });
  await waitFor(() => h.child.answerFor("a1") !== null, "start reply");
  const session = h.sessionRunner.sessions[0];
  h.child.exit(1, null);
  const result = await h.driver.done;
  assert.equal(result.ok, false);
  assert.equal(result.reason, "voice_child_exited");
  assert.equal(result.code, 1);
  await waitFor(() => session.aborts.length === 1, "session aborted on exit");
  const status = h.readStatus();
  assert.equal(status.running, false);
  assert.equal(status.listening, false);
  assert.equal(status.activeSession, null);
  assert.equal(h.events("voice_child_exit").length, 1);
});

test("driver: shutdown sends stop to the child, closes the session and clears the feed", async (t) => {
  const h = await startDriver(t);
  h.child.emitAsk({ id: "a1", request: "open Calculator" });
  await waitFor(() => h.child.answerFor("a1") !== null, "start reply");
  const session = h.sessionRunner.sessions[0];
  const result = await h.driver.shutdown("test_stop");
  assert.equal(result.ok, true);
  assert.equal(result.reason, "test_stop");
  assert.equal(session.aborts.length, 1);
  assert.equal(
    h.child.sent.some((m) => m.type === "stop"),
    true,
    "the driver asks the voice child to stop",
  );
  const status = h.readStatus();
  assert.equal(status.running, false);
  assert.equal(status.listening, false);
  assert.equal(status.activeSession, null);
  assert.equal(status.pendingConfirmId, null);
});

test("driver: voice-status.json stays fresh, clipped and key-free across ask, reply and session", async (t) => {
  const h = await startDriver(t);
  const initial = h.readStatus();
  assert.equal(initial.running, true);
  assert.equal(initial.listening, false);
  assert.equal(initial.pid, process.pid);
  assert.equal(Number.isInteger(initial.pid), true);
  assert.equal(typeof initial.startedAt, "string");
  assert.equal(typeof initial.updatedAt, "string");
  assert.equal(Number.isNaN(Date.parse(initial.startedAt)), false);
  assert.equal(initial.lastAsk, null);
  assert.equal(initial.lastReply, null);
  assert.equal(initial.activeSession, null);
  assert.equal(initial.pendingConfirmId, null);

  const long = `open Calculator ${"x".repeat(400)}`;
  h.child.emitAsk({ id: "a1", request: long });
  await waitFor(() => h.child.answerFor("a1") !== null, "start reply");
  const after = h.readStatus();
  assert.equal(after.lastAsk.text.length, STATUS_TEXT_MAX);
  assert.equal(after.lastReply.text, "On it, starting now.");
  assert.equal(JSON.stringify(after).includes(long), false);
  assert.equal(JSON.stringify(after).includes("test-key"), false);
  assert.equal(after.activeSession.goal.length, STATUS_TEXT_MAX);
  assert.equal(after.activeSession.steps, 0);
  assert.equal(readFileSync(h.statusFile, "utf8").includes("test-key"), false);
  const logText = readFileSync(join(h.dir, "driver.log"), "utf8");
  assert.match(logText, /voice_ask/);
  assert.match(logText, /voice_session_started/);
  assert.equal(logText.includes(long), false, "long spoken text is not logged");
  assert.equal(logText.includes("test-key"), false);
});

// ── Guidance through the real loop from the driver ─────────────────────────

test("driver guidance reaches a real loop decision and lands in the run audit", async (t) => {
  const dir = tempDir(t, "jev-voice-loop-");
  const voiceDir = join(dir, "voice");
  const stateDir = join(dir, "state");
  const runsDir = join(dir, "runs");
  mkdirSync(voiceDir, { recursive: true });
  const child = new FakeVoiceChild();
  let releasePerceive = null;
  let frameCount = 0;
  const decideInputs = [];
  const hold = new Promise((resolve) => {
    releasePerceive = resolve;
  });
  let loopResult = null;
  let auditPath = null;
  const perceive = async () => {
    if (frameCount === 1) await hold;
    const seq = frameCount++;
    return {
      state: {
        app: "Finder",
        window_title: `Window ${seq}`,
        focused: null,
        elements: [],
      },
      frame: { seq },
    };
  };
  const decide = (input) => {
    decideInputs.push(input);
    if (decideInputs.length === 1) {
      return { outcome: "act", action: "read_screen", reason: "model_choice" };
    }
    return { outcome: "stop", action: "stop", reason: "done" };
  };
  const executor = {
    execute: async (args) => ({
      ok: true,
      status: "executed",
      kind: args?.decision?.action ?? "read_screen",
      action: args?.decision?.action ?? "read_screen",
      intentId: `intent-${frameCount}`,
      params: {},
      frameSeq: args?.frame?.seq ?? null,
    }),
    verifyEffect: () => ({ verified: true, reason: "no_os_effect" }),
  };
  const sessionRunner = (ctx) => {
    const audit = createAuditLog({ dir: runsDir, runId: "voice-loop-run" });
    auditPath = audit.path;
    const loop = createControllerLoop({
      goal: ctx.goal,
      runId: "voice-loop-run",
      perceive,
      decide,
      executor,
      audit,
      limits: { maxSteps: 5 },
      confirmationChannel: { dir: stateDir, pollMs: 5 },
    });
    let settleFn = null;
    const settled = new Promise((resolve) => {
      settleFn = resolve;
    });
    const session = {
      goal: ctx.goal,
      kind: ctx.kind,
      game: ctx.game,
      startedAt: ctx.startedAt,
      settled,
      steer: (text) => loop.steer(text),
      abort: (reason) => loop.abort(reason),
      pause: () => {},
      resume: () => {},
      release: () => ({ ok: true }),
      status: () => {
        const snap = loop.result();
        return {
          status: snap.status,
          paused: false,
          steps: snap.steps.length,
          lastAction:
            snap.steps.length > 0
              ? snap.steps[snap.steps.length - 1].action
              : null,
          pending: snap.pending ?? null,
          question: snap.question ?? null,
        };
      },
    };
    loop.run().then((result) => {
      loopResult = result;
      settleFn(result);
    });
    return session;
  };
  const driver = await createVoiceDriver({
    voiceDir,
    stateDir,
    runsDir,
    env: minimalEnv(dir, { FISH_API_KEY: "test-key" }),
    fishKey: "test-key",
    pollMs: 5,
    childFactory: () => child,
    sessionRunner,
    chatDecider: deterministicDecider,
    config: {
      ...defaultConfig(),
      voice: { ...defaultConfig().voice, acks: "echo" },
    },
    log: () => {},
    logFile: join(dir, "driver.log"),
    childStopTimeoutMs: 80,
    childKillTimeoutMs: 40,
  });
  t.after(async () => {
    try {
      await driver.shutdown("test_done");
    } catch {
      /* already stopped */
    }
  });

  child.emitAsk({ id: "a1", request: "open Calculator" });
  await waitFor(() => child.answerFor("a1") !== null, "start reply");
  await waitFor(() => decideInputs.length === 1, "first decision");
  assert.equal(decideInputs[0].ownerNotes, undefined);

  child.emitAsk({ id: "g1", request: "go left" });
  await waitFor(() => child.answerFor("g1") !== null, "steer ack");
  assert.equal(child.answerFor("g1"), "Got it.");
  releasePerceive();
  await waitFor(() => loopResult !== null, "loop finished");
  await waitFor(() => child.says().length === 1, "finish say");
  assert.equal(child.says()[0].text, "Done.");
  assert.equal(decideInputs.length, 2);
  assert.deepEqual(decideInputs[1].ownerNotes, ["go left"]);
  assert.deepEqual(loopResult.summary.guidance, ["go left"]);
  const entries = auditLines(auditPath);
  const guidance = entries.filter((e) => e.type === "guidance");
  assert.equal(guidance.length, 1);
  assert.equal(guidance[0].text, "go left");
  assert.equal(guidance[0].frameSeq, 0);
  assert.equal(Number.isFinite(guidance[0].at), true);
});

// ── Missing key, paths and plan ─────────────────────────────────────────────

test("resolveFishKey prefers the environment, reads zshenv, and reports no key cleanly", () => {
  assert.deepEqual(
    resolveFishKey({ env: { FISH_API_KEY: "fish-env-value" }, zshenvText: "" }),
    { key: "fish-env-value", source: "env" },
  );
  assert.deepEqual(
    resolveFishKey({
      env: {},
      zshenvText: "export PATH=/bin\nexport FISH_API_KEY='fish-zsh-value'\n",
    }),
    { key: "fish-zsh-value", source: "zshenv" },
  );
  assert.deepEqual(resolveFishKey({ env: {}, zshenvText: "" }), {
    key: null,
    source: null,
  });
});

test("path helpers resolve voice, state and runs directories", (t) => {
  const dir = tempDir(t, "jev-voice-paths-");
  const env = minimalEnv(dir);
  assert.equal(resolveVoiceDir({ env }), join(dir, "braid", "voice"));
  assert.equal(
    resolveVoiceDir({ env, voiceDir: join(dir, "custom") }),
    join(dir, "custom"),
  );
  assert.equal(
    resolveVoiceStateDir({ env, config: defaultConfig() }),
    join(dir, "braid", "controller"),
  );
  assert.equal(
    resolveVoiceStateDir({ env, stateDir: join(dir, "s") }),
    join(dir, "s"),
  );
});

test("runVoiceDriver refuses a missing key without spawning a child", async (t) => {
  const dir = tempDir(t, "jev-voice-nokey-");
  let spawned = false;
  const result = await runVoiceDriver({
    env: minimalEnv(dir),
    zshenvText: "",
    voiceDir: join(dir, "voice"),
    stateDir: join(dir, "state"),
    runsDir: join(dir, "runs"),
    voiceClientPath: join(MODULE_DIR, "..", "voice", "fish-realtime-voice.mjs"),
    childFactory: () => {
      spawned = true;
      return new FakeVoiceChild();
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.refused, true);
  assert.equal(result.reason, "missing_fish_api_key");
  assert.match(result.error, /FISH_API_KEY/);
  assert.equal(spawned, false);
  assert.equal(JSON.stringify(result).includes("fish-key"), false);
});

test("requiresFishKey asks for the key only on the Fish client path", () => {
  const fish = join(MODULE_DIR, "..", "voice", "fish-realtime-voice.mjs");
  const local = join(MODULE_DIR, "..", "voice", "local-voice-client.mjs");
  assert.equal(defaultVoiceClientPath({ env: {} }), local);
  assert.equal(
    defaultVoiceClientPath({
      env: {},
      config: { voice: { mode: "realtime" } },
    }),
    fish,
  );
  assert.equal(
    defaultVoiceClientPath({
      env: {},
      config: { voice: { mode: "local" } },
    }),
    local,
  );
  assert.equal(requiresFishKey(fish), true);
  assert.equal(
    requiresFishKey(
      defaultVoiceClientPath({
        env: { FISH_VOICE_CLIENT: "/opt/local-voice-client.mjs" },
      }),
    ),
    false,
  );
  assert.equal(
    requiresFishKey(join(MODULE_DIR, "..", "voice", "local-voice-client.mjs")),
    false,
  );
  assert.equal(requiresFishKey(""), true);
  assert.equal(requiresFishKey(null), true);
});

test("runVoiceDriver starts a local client without FISH_API_KEY", async (t) => {
  const dir = tempDir(t, "jev-voice-local-");
  const child = new FakeVoiceChild();
  let seen = null;
  const result = await runVoiceDriver({
    env: minimalEnv(dir, {
      FISH_VOICE_CLIENT: join(dir, "local-voice-client.mjs"),
    }),
    zshenvText: "",
    voiceDir: join(dir, "voice"),
    stateDir: join(dir, "state"),
    runsDir: join(dir, "runs"),
    childFactory: (args) => {
      seen = args;
      process.nextTick(() => child.exit(0, null));
      return child;
    },
    logFile: join(dir, "driver.log"),
    childStopTimeoutMs: 50,
  });
  assert.ok(seen);
  assert.equal(seen.clientPath, join(dir, "local-voice-client.mjs"));
  assert.equal(seen.env.FISH_API_KEY, undefined);
  assert.equal(result.refused, undefined);
  assert.equal(result.reason, "voice_child_exited");
  assert.equal(result.plan.keyRequired, false);
});

test("runVoiceDriver still refuses a Fish client path without FISH_API_KEY", async (t) => {
  const dir = tempDir(t, "jev-voice-fish-nokey-");
  let spawned = false;
  const result = await runVoiceDriver({
    env: minimalEnv(dir, {
      FISH_VOICE_CLIENT: join(
        MODULE_DIR,
        "..",
        "voice",
        "fish-realtime-voice.mjs",
      ),
    }),
    zshenvText: "",
    voiceDir: join(dir, "voice"),
    stateDir: join(dir, "state"),
    runsDir: join(dir, "runs"),
    childFactory: () => {
      spawned = true;
      return new FakeVoiceChild();
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.refused, true);
  assert.equal(result.reason, "missing_fish_api_key");
  assert.equal(spawned, false);
  assert.equal(result.plan.keyRequired, true);
});

test("createVoiceDriver refuses the default Fish client without a key and accepts a local path", async (t) => {
  const dir = tempDir(t, "jev-voice-gate-");
  const base = {
    voiceDir: join(dir, "voice"),
    stateDir: join(dir, "state"),
    runsDir: join(dir, "runs"),
    zshenvText: "",
    childFactory: () => new FakeVoiceChild(),
    logFile: join(dir, "driver.log"),
    childStopTimeoutMs: 50,
  };
  await assert.rejects(
    createVoiceDriver({
      ...base,
      env: minimalEnv(dir),
      voiceClientPath: join(
        MODULE_DIR,
        "..",
        "voice",
        "fish-realtime-voice.mjs",
      ),
    }),
    (err) => err?.code === "missing_fish_api_key",
  );
  const child = new FakeVoiceChild();
  const driver = await createVoiceDriver({
    ...base,
    env: minimalEnv(dir, {
      FISH_VOICE_CLIENT: join(dir, "local-voice-client.mjs"),
    }),
    voiceClientPath: join(dir, "local-voice-client.mjs"),
    childFactory: () => child,
    pollMs: 5,
  });
  assert.equal(driver.status().running, true);
  await driver.shutdown("done");
});

test("runVoice CLI live path starts a local client without a key and still refuses the Fish client", async (t) => {
  const dir = tempDir(t, "jev-voice-cli-local-");
  const child = new FakeVoiceChild();
  let spawned = null;
  const resultPromise = runVoice(
    [
      "--enable",
      "--voice-dir",
      join(dir, "voice"),
      "--state-dir",
      join(dir, "state"),
      "--runs-dir",
      join(dir, "runs"),
      "--json",
    ],
    {
      env: minimalEnv(dir, {
        FISH_VOICE_CLIENT: join(dir, "local-voice-client.mjs"),
      }),
      zshenvText: "",
      log: () => {},
      logFile: join(dir, "driver.log"),
      childFactory: (args) => {
        spawned = args;
        return child;
      },
      sessionRunner: makeFakeSessionFactory(),
      now: makeClock().now,
      pollMs: 5,
    },
  );
  await waitFor(() => spawned !== null, "local child spawn");
  assert.equal(spawned.clientPath, join(dir, "local-voice-client.mjs"));
  assert.equal(spawned.env.FISH_API_KEY, undefined);
  child.exit(0, null);
  const result = await resultPromise;
  assert.equal(result.refused, undefined);
  assert.equal(result.reason, "voice_child_exited");
  assert.equal(result.plan.keyRequired, false);

  const refused = await runVoice(
    [
      "--enable",
      "--voice-dir",
      join(dir, "voice"),
      "--state-dir",
      join(dir, "state"),
      "--runs-dir",
      join(dir, "runs"),
      "--json",
    ],
    {
      env: minimalEnv(dir, {
        FISH_VOICE_CLIENT: join(
          MODULE_DIR,
          "..",
          "voice",
          "fish-realtime-voice.mjs",
        ),
      }),
      zshenvText: "",
      log: () => {},
      childFactory: () => {
        throw new Error("missing key must not spawn");
      },
    },
  );
  assert.equal(refused.refused, true);
  assert.equal(refused.reason, "missing_fish_api_key");
});

test("runVoiceDriver spawns the injected child factory with the voice environment", async (t) => {
  const dir = tempDir(t, "jev-voice-spawn-");
  const child = new FakeVoiceChild();
  let seen = null;
  const result = await runVoiceDriver({
    env: minimalEnv(dir, {
      FISH_VOICE_CLIENT: join(
        MODULE_DIR,
        "..",
        "voice",
        "fish-realtime-voice.mjs",
      ),
    }),
    zshenvText: "export FISH_API_KEY='fish-zsh-value'\n",
    voiceDir: join(dir, "voice"),
    stateDir: join(dir, "state"),
    runsDir: join(dir, "runs"),
    childFactory: (args) => {
      seen = args;
      process.nextTick(() => child.exit(0, null));
      return child;
    },
    logFile: join(dir, "driver.log"),
    childStopTimeoutMs: 50,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "voice_child_exited");
  assert.ok(seen);
  assert.equal(seen.env.FISH_VOICE_DIR, join(dir, "voice"));
  assert.equal(seen.env.FISH_API_KEY, "fish-zsh-value");
  assert.match(seen.clientPath, /fish-realtime-voice\.mjs$/);
  assert.equal(seen.nodePath, process.execPath);
});

test("driver IPC logs land in the voice directory by default", async (t) => {
  const h = await startDriver(t, { driver: { logFile: null } });
  h.child.emitAsk({ id: "a1", request: "help" });
  await waitFor(() => h.child.answerFor("a1") !== null, "help reply");
  await h.shutdown?.();
  const logPath = join(h.voiceDir, VOICE_DRIVER_LOG);
  assert.equal(existsSync(logPath), true);
  const text = readFileSync(logPath, "utf8");
  assert.match(text, /voice_ask/);
  assert.match(text, /voice_reply/);
  assert.equal(text.includes("test-key"), false);
});

// ── CLI ─────────────────────────────────────────────────────────────────────

test("runVoice --dry-run prints the plan, never the key, and spawns nothing", async (t) => {
  const dir = tempDir(t, "jev-voice-cli-");
  const lines = [];
  const result = await runVoice(
    [
      "--dry-run",
      "--json",
      "--voice-dir",
      join(dir, "voice"),
      "--state-dir",
      join(dir, "state"),
      "--runs-dir",
      join(dir, "runs"),
      "--max-steps",
      "7",
    ],
    {
      env: minimalEnv(dir, { FISH_API_KEY: "fish-cli-secret" }),
      zshenvText: "",
      log: (line) => lines.push(String(line)),
      childFactory: () => {
        throw new Error("dry run must not spawn a child");
      },
    },
  );
  assert.equal(result.dryRun, true);
  const printed = JSON.parse(lines.join("\n"));
  assert.equal(printed.dryRun, true);
  assert.equal(printed.voiceDir, join(dir, "voice"));
  assert.equal(printed.stateDir, join(dir, "state"));
  assert.equal(printed.runsDir, join(dir, "runs"));
  assert.equal(printed.keyPresent, true);
  assert.equal(printed.keySource, "env");
  assert.equal(printed.enable, false);
  assert.equal(printed.maxSteps, 7);
  assert.equal(printed.voiceClientExists, true);
  assert.match(printed.voiceClient, /local-voice-client\.mjs$/);
  assert.equal(printed.keyRequired, false);
  assert.equal(JSON.stringify(printed).includes("fish-cli-secret"), false);
  assert.deepEqual(printed.ipc, { in: ["ask"], out: ["answer", "say"] });
});

test("runVoice --dry-run without a key exits cleanly with keyPresent false", async (t) => {
  const dir = tempDir(t, "jev-voice-cli-nokey-");
  const lines = [];
  const result = await runVoice(["--dry-run", "--json"], {
    env: minimalEnv(dir),
    zshenvText: "",
    log: (line) => lines.push(String(line)),
  });
  assert.equal(result.dryRun, true);
  const printed = JSON.parse(lines.join("\n"));
  assert.equal(printed.keyPresent, false);
  assert.equal(printed.keySource, null);
  assert.equal(printed.voiceClientExists, true);
});

test("runVoice live path refuses live_disabled and a missing key before any child", async (t) => {
  const dir = tempDir(t, "jev-voice-cli-live-");
  const logs = [];
  const disabled = await runVoice(["--voice-dir", join(dir, "v")], {
    env: minimalEnv(dir, { FISH_API_KEY: "fish-secret" }),
    zshenvText: "",
    log: (line) => logs.push(String(line)),
    childFactory: () => {
      throw new Error("live_disabled must not spawn");
    },
  });
  assert.equal(disabled.refused, true);
  assert.equal(disabled.reason, "live_disabled");

  logs.length = 0;
  const noKey = await runVoice(
    [
      "--enable",
      "--voice-dir",
      join(dir, "v"),
      "--state-dir",
      join(dir, "s"),
      "--runs-dir",
      join(dir, "r"),
    ],
    {
      env: minimalEnv(dir, {
        FISH_VOICE_CLIENT: join(
          MODULE_DIR,
          "..",
          "voice",
          "fish-realtime-voice.mjs",
        ),
      }),
      zshenvText: "",
      log: (line) => logs.push(String(line)),
      childFactory: () => {
        throw new Error("missing key must not spawn");
      },
    },
  );
  assert.equal(noKey.refused, true);
  assert.equal(noKey.reason, "missing_fish_api_key");
  assert.equal(JSON.stringify(logs).includes("fish-secret"), false);
});

test("runVoice live path drives the injected child and session runner to shutdown", async (t) => {
  const dir = tempDir(t, "jev-voice-cli-run-");
  const child = new FakeVoiceChild();
  const runner = makeFakeSessionFactory();
  const originalFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => {
    fetched += 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                action: "goal.new",
                text: "",
                goal: "open Calculator",
              }),
            },
          },
        ],
      }),
    };
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const resultPromise = runVoice(
    [
      "--enable",
      "--voice-dir",
      join(dir, "voice"),
      "--state-dir",
      join(dir, "state"),
      "--runs-dir",
      join(dir, "runs"),
      "--json",
    ],
    {
      env: minimalEnv(dir, {
        FISH_API_KEY: "fish-run-secret",
        AGENT_ZERO_API_KEY_P0: "test-llm-key",
      }),
      zshenvText: "",
      configPath: (() => {
        const p = join(dir, "voice-echo-config.json");
        writeFileSync(p, JSON.stringify({ voice: { acks: "echo" } }));
        return p;
      })(),
      log: () => {},
      logFile: join(dir, "driver.log"),
      childFactory: () => child,
      sessionRunner: runner,
      now: makeClock().now,
      pollMs: 5,
    },
  );
  const driver = await (async () => {
    // The driver is created synchronously inside runVoice; wait for the child
    // to receive the first ask.
    await sleep(20);
    return null;
  })();
  assert.equal(driver, null);
  child.emitAsk({ id: "a1", request: "open Calculator" });
  await waitFor(() => child.answerFor("a1") !== null, "start reply");
  assert.equal(runner.sessions.length, 1);
  assert.equal(fetched, 1);
  const status = readVoiceStatus(join(dir, "state"));
  assert.equal(status.activeSession.goal, "open Calculator");
  child.emitAsk({ id: "a2", request: "stop" });
  await waitFor(() => child.answerFor("a2") !== null, "stop reply");
  child.exit(0, null);
  const result = await resultPromise;
  assert.equal(result.ok, false);
  assert.equal(result.reason, "voice_child_exited");
  assert.equal(result.plan.voiceDir, join(dir, "voice"));
  assert.equal(JSON.stringify(result).includes("fish-run-secret"), false);
});

test("CLI voice --dry-run subprocess exits 0 and prints the plan", (t) => {
  const dir = tempDir(t, "jev-voice-subproc-");
  const env = minimalEnv(dir, { FISH_API_KEY: "fish-proc-secret" });
  const proc = spawnSync(
    process.execPath,
    [
      CLI,
      "voice",
      "--dry-run",
      "--json",
      "--voice-dir",
      join(dir, "voice"),
      "--state-dir",
      join(dir, "state"),
      "--runs-dir",
      join(dir, "runs"),
    ],
    { env, encoding: "utf8", timeout: 20000 },
  );
  assert.equal(proc.status, 0, proc.stderr);
  const plan = JSON.parse(proc.stdout);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.keyPresent, true);
  assert.equal(plan.keySource, "env");
  assert.equal(plan.voiceClientExists, true);
  assert.equal(proc.stdout.includes("fish-proc-secret"), false);

  const noKeyEnv = minimalEnv(dir);
  const noKey = spawnSync(
    process.execPath,
    [CLI, "voice", "--dry-run", "--json", "--voice-dir", join(dir, "voice")],
    { env: noKeyEnv, encoding: "utf8", timeout: 20000 },
  );
  assert.equal(noKey.status, 0, noKey.stderr);
  const noKeyPlan = JSON.parse(noKey.stdout);
  assert.equal(noKeyPlan.keyPresent, false);

  const usage = spawnSync(process.execPath, [CLI, "--help"], {
    env,
    encoding: "utf8",
    timeout: 20000,
  });
  assert.equal(usage.status, 0);
  assert.match(usage.stdout, /voice \[--voice-dir <dir>\]/);
  assert.match(USAGE, /voice \[--voice-dir <dir>\]/);
});

test("voice --dry-run reports live_enabled from the config and keeps defaults", async (t) => {
  const dir = tempDir(t, "jev-voice-plan-");
  const config = defaultConfig();
  const plan = buildVoicePlan({
    voiceDir: join(dir, "voice"),
    stateDir: join(dir, "state"),
    runsDir: join(dir, "runs"),
    voiceClientPath: join(dir, "missing-client.mjs"),
    keyResult: { key: "x", source: "env" },
    config,
    enable: false,
    maxSteps: null,
    keep: false,
  });
  assert.equal(plan.liveEnabled, false);
  assert.equal(plan.voiceClientExists, false);
  assert.equal(plan.maxSteps, 40);
  assert.equal(plan.keep, false);
  assert.equal(plan.statusFile, join(dir, "state", VOICE_STATUS_FILE));
  assert.equal(plan.keyPresent, true);
  assert.equal(DEFAULT_POLL_MS, 250);
});

// ── Planted tamper controls ─────────────────────────────────────────────────

async function loadMutatedVoice(t, source) {
  const dir = tempDir(t, "jev-voice-tamper-");
  const remapped = source.replace(
    /from\s+"\.\/([^"]+)"/g,
    (_, rel) => `from "${pathToFileURL(join(MODULE_DIR, rel)).href}"`,
  );
  const target = join(dir, "voice-mutant.mjs");
  writeFileSync(target, remapped);
  return import(pathToFileURL(target).href);
}

test("tamper controls: dropping the steer call or the mailbox write reddens the driver tests", async (t) => {
  const source = readFileSync(join(MODULE_DIR, "voice.mjs"), "utf8");
  const baseline = await loadMutatedVoice(t, source);

  // Baseline: steering reaches the session and yes writes the mailbox.
  {
    const dir = tempDir(t, "jev-voice-tamper-base-");
    const child = new FakeVoiceChild();
    const runner = makeFakeSessionFactory();
    const driver = await baseline.createVoiceDriver({
      voiceDir: join(dir, "voice"),
      stateDir: join(dir, "state"),
      runsDir: join(dir, "runs"),
      env: minimalEnv(dir, { FISH_API_KEY: "test-key" }),
      fishKey: "test-key",
      pollMs: 5,
      childFactory: () => child,
      sessionRunner: runner,
      chatDecider: deterministicDecider,
      config: {
        ...defaultConfig(),
        voice: { ...defaultConfig().voice, acks: "echo" },
      },
      log: () => {},
      logFile: join(dir, "driver.log"),
      childStopTimeoutMs: 50,
    });
    child.emitAsk({ id: "a1", request: "play Dune 2" });
    await waitFor(() => child.answerFor("a1") !== null, "baseline start");
    child.emitAsk({ id: "g1", request: "go left" });
    await waitFor(() => child.answerFor("g1") !== null, "baseline steer");
    assert.deepEqual(runner.sessions[0].steers, ["go left"]);
    const confirmId = "confirm-1111111111111111";
    writePending(join(dir, "state"), {
      runId: "r",
      goal: "g",
      confirmId,
      proposed: { action: "click_element", target: "e1" },
      label: null,
      frameSeq: 0,
      askedAt: Date.now(),
      expiresAt: Date.now() + 60000,
    });
    child.emitAsk({ id: "y1", request: "yes" });
    await waitFor(() => child.answerFor("y1") !== null, "baseline yes");
    assert.equal(readAnswer(join(dir, "state")).ok, true);
    await driver.shutdown("done");
  }

  // Mutant 1: the steering call is dropped, so the spoken guidance never
  // reaches the loop.
  const steerLine = source
    .split("\n")
    .find(
      (line) => line.trim() === "steerResult = active.steer?.(route.text);",
    );
  assert.ok(steerLine, "the steer call text must exist");
  const steerIndent = steerLine.slice(0, steerLine.indexOf("steerResult"));
  const noSteer = await loadMutatedVoice(
    t,
    source.replace(steerLine, `${steerIndent}steerResult = { ok: true };`),
  );
  {
    const dir = tempDir(t, "jev-voice-tamper-nosteer-");
    const child = new FakeVoiceChild();
    const runner = makeFakeSessionFactory();
    const driver = await noSteer.createVoiceDriver({
      voiceDir: join(dir, "voice"),
      stateDir: join(dir, "state"),
      runsDir: join(dir, "runs"),
      env: minimalEnv(dir, { FISH_API_KEY: "test-key" }),
      fishKey: "test-key",
      pollMs: 5,
      childFactory: () => child,
      sessionRunner: runner,
      chatDecider: deterministicDecider,
      config: {
        ...defaultConfig(),
        voice: { ...defaultConfig().voice, acks: "echo" },
      },
      log: () => {},
      logFile: join(dir, "driver.log"),
      childStopTimeoutMs: 50,
    });
    child.emitAsk({ id: "a1", request: "play Dune 2" });
    await waitFor(() => child.answerFor("a1") !== null, "mutant start");
    child.emitAsk({ id: "g1", request: "go left" });
    await waitFor(() => child.answerFor("g1") !== null, "mutant steer");
    assert.deepEqual(runner.sessions[0].steers, []);
    await driver.shutdown("done");
  }

  // Mutant 2: the answerConfirm mailbox write is dropped, so a spoken yes
  // no longer answers the pending confirmation.
  const confirmCall = `    const result = answerConfirm(stateDir, {
      confirmId: pending.confirmId,
      ok,
      now: now(),
    });`;
  assert.ok(source.includes(confirmCall), "the mailbox write text must exist");
  const noWrite = await loadMutatedVoice(
    t,
    source.replace(
      confirmCall,
      `    const result = {
      confirmId: pending.confirmId,
      ok,
      at: now(),
    };`,
    ),
  );
  {
    const dir = tempDir(t, "jev-voice-tamper-nowrite-");
    const child = new FakeVoiceChild();
    const runner = makeFakeSessionFactory();
    const driver = await noWrite.createVoiceDriver({
      voiceDir: join(dir, "voice"),
      stateDir: join(dir, "state"),
      runsDir: join(dir, "runs"),
      env: minimalEnv(dir, { FISH_API_KEY: "test-key" }),
      fishKey: "test-key",
      pollMs: 5,
      childFactory: () => child,
      sessionRunner: runner,
      log: () => {},
      logFile: join(dir, "driver.log"),
      childStopTimeoutMs: 50,
    });
    const confirmId = "confirm-2222222222222222";
    writePending(join(dir, "state"), {
      runId: "r",
      goal: "g",
      confirmId,
      proposed: { action: "click_element", target: "e1" },
      label: null,
      frameSeq: 0,
      askedAt: Date.now(),
      expiresAt: Date.now() + 60000,
    });
    child.emitAsk({ id: "y1", request: "yes" });
    await waitFor(() => child.answerFor("y1") !== null, "mutant yes");
    assert.equal(readAnswer(join(dir, "state")), null);
    await driver.shutdown("done");
  }
});

test("driver: tick heartbeat keeps voice-status.json updatedAt fresh while idle", async (t) => {
  const h = await startDriver(t, { driver: { statusHeartbeatMs: 20 } });
  const before = h.readStatus().updatedAt;
  await new Promise((resolve) => setTimeout(resolve, 120));
  const after = h.readStatus().updatedAt;
  assert.notEqual(after, before, "idle heartbeat refreshes updatedAt");
  await h.driver.shutdown("test_done");
  const written = JSON.parse(readFileSync(h.statusFile, "utf8"));
  assert.equal(written.running, false, "status write is gated after shutdown");
});

test("driver: drains child stderr lines without blocking the child pipe", async (t) => {
  const { PassThrough } = await import("node:stream");
  const child = new FakeVoiceChild();
  child.stderr = new PassThrough();
  const h = await startDriver(t, { child });
  for (let i = 0; i < 200; i++) {
    child.stderr.write(`line ${i} ${"x".repeat(400)}\n`);
  }
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(
    h.logs.filter((entry) => entry.kind === "voice_stderr").length,
    200,
    "every stderr line is consumed and logged",
  );
  assert.ok(
    child.stderr.readableLength < 1024,
    "stderr buffer is drained, not left to fill",
  );
  child.stderr.end();
});

test("driver: listening starts false, follows child listening IPC and expires when liveness goes stale", async (t) => {
  const h = await startDriver(t, {
    driver: { childListeningStaleMs: 180, pollMs: 20 },
  });
  assert.equal(h.readStatus().listening, false);

  for (let i = 0; i < 3; i++) {
    h.child.emitRaw(
      `${JSON.stringify({ type: "listening", listening: true, connection: "open" })}\n`,
    );
    await sleep(40);
  }
  await waitFor(() => h.readStatus().listening === true, "listening true");

  await sleep(260);
  assert.equal(
    h.readStatus().listening,
    false,
    "stale child liveness must not leave listening true",
  );
  assert.ok(
    h.logs.some(
      (entry) =>
        entry.kind === "listening" &&
        entry.data?.reason === "child_liveness_stale",
    ),
  );

  h.child.emitRaw(
    `${JSON.stringify({ type: "listening", listening: true, connection: "idle" })}\n`,
  );
  await waitFor(
    () => h.readStatus().listening === true,
    "listening true again",
  );

  h.child.emitRaw(
    `${JSON.stringify({ type: "listening", listening: false, reason: "mic_stall" })}\n`,
  );
  await waitFor(() => h.readStatus().listening === false, "mic_stall false");
});

test("driver: fatal IPC marks not listening, surfaces error on Desk lastReply and keeps it on exit", async (t) => {
  const h = await startDriver(t);
  h.child.emitRaw(
    `${JSON.stringify({ type: "listening", listening: true, connection: "open" })}\n`,
  );
  await waitFor(() => h.readStatus().listening === true, "listening true");

  h.child.emitRaw(
    `${JSON.stringify({ type: "fatal", message: "Fish Realtime API credit exhausted (HTTP 402 insufficient_balance)" })}\n`,
  );
  await waitFor(
    () => h.readStatus().lastReply?.text?.includes("402"),
    "fatal surfaced in lastReply",
  );
  const afterFatal = h.readStatus();
  assert.equal(afterFatal.listening, false);
  assert.equal(afterFatal.lastReply.text.startsWith("Voice error:"), true);
  assert.equal(afterFatal.running, true);
  assert.equal(h.events("voice_error").length, 1);
  assert.equal(JSON.stringify(afterFatal).includes("test-key"), false);

  h.child.exit(3, null);
  await waitFor(
    () => h.readStatus().running === false,
    "driver stopped after child exit",
  );
  const afterExit = h.readStatus();
  assert.equal(afterExit.listening, false);
  assert.equal(afterExit.lastReply.text.includes("402"), true);
  assert.equal(h.events("voice_error").length, 1);
});

test("driver: child env defaults FISH_VOICE_IDLE_DISCONNECT_MS to 45000 and respects override", async (t) => {
  const child1 = new FakeVoiceChild();
  let seenEnv1 = null;
  await startDriver(t, {
    child: child1,
    driver: {
      childFactory: (opts) => {
        seenEnv1 = opts.env;
        return child1;
      },
    },
  });
  assert.equal(seenEnv1.FISH_VOICE_IDLE_DISCONNECT_MS, "45000");
  assert.equal(seenEnv1.FISH_VOICE_SPK_MIN_DURATION_SEC, "0.8");
  assert.equal(seenEnv1.FISH_API_KEY, "test-key");
  assert.equal(seenEnv1.FISH_VOICE_CONTROLLER_MODE, "1");
  assert.equal(seenEnv1.FISH_VOICE_CREDIT_GUARD, "on");
  assert.equal(seenEnv1.FISH_VOICE_MIN_CREDIT_USD, "0.50");
  assert.equal(seenEnv1.FISH_VOICE_MAX_SESSION_SEC, "0");
  assert.equal(seenEnv1.FISH_VOICE_DAILY_MAX_SPEND_USD, "1.00");

  const child2 = new FakeVoiceChild();
  let seenEnv2 = null;
  const root2 = tempDir(t, "jev-voice-env2-");
  await startDriver(t, {
    child: child2,
    driver: {
      env: minimalEnv(root2, {
        FISH_API_KEY: "test-key",
        FISH_VOICE_IDLE_DISCONNECT_MS: "0",
        FISH_VOICE_CREDIT_GUARD: "off",
        FISH_VOICE_MIN_CREDIT_USD: "2",
        FISH_VOICE_MAX_SESSION_SEC: "60",
        FISH_VOICE_DAILY_MAX_SPEND_USD: "3.5",
      }),
      childFactory: (opts) => {
        seenEnv2 = opts.env;
        return child2;
      },
    },
  });
  assert.equal(seenEnv2.FISH_VOICE_IDLE_DISCONNECT_MS, "0");
  assert.equal(seenEnv2.FISH_VOICE_CREDIT_GUARD, "off");
  assert.equal(seenEnv2.FISH_VOICE_MIN_CREDIT_USD, "2");
  assert.equal(seenEnv2.FISH_VOICE_MAX_SESSION_SEC, "60");
  assert.equal(seenEnv2.FISH_VOICE_DAILY_MAX_SPEND_USD, "3.5");
});

test("driver: guard IPC surfaces credit pause on Desk lastReply once per transition and keeps the status shape", async (t) => {
  const h = await startDriver(t);
  h.child.emitRaw(
    `${JSON.stringify({ type: "listening", listening: true, connection: "idle", reason: "credit_floor" })}\n`,
  );
  await waitFor(
    () => h.readStatus().listening === true,
    "listening true under guard block",
  );

  const pausedMessage =
    "Voice paused: Fish credit below $0.50 floor (available $0.20)";
  h.child.emitRaw(
    `${JSON.stringify({ type: "guard", phase: "blocked", reason: "credit_floor", message: pausedMessage })}\n`,
  );
  await waitFor(
    () => h.readStatus().lastReply?.text === pausedMessage,
    "guard pause surfaced in lastReply",
  );
  const listed = h.readStatus();
  assert.deepEqual(Object.keys(listed), [
    "running",
    "listening",
    "listeningReason",
    "connection",
    "pid",
    "startedAt",
    "updatedAt",
    "lastAsk",
    "lastReply",
    "activeSession",
    "pendingConfirmId",
  ]);
  assert.equal(listed.listeningReason, "credit_floor");
  assert.equal(listed.connection, "idle");
  assert.equal(
    listed.listening,
    true,
    "local listening stays true while cloud paused",
  );
  assert.equal(JSON.stringify(listed).includes("test-key"), false);

  const stamp = listed.lastReply.at;
  h.child.emitRaw(
    `${JSON.stringify({ type: "guard", phase: "blocked", reason: "credit_floor", message: pausedMessage })}\n`,
  );
  await sleep(30);
  assert.equal(
    h.readStatus().lastReply.at,
    stamp,
    "duplicate pause does not rewrite lastReply",
  );

  h.child.emitRaw(
    `${JSON.stringify({ type: "guard", phase: "resumed", reason: "credit_floor", message: "Voice resumed: Fish credit check passed" })}\n`,
  );
  await waitFor(
    () =>
      h.readStatus().lastReply?.text ===
      "Voice resumed: Fish credit check passed",
    "resume replaces the pause note",
  );
  const last = h.events("voice_guard").at(-1);
  assert.equal(last.data.phase, "resumed");
  assert.equal(last.data.reason, "credit_floor");
  assert.equal(h.events("voice_guard").length, 3);
});
