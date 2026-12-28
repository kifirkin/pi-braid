// Controller voice brain: the shared chat brain contract, the voice-request
// classifier that keeps questions out of desktop sessions, and the driver's
// chat/steering/pending-confirmation/localization behavior over a fake voice
// child and fake session runner. No network, audio or desktop is opened.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  CHAT_HISTORY_TURNS,
  DEFAULT_CHAT_PRESET,
  DEFAULT_CHAT_SYSTEM_PROMPT,
  createChatBrain,
} from "../chat-brain.mjs";
import {
  clearAnswer,
  clearPending,
  readAnswer,
  readPending,
  writePending,
} from "../confirm-channel.mjs";
import { defaultConfig } from "../config.mjs";
import {
  classifyVoiceRequest,
  clipText,
  createVoiceDriver,
  isSteeringDirective,
  routeUtterance,
  sessionSettledSpeech,
} from "../voice.mjs";

// ── Helpers ─────────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, what, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error(`timeout waiting for ${what}`);
}

function tempDir(t, prefix = "jev-voice-brain-") {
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
  };
}

function minimalEnv(dir, extra = {}) {
  return {
    HOME: dir,
    BRAID_HOME: join(dir, "braid"),
    PATH: process.env.PATH ?? "",
    ...extra,
  };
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
  answersFor(id) {
    return this.answers().filter((m) => m.id === id);
  }
}

function makeFakeSessionFactory() {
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
      aborts: [],
      steers: [],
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
      pause() {},
      resume() {},
      abort(reason) {
        this.aborts.push(reason ?? "abort");
        this.finish({
          status: "stopped_by_owner",
          reason: reason ?? "owner_stop",
          steps: [],
        });
      },
      status() {
        return { ...this.statusObj };
      },
      release() {
        return { ok: true };
      },
      finish(result) {
        if (session.settledDone) return;
        session.settledDone = true;
        settleFn(result);
      },
      settledDone: false,
    };
    runner.sessions.push(session);
    return session;
  };
  runner.sessions = [];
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

async function startDriver(
  t,
  {
    chatAnswer = null,
    sessionRunner = null,
    env = null,
    driverOptions = {},
  } = {},
) {
  const dir = tempDir(t, "jev-voice-brain-driver-");
  const voiceDir = join(dir, "voice");
  const stateDir = join(dir, "state");
  const runsDir = join(dir, "runs");
  mkdirSync(voiceDir, { recursive: true });
  const child = driverOptions.child ?? new FakeVoiceChild();
  const logs = [];
  const clock = makeClock();
  const runner = sessionRunner ?? makeFakeSessionFactory();
  const driver = await createVoiceDriver({
    voiceDir,
    stateDir,
    runsDir,
    env: minimalEnv(dir, { FISH_API_KEY: "test-key", ...(env ?? {}) }),
    fishKey: "test-key",
    now: clock.now,
    pollMs: 5,
    childFactory: () => child,
    sessionRunner: runner,
    chatAnswer,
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
    ...driverOptions,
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
    sessionRunner: runner,
    events: (kind) => logs.filter((entry) => entry.kind === kind),
  };
}

// ── Chat brain contract ─────────────────────────────────────────────────────

test("chat brain: default preset has the shared endpoint, model and key env", () => {
  assert.deepEqual(DEFAULT_CHAT_PRESET, {
    baseUrl: "https://llm.agent-zero.ai/v1",
    model: "qwen3-vl-235b-a22b",
    keyEnvs: ["AGENT_ZERO_API_KEY_P0"],
  });
  assert.match(DEFAULT_CHAT_SYSTEM_PROMPT, /Russian for Russian input/);
  assert.match(DEFAULT_CHAT_SYSTEM_PROMPT, /Plain text only/);
  assert.match(DEFAULT_CHAT_SYSTEM_PROMPT, /Never invent/);
});

test("chat brain: builds a system prompt, goal status, bounded history and user turn", async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const brain = createChatBrain({
    env: { HOME: dir, AGENT_ZERO_API_KEY_P0: "secret-key-value" },
    callChat: async (request, options) => {
      calls.push({ request, options });
      return { content: "  Привет! Как дела?  " };
    },
  });
  const history = [];
  for (let i = 0; i < 8; i++) {
    history.push({ role: "user", content: `turn ${i} user` });
    history.push({ role: "assistant", content: `turn ${i} assistant` });
  }
  history.push({ role: "system", content: "ignored role" });
  history.push({ role: "user", content: 42 });
  const result = await brain({
    text: "Как дела?",
    history,
    goalStatus: {
      running: true,
      goal: "open Calculator",
      status: "running",
      steps: 3,
      lastAction: "click_element e1",
      pendingConfirm: false,
    },
  });
  assert.deepEqual(result, { ok: true, text: "Привет! Как дела?" });
  assert.equal(calls.length, 1);
  const { request, options } = calls[0];
  assert.equal(request.model, DEFAULT_CHAT_PRESET.model);
  assert.equal(request.temperature, 0.3);
  assert.equal(request.maxTokens, 320);
  assert.equal(options.baseUrl, DEFAULT_CHAT_PRESET.baseUrl);
  assert.equal(options.key, "secret-key-value");
  assert.equal(options.timeoutMs, 20000);
  assert.equal(request.messages[0].role, "system");
  assert.match(request.messages[0].content, /Russian for Russian input/);
  assert.match(request.messages[0].content, /running=true/);
  assert.match(request.messages[0].content, /open Calculator/);
  assert.match(request.messages[0].content, /steps=3/);
  assert.match(request.messages[0].content, /lastAction="click_element e1"/);
  const historyMessages = request.messages.slice(1, -1);
  assert.equal(historyMessages.length, CHAT_HISTORY_TURNS);
  assert.deepEqual(historyMessages[0], {
    role: "user",
    content: "turn 3 user",
  });
  assert.deepEqual(historyMessages.at(-1), {
    role: "assistant",
    content: "turn 7 assistant",
  });
  assert.deepEqual(request.messages.at(-1), {
    role: "user",
    content: "Как дела?",
  });
  assert.equal(JSON.stringify(result).includes("secret-key-value"), false);
});

test("chat brain: omits goal status when null, overrides prompt, truncates oversized text", async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const brain = createChatBrain({
    env: { HOME: dir, AGENT_ZERO_API_KEY_P0: "k" },
    systemPrompt: "Custom prompt only.",
    maxTokens: 111,
    temperature: 0.1,
    model: "other-model",
    baseUrl: "http://127.0.0.1:9/v1",
    callChat: (request) => {
      calls.push(request);
      return "sync string reply";
    },
  });
  const result = await brain({ text: "x".repeat(5000), goalStatus: null });
  assert.deepEqual(result, { ok: true, text: "sync string reply" });
  const request = calls[0];
  assert.equal(request.model, "other-model");
  assert.equal(request.maxTokens, 111);
  assert.equal(request.temperature, 0.1);
  assert.equal(request.messages[0].content, "Custom prompt only.");
  assert.equal(request.messages.at(-1).content.length, 4000);
});

test("chat brain: missing key returns a localized honest sentence and never calls the model", async (t) => {
  const dir = tempDir(t);
  let called = false;
  const brain = createChatBrain({
    env: { HOME: dir },
    callChat: () => {
      called = true;
      return { content: "never" };
    },
  });
  const ru = await brain({ text: "Как дела?" });
  assert.equal(ru.ok, false);
  assert.equal(ru.reason, "missing_key");
  assert.equal(ru.text, "Сейчас не могу ответить, нет связи с моделью.");
  const en = await brain({ text: "How are you?" });
  assert.equal(en.ok, false);
  assert.equal(en.reason, "missing_key");
  assert.equal(en.text, "I cannot reach the language model right now.");
  assert.equal(called, false);
});

test("chat brain: call failures map to stable reasons and never throw", async (t) => {
  const dir = tempDir(t);
  const env = { HOME: dir, AGENT_ZERO_API_KEY_P0: "secret" };
  const cases = [
    [
      () => {
        throw new Error("vision-chat: HTTP 500 after 12 ms");
      },
      "http_error",
    ],
    [
      () => {
        const e = new Error("aborted");
        e.name = "TimeoutError";
        throw e;
      },
      "timeout",
    ],
    [() => ({ content: "   " }), "empty_response"],
    [() => ({ error: "HTTP 503 upstream" }), "http_error"],
    [
      () => {
        throw new Error("socket hang up");
      },
      "request_failed",
    ],
  ];
  for (const [callChat, reason] of cases) {
    const brain = createChatBrain({ env, callChat });
    const result = await brain({ text: "Привет" });
    assert.equal(result.ok, false, reason);
    assert.equal(result.reason, reason);
    assert.equal(result.text, "Сейчас не могу ответить, нет связи с моделью.");
    assert.equal(JSON.stringify(result).includes("secret"), false);
  }
  const empty = await createChatBrain({
    env,
    callChat: () => ({ content: "x" }),
  })({ text: "   " });
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, "empty_text");
});

test("chat brain: real chatCompletion transport uses the bearer key and maps HTTP and network failures", async (t) => {
  const dir = tempDir(t);
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    if (init.body.includes("FAIL")) {
      return { ok: false, status: 503, json: async () => ({}) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: "Ответ модели." } }],
        model: "qwen3-vl-235b-a22b",
      }),
    };
  };
  const brain = createChatBrain({
    env: { HOME: dir, AGENT_ZERO_API_KEY_P0: "bearer-secret" },
    fetchImpl,
  });
  const ok = await brain({ text: "Скажи привет" });
  assert.deepEqual(ok, { ok: true, text: "Ответ модели." });
  assert.equal(
    requests[0].url,
    "https://llm.agent-zero.ai/v1/chat/completions",
  );
  assert.equal(requests[0].init.headers.Authorization, "Bearer bearer-secret");
  const payload = JSON.parse(requests[0].init.body);
  assert.equal(payload.model, DEFAULT_CHAT_PRESET.model);
  assert.equal(payload.max_tokens, 320);
  assert.equal(payload.messages.at(-1).content, "Скажи привет");

  const httpFail = await brain({ text: "FAIL please" });
  assert.equal(httpFail.ok, false);
  assert.equal(httpFail.reason, "http_error");

  const netBrain = createChatBrain({
    env: { HOME: dir, AGENT_ZERO_API_KEY_P0: "bearer-secret" },
    fetchImpl: async () => {
      throw new Error("network down");
    },
  });
  const net = await netBrain({ text: "hi" });
  assert.equal(net.ok, false);
  assert.equal(net.reason, "request_failed");
});

// ── Request classifier ──────────────────────────────────────────────────────

test("classifier: conversational questions are chat and never desktop goals", () => {
  for (const text of [
    "расскажи, как дела?",
    "Как дела у Брайда?",
    "привет",
    "hello",
    "how are you?",
    "tell me a joke",
    "почему небо синее?",
    "кто такой Брайд?",
  ]) {
    const route = classifyVoiceRequest(text);
    assert.equal(route.intent, "chat", text);
  }
});

test("classifier: clock questions are local-time chat answers in the caller's language", () => {
  const fixed = Date.parse("2026-03-01T15:07:00.000Z");
  const ru = classifyVoiceRequest("Бри, который час?", { now: () => fixed });
  assert.equal(ru.intent, "chat");
  assert.equal(ru.chatKind, "time");
  assert.match(ru.answer, /^Сейчас \d{2}:\d{2}\.$/);
  const expectedRu = (() => {
    const d = new Date(fixed);
    return `Сейчас ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}.`;
  })();
  assert.equal(ru.answer, expectedRu);
  const en = classifyVoiceRequest("What time is it?", { now: () => fixed });
  assert.equal(en.intent, "chat");
  assert.equal(en.chatKind, "time");
  assert.match(en.answer, /^It is \d{2}:\d{2}\.$/);
});

test("classifier: real log desktop directives route to goal and keep their exact text", () => {
  const dustbox =
    "Посмотри, какие игры из Dustbox есть на этом компьютере, и выбери одну.";
  const dustboxRoute = classifyVoiceRequest(dustbox);
  assert.equal(dustboxRoute.intent, "goal");
  assert.equal(dustboxRoute.goal, dustbox);
  assert.equal(dustboxRoute.kind, "computer");
  assert.equal(dustboxRoute.steering, false);
  const screen = classifyVoiceRequest("что на экране? открой Safari");
  assert.equal(screen.intent, "goal");
  assert.equal(screen.goal, "что на экране? открой Safari");
  for (const text of [
    "open Calculator",
    "открой блокнот",
    "нажми вправо",
    "go left",
    "type: dosbox-x then enter",
    "use the sword",
  ]) {
    const route = classifyVoiceRequest(text);
    assert.equal(route.intent, "goal", text);
    assert.equal(route.goal, text, text);
  }
  assert.equal(isSteeringDirective("go left"), true);
  assert.equal(isSteeringDirective("нажми вправо"), true);
  assert.equal(isSteeringDirective("open Calculator"), false);
  assert.equal(isSteeringDirective(`${"a".repeat(70)} now`), false);
  assert.equal(isSteeringDirective("go left?"), false);
});

test("classifier: control phrases stay unchanged and routeUtterance keeps its old contract", () => {
  for (const text of ["stop", "стоп", "Бри, стоп!"]) {
    assert.equal(classifyVoiceRequest(text).intent, "stop", text);
  }
  for (const text of ["да", "yes"]) {
    const route = classifyVoiceRequest(text);
    assert.equal(route.intent, "confirm", text);
    assert.equal(route.ok, true, text);
  }
  assert.equal(classifyVoiceRequest("нет").intent, "confirm");
  assert.equal(classifyVoiceRequest("нет").ok, false);
  assert.equal(classifyVoiceRequest("status").intent, "status");
  assert.equal(classifyVoiceRequest("статус").intent, "status");
  assert.equal(classifyVoiceRequest("help").intent, "help");
  const play = classifyVoiceRequest("play Dune 2");
  assert.equal(play.intent, "new_goal");
  assert.equal(play.goal, "Play Dune 2");
  assert.equal(play.kind, "computer");
  assert.equal(play.game, null);
  assert.equal(routeUtterance("расскажи, как дела?").intent, "free");
  assert.equal(routeUtterance("open Calculator").intent, "free");
  assert.equal(classifyVoiceRequest("").intent, "none");
});

test("classifier: active session context does not turn a question into a goal", () => {
  const route = classifyVoiceRequest("Как дела у Брайда?", {
    active: { goal: "Как дела у Брайда?" },
  });
  assert.equal(route.intent, "chat");
  const directive = classifyVoiceRequest("нажми вправо", { active: {} });
  assert.equal(directive.intent, "goal");
  assert.equal(directive.steering, true);
});

// ── Driver dispatch over fake child and fake sessions ───────────────────────

test("driver: a chat question while idle calls chatAnswer, never a desktop session, and tracks history", async (t) => {
  const calls = [];
  const h = await startDriver(t, {
    chatAnswer: async (args) => {
      calls.push(args);
      return { ok: true, text: `Ответ ${calls.length}.` };
    },
  });
  h.child.emitAsk({ id: "c1", request: "расскажи, как дела?" });
  await waitFor(() => h.child.answerFor("c1") !== null, "first chat answer");
  assert.equal(h.child.answerFor("c1"), "Ответ 1.");
  assert.equal(h.sessionRunner.sessions.length, 0);
  assert.deepEqual(calls[0].text, "расскажи, как дела?");
  assert.deepEqual(calls[0].history, []);
  assert.equal(calls[0].goalStatus, null);
  const chatLogs = h.events("voice_chat_answer");
  assert.equal(chatLogs.length, 1);
  assert.equal(chatLogs[0].data.ok, true);
  assert.equal(chatLogs[0].data.chars, "Ответ 1.".length);
  assert.equal(Number.isFinite(chatLogs[0].data.latency_ms), true);
  assert.equal(
    JSON.stringify(chatLogs).includes("Ответ 1."),
    false,
    "chat answer text is not logged, only its length",
  );

  h.child.emitAsk({ id: "c2", request: "Как дела у Брайда?" });
  await waitFor(() => h.child.answerFor("c2") !== null, "second chat answer");
  assert.deepEqual(calls[1].history, [
    { role: "user", content: "расскажи, как дела?" },
    { role: "assistant", content: "Ответ 1." },
  ]);
  assert.equal(h.sessionRunner.sessions.length, 0);
});

test("driver: a question while an active session runs answers via chatAnswer with goalStatus and never steers", async (t) => {
  const calls = [];
  const h = await startDriver(t, {
    chatAnswer: async (args) => {
      calls.push(args);
      return { ok: true, text: "Идёт сессия open Calculator." };
    },
  });
  h.child.emitAsk({ id: "s1", request: "open Calculator" });
  await waitFor(() => h.child.answerFor("s1") !== null, "session start");
  const session = h.sessionRunner.sessions[0];
  session.statusObj.steps = 2;
  session.statusObj.lastAction = "click_element e1";
  h.child.emitAsk({ id: "q1", request: "Как дела у Брайда?" });
  await waitFor(() => h.child.answerFor("q1") !== null, "question answer");
  assert.equal(h.child.answerFor("q1"), "Идёт сессия open Calculator.");
  assert.equal(session.steers.length, 0);
  assert.equal(h.sessionRunner.sessions.length, 1);
  assert.deepEqual(calls[0].goalStatus, {
    running: true,
    goal: "open Calculator",
    status: "running",
    steps: 2,
    lastAction: "click_element e1",
    pendingConfirm: false,
  });
});

test("driver: a clock question answers locally without calling the model and enters history", async (t) => {
  const calls = [];
  const h = await startDriver(t, {
    chatAnswer: async (args) => {
      calls.push(args);
      return { ok: true, text: "ok" };
    },
  });
  h.child.emitAsk({ id: "t1", request: "который час?" });
  await waitFor(() => h.child.answerFor("t1") !== null, "local time");
  assert.match(h.child.answerFor("t1"), /^Сейчас \d{2}:\d{2}\.$/);
  assert.equal(calls.length, 0);
  assert.equal(h.sessionRunner.sessions.length, 0);
  const timeLog = h.events("voice_chat_answer")[0];
  assert.equal(timeLog.data.reason, "local_time");
  h.child.emitAsk({ id: "t2", request: "Как дела?" });
  await waitFor(() => h.child.answerFor("t2") !== null, "chat after time");
  assert.equal(calls[0].history.length, 2);
  assert.equal(calls[0].history[0].role, "user");
  assert.equal(calls[0].history[0].content, "который час?");
  assert.match(calls[0].history[1].content, /^Сейчас \d{2}:\d{2}\.$/);
});

test("driver: chatAnswer failure or throw replies an honest fallback and logs ok false", async (t) => {
  let mode = "fail";
  const h = await startDriver(t, {
    chatAnswer: async () => {
      if (mode === "throw") throw new Error("boom");
      return {
        ok: false,
        reason: "missing_key",
        text: "Сейчас не могу ответить, нет связи с моделью.",
      };
    },
  });
  h.child.emitAsk({ id: "f1", request: "расскажи анекдот" });
  await waitFor(() => h.child.answerFor("f1") !== null, "fallback answer");
  assert.equal(
    h.child.answerFor("f1"),
    "Сейчас не могу ответить, нет связи с моделью.",
  );
  assert.equal(h.events("voice_chat_answer")[0].data.ok, false);
  assert.equal(h.events("voice_chat_answer")[0].data.reason, "missing_key");

  mode = "throw";
  h.child.emitAsk({ id: "f2", request: "How are you?" });
  await waitFor(() => h.child.answerFor("f2") !== null, "thrown fallback");
  assert.equal(
    h.child.answerFor("f2"),
    "I cannot reach the language model right now.",
  );
  assert.equal(h.events("voice_chat_answer")[1].data.ok, false);
  assert.equal(h.events("voice_chat_answer")[1].data.reason, "driver_error");
});

test("driver: the Dustbox directive replaces a bogus active session with an honest start ack", async (t) => {
  const chatCalls = [];
  const h = await startDriver(t, {
    chatAnswer: async (args) => {
      chatCalls.push(args);
      return { ok: true, text: "chat" };
    },
  });
  h.child.emitAsk({ id: "start1", request: "open Calculator" });
  await waitFor(() => h.child.answerFor("start1") !== null, "first session");
  const first = h.sessionRunner.sessions[0];
  assert.equal(first.goal, "open Calculator");
  const dustbox =
    "Посмотри, какие игры из Dustbox есть на этом компьютере, и выбери одну.";
  h.child.emitAsk({ id: "d1", request: dustbox });
  await waitFor(() => h.child.answerFor("d1") !== null, "dustbox reply");
  const reply = h.child.answerFor("d1");
  assert.equal(reply, "Хорошо, делаю.");
  assert.notEqual(reply, "Понял.");
  assert.notEqual(reply, "OK.");
  assert.equal(first.steers.length, 0, "the bogus session is not steered");
  assert.equal(first.aborts.length, 1, "the previous session is stopped");
  assert.equal(h.sessionRunner.sessions.length, 2);
  const second = h.sessionRunner.sessions[1];
  assert.equal(second.goal, dustbox);
  assert.equal(second.kind, "computer");
  assert.equal(chatCalls.length, 0);
});

test("driver: short steering directives steer with honest acks and unrelated directives replace", async (t) => {
  const h = await startDriver(t);
  h.child.emitAsk({ id: "s1", request: "play Dune 2" });
  await waitFor(() => h.child.answerFor("s1") !== null, "start reply");
  const first = h.sessionRunner.sessions[0];
  h.child.emitAsk({ id: "g1", request: "go left" });
  await waitFor(() => h.child.answerFor("g1") !== null, "steer reply");
  assert.equal(h.child.answerFor("g1"), "Got it.");
  assert.deepEqual(first.steers, ["go left"]);
  h.clock.advance(9000);
  h.child.emitAsk({ id: "g2", request: "type: dosbox-x then enter" });
  await waitFor(() => h.child.answerFor("g2") !== null, "ru/free steer reply");
  assert.equal(h.child.answerFor("g2"), "Got it.");
  assert.equal(first.steers.length, 2);
  assert.equal(h.sessionRunner.sessions.length, 1);

  h.clock.advance(9000);
  h.child.emitAsk({ id: "g3", request: "open Notes" });
  await waitFor(() => h.child.answerFor("g3") !== null, "replace reply");
  assert.equal(h.child.answerFor("g3"), "On it, starting now.");
  assert.equal(first.aborts.length, 1);
  assert.equal(h.sessionRunner.sessions.length, 2);
  assert.equal(h.sessionRunner.sessions[1].goal, "open Notes");
});

test("driver: a finished loop falls back to a fresh goal without a double reply", async (t) => {
  const h = await startDriver(t);
  h.child.emitAsk({ id: "s1", request: "open Calculator" });
  await waitFor(() => h.child.answerFor("s1") !== null, "start reply");
  const first = h.sessionRunner.sessions[0];
  first.steerResult = { ok: false, reason: "loop_finished" };
  h.clock.advance(9000);
  h.child.emitAsk({ id: "g1", request: "go left" });
  await waitFor(() => h.child.answerFor("g1") !== null, "fresh start reply");
  assert.equal(h.sessionRunner.sessions.length, 2);
  assert.equal(h.sessionRunner.sessions[1].goal, "go left");
  assert.equal(h.child.answerFor("g1"), "On it, starting now.");
  assert.equal(h.child.answersFor("g1").length, 1, "one reply per ask");
});

test("driver: pending confirmation blocks new goal directives, allows chat and confirm", async (t) => {
  const chatCalls = [];
  const h = await startDriver(t, {
    chatAnswer: async (args) => {
      chatCalls.push(args);
      return { ok: true, text: "Отвечаю на вопрос." };
    },
  });
  h.child.emitAsk({ id: "s1", request: "open Calculator" });
  await waitFor(() => h.child.answerFor("s1") !== null, "start session");
  const session = h.sessionRunner.sessions[0];
  const confirmId = "confirm-0123456789abcdef";
  const now = h.clock.peek();
  writePending(h.stateDir, {
    runId: "voice-computer-1",
    goal: "open Calculator",
    confirmId,
    proposed: { action: "click_element", target: "e1" },
    label: "Apply",
    frameSeq: 0,
    askedAt: now,
    expiresAt: now + 60000,
  });

  h.child.emitAsk({ id: "g1", request: "open Notes" });
  await waitFor(() => h.child.answerFor("g1") !== null, "pending reminder EN");
  assert.match(
    h.child.answerFor("g1"),
    /^Waiting for confirmation: click_element e1 "Apply"\. Say yes or no\.$/,
  );
  assert.equal(session.steers.length, 0);
  assert.equal(h.sessionRunner.sessions.length, 1);
  assert.equal(readPending(h.stateDir)?.confirmId, confirmId);

  h.child.emitAsk({ id: "g2", request: "нажми вправо" });
  await waitFor(() => h.child.answerFor("g2") !== null, "pending reminder RU");
  assert.match(
    h.child.answerFor("g2"),
    /^Жду подтверждения: click_element e1 "Apply"\. Скажите да или нет\.$/,
  );
  assert.equal(session.steers.length, 0);

  h.child.emitAsk({ id: "q1", request: "Как дела?" });
  await waitFor(() => h.child.answerFor("q1") !== null, "chat while pending");
  assert.equal(h.child.answerFor("q1"), "Отвечаю на вопрос.");
  assert.equal(chatCalls.length, 1);
  assert.equal(chatCalls[0].goalStatus.pendingConfirm, true);
  assert.equal(readPending(h.stateDir)?.confirmId, confirmId);

  h.child.emitAsk({ id: "y1", request: "да" });
  await waitFor(() => h.child.answerFor("y1") !== null, "confirm answer");
  assert.equal(h.child.answerFor("y1"), "Confirmed.");
  const answer = readAnswer(h.stateDir);
  assert.equal(answer.confirmId, confirmId);
  assert.equal(answer.ok, true);
  clearAnswer(h.stateDir);
  clearPending(h.stateDir);
});

test("driver: Russian start ack and Russian settled speech follow the caller's language", async (t) => {
  const h = await startDriver(t);
  h.child.emitAsk({ id: "s1", request: "открой блокнот" });
  await waitFor(() => h.child.answerFor("s1") !== null, "ru start reply");
  assert.equal(h.child.answerFor("s1"), "Хорошо, делаю.");
  const session = h.sessionRunner.sessions[0];
  assert.equal(session.goal, "открой блокнот");
  session.finish({
    status: "done",
    reason: "goal_reached",
    steps: [{ action: "stop" }],
  });
  await waitFor(() => h.child.says().length === 1, "ru settle say");
  assert.equal(h.child.says()[0].text, "Готово.");
});

test("sessionSettledSpeech: short non-echo outcomes, summaries and Russian variants", () => {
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
  assert.equal(
    sessionSettledSpeech("open Calculator", {
      status: "done",
      reason: "goal_reached",
      summary: "There are 3 unread emails.",
    }),
    "There are 3 unread emails.",
  );
  assert.equal(
    sessionSettledSpeech("open Calculator", {
      status: "done",
      reason: "goal_reached",
      summary: "open Calculator",
    }),
    "Done.",
    "a summary equal to the raw goal is not echoed",
  );
  assert.equal(
    sessionSettledSpeech("open Calculator", { status: "stopped_by_owner" }),
    "Stopped.",
  );
  assert.equal(
    sessionSettledSpeech("open Calculator", { status: "max_steps" }),
    "Stopped at the step limit.",
  );
  assert.equal(
    sessionSettledSpeech("open Calculator", {
      status: "escalated",
      question: "Which button?",
    }),
    "I need your input. Which button?",
  );
  assert.equal(
    sessionSettledSpeech("open Calculator", { status: "needs_owner" }),
    "I need your input.",
  );
  assert.equal(
    sessionSettledSpeech("open Calculator", {
      status: "error",
      reason: "boom",
    }),
    "Something went wrong: boom.",
  );

  assert.equal(
    sessionSettledSpeech(
      "открой блокнот",
      { status: "done", reason: "goal_reached" },
      "ru",
    ),
    "Готово.",
  );
  assert.equal(
    sessionSettledSpeech("открой блокнот", { status: "done" }, "ru"),
    "Готово.",
  );
  assert.equal(
    sessionSettledSpeech(
      "открой блокнот",
      { status: "stopped_by_owner" },
      "ru",
    ),
    "Остановлено.",
  );
  assert.equal(
    sessionSettledSpeech("открой блокнот", { status: "max_steps" }, "ru"),
    "Остановилось на лимите шагов.",
  );
  assert.equal(
    sessionSettledSpeech(
      "открой блокнот",
      { status: "escalated", question: "Какую кнопку?" },
      "ru",
    ),
    "Нужно ваше решение. Какую кнопку?",
  );
  assert.equal(
    sessionSettledSpeech(
      "открой блокнот",
      { status: "error", reason: "сбой" },
      "ru",
    ),
    "Произошла ошибка: сбой.",
  );
  assert.equal(
    sessionSettledSpeech("открой блокнот", { status: "other" }),
    null,
  );
  assert.match(clipText("  hello   world  "), /^hello world$/);
});

test("chat brain retries fast HTTP 5xx once but never retries 4xx or timeouts", async () => {
  const slept = [];
  const noSleep = async (ms) => {
    slept.push(ms);
  };

  let calls503 = 0;
  const okAfter503 = createChatBrain({
    env: { AGENT_ZERO_API_KEY_P0: "test-key" },
    retries: 1,
    sleepImpl: noSleep,
    callChat: async () => {
      calls503 += 1;
      if (calls503 === 1) throw new Error("vision-chat: HTTP 503 after 12 ms");
      return { content: "ok" };
    },
  });
  const r503 = await okAfter503({ text: "hi" });
  assert.deepEqual(r503, { ok: true, text: "ok" });
  assert.equal(calls503, 2);
  assert.equal(slept.length, 1);

  let calls403 = 0;
  const noRetry403 = createChatBrain({
    env: { AGENT_ZERO_API_KEY_P0: "test-key" },
    retries: 1,
    sleepImpl: noSleep,
    callChat: async () => {
      calls403 += 1;
      throw new Error("vision-chat: HTTP 403 after 5 ms");
    },
  });
  assert.equal((await noRetry403({ text: "hi" })).ok, false);
  assert.equal(calls403, 1);

  let callsTimeout = 0;
  const noRetryTimeout = createChatBrain({
    env: { AGENT_ZERO_API_KEY_P0: "test-key" },
    retries: 1,
    sleepImpl: noSleep,
    callChat: async () => {
      callsTimeout += 1;
      throw new Error("vision-chat: request timed out");
    },
  });
  assert.equal((await noRetryTimeout({ text: "hi" })).ok, false);
  assert.equal(callsTimeout, 1);

  let callsCap = 0;
  const capped = createChatBrain({
    env: { AGENT_ZERO_API_KEY_P0: "test-key" },
    retries: 1,
    sleepImpl: noSleep,
    callChat: async () => {
      callsCap += 1;
      throw new Error("vision-chat: HTTP 502 after 8 ms");
    },
  });
  const rCap = await capped({ text: "hi" });
  assert.equal(rCap.ok, false);
  assert.equal(rCap.reason, "http_error");
  assert.equal(callsCap, 2);
});

test("classifier: spoken task imperatives are computer goals while small talk stays chat", () => {
  for (const text of [
    "open email and read",
    "run calculator",
    "read recent email",
    "let's play dosbox",
    "запусти досбокс",
  ]) {
    const route = classifyVoiceRequest(text);
    assert.ok(
      route.intent === "goal" || route.intent === "new_goal",
      `${text} -> ${route.intent}`,
    );
    assert.equal(route.kind, "computer", text);
  }
  assert.equal(
    classifyVoiceRequest("open email and read").goal,
    "open email and read",
  );
  assert.equal(classifyVoiceRequest("run calculator").goal, "run calculator");
  assert.equal(
    classifyVoiceRequest("read recent email").goal,
    "read recent email",
  );
  assert.equal(classifyVoiceRequest("запусти досбокс").goal, "запусти досбокс");
  assert.equal(classifyVoiceRequest("let's play dosbox").goal, "Play dosbox");
  for (const text of ["how are you?", "расскажи, как дела?", "который час"]) {
    assert.equal(classifyVoiceRequest(text).intent, "chat", text);
  }
});

test("driver: fabricated Starting and Запускаю chat replies become honest fallbacks", async (t) => {
  const calls = [];
  const h = await startDriver(t, {
    chatAnswer: async (args) => {
      calls.push(args);
      if (args.text.includes("\u043a\u0430\u043a")) {
        return {
          ok: true,
          text: "\u0417\u0430\u043f\u0443\u0441\u043a\u0430\u044e: \u043e\u0442\u043a\u0440\u043e\u0439 \u043a\u0430\u043b\u044c\u043a\u0443\u043b\u044f\u0442\u043e\u0440.",
        };
      }
      return { ok: true, text: "Starting: open Calculator." };
    },
  });
  h.child.emitAsk({ id: "h1", request: "how are you?" });
  await waitFor(() => h.child.answerFor("h1") !== null, "en fallback");
  const en = h.child.answerFor("h1");
  assert.match(en, /start that as a desktop task/i);
  assert.equal(/^Starting\b/i.test(en), false);

  h.child.emitAsk({
    id: "h2",
    request: "\u043a\u0430\u043a \u0434\u0435\u043b\u0430?",
  });
  await waitFor(() => h.child.answerFor("h2") !== null, "ru fallback");
  const ru = h.child.answerFor("h2");
  assert.match(
    ru,
    /\u043c\u043e\u0433\u0443 \u0437\u0430\u043f\u0443\u0441\u0442\u0438\u0442\u044c \u044d\u0442\u043e/,
  );
  assert.equal(
    /^\u0417\u0430\u043f\u0443\u0441\u043a\u0430\u044e\b/.test(ru),
    false,
  );
  assert.equal(h.sessionRunner.sessions.length, 0);
  assert.equal(calls.length, 2);
  assert.equal(
    calls[1].history.at(-1).content.startsWith("I can start that"),
    true,
  );
});

test("driver: chat goalStatus carries lastRun after a settled session", async (t) => {
  const calls = [];
  const h = await startDriver(t, {
    chatAnswer: async (args) => {
      calls.push(args);
      return { ok: true, text: "The last run stopped with decide_error." };
    },
  });
  h.child.emitAsk({ id: "s1", request: "open Calculator" });
  await waitFor(() => h.child.answerFor("s1") !== null, "start reply");
  const session = h.sessionRunner.sessions[0];
  session.finish({
    status: "error",
    reason: "decide_error",
    steps: [{ action: "click_element" }],
    question: "Which button?",
  });
  await waitFor(() => h.child.says().length === 1, "settle speech");
  h.child.emitAsk({ id: "q1", request: "what happened?" });
  await waitFor(() => h.child.answerFor("q1") !== null, "chat reply");
  const goalStatus = calls[0].goalStatus;
  assert.equal(goalStatus.running, false);
  assert.equal(goalStatus.status, "idle");
  assert.deepEqual(goalStatus.lastRun, {
    runId: null,
    goal: "open Calculator",
    source: "voice",
    startedAt: session.startedAt,
    settledAt: calls[0].goalStatus.lastRun.settledAt,
    status: "error",
    reason: "decide_error",
    steps: 1,
    lastAction: null,
    question: "Which button?",
  });
  assert.equal(goalStatus.pendingConfirm, false);
});

test("chatBrain optional per-call signal reaches transport options and is omitted by default", async () => {
  const seenOptions = [];
  const brain = createChatBrain({
    env: { AGENT_ZERO_API_KEY_P0: "test-brain-key" },
    callChat: async (request, options) => {
      seenOptions.push(options);
      return { content: "ok" };
    },
  });
  const ctrl = new globalThis.AbortController();
  const withSignal = await brain({
    text: "hello",
    signal: ctrl.signal,
  });
  assert.equal(withSignal.ok, true);
  assert.equal(seenOptions[0].signal, ctrl.signal);

  await brain({ text: "hello again" });
  assert.equal("signal" in seenOptions[1], false);
  assert.ok(!ctrl.signal.aborted);

  ctrl.abort();
  const aborted = await brain({ text: "late", signal: ctrl.signal });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.reason, "aborted");
});
