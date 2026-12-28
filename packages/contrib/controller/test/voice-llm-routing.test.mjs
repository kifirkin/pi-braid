// Voice driver LLM intent routing, non-echo speech, spoken dedupe, truthful
// listening state and live-session option passthrough over a fake voice child
// and fake session runner. No microphone, speaker, Fish child, network or
// desktop input is opened by any test here.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { defaultConfig } from "../config.mjs";
import {
  createLiveSession,
  createVoiceDriver,
  readVoiceStatus,
} from "../voice.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, what, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error(`timeout waiting for ${what}`);
}

function tempDir(t, prefix = "jev-voice-llm-") {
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
        return { ok: true, text };
      },
      pause() {
        this.statusObj.paused = true;
      },
      resume() {
        this.statusObj.paused = false;
      },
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

async function startDriver(t, overrides = {}) {
  const dir = tempDir(t);
  const voiceDir = join(dir, "voice");
  const stateDir = join(dir, "state");
  const runsDir = join(dir, "runs");
  mkdirSync(voiceDir, { recursive: true });
  const child = overrides.child ?? new FakeVoiceChild();
  const clock = overrides.clock ?? makeClock();
  const sessionRunner = overrides.sessionRunner ?? makeFakeSessionFactory();
  const logs = [];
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
    stateDir,
    child,
    driver,
    clock,
    logs,
    sessionRunner,
    events: (kind) => logs.filter((entry) => entry.kind === kind),
    readStatus: () => readVoiceStatus(stateDir),
  };
}

test("LLM routing: Whisper gibberish chat decision speaks one answer and starts zero sessions", async (t) => {
  const inputs = [];
  const h = await startDriver(t, {
    driver: {
      chatDecider: async (input) => {
        inputs.push(input);
        return {
          ok: true,
          action: "chat",
          text: "Не расслышала, что именно открыть?",
          goal: "",
          confirmOk: null,
        };
      },
    },
  });
  await h.driver.handleAsk({
    id: "a1",
    request: "Это я скромываю, открою по что-то, что может клянда",
  });
  assert.equal(h.child.answerFor("a1"), "Не расслышала, что именно открыть?");
  assert.equal(h.sessionRunner.sessions.length, 0);
  assert.equal(h.child.says().length, 0);
  assert.equal(inputs.length, 1);
  assert.deepEqual(Object.keys(inputs[0]).sort(), [
    "goalStatus",
    "history",
    "pendingConfirm",
    "screenContext",
    "signal",
    "text",
  ]);
  assert.equal(inputs[0].screenContext, null);
  assert.equal(inputs[0].pendingConfirm, false);
  assert.equal(inputs[0].goalStatus, null);
  assert.deepEqual(inputs[0].history, []);
});

test("LLM routing: an incomplete fragment chat decision starts zero goals", async (t) => {
  const h = await startDriver(t, {
    driver: {
      chatDecider: async () => ({
        ok: true,
        action: "chat",
        text: "Что вы хотите, чтобы я сделал?",
        goal: "",
        confirmOk: null,
      }),
    },
  });
  await h.driver.handleAsk({ id: "a1", request: "имени, я желаю" });
  assert.equal(h.child.answerFor("a1"), "Что вы хотите, чтобы я сделал?");
  assert.equal(h.sessionRunner.sessions.length, 0);
});

test("LLM routing: goal.new starts one session with the clean goal and a non-echo ack", async (t) => {
  const h = await startDriver(t, {
    driver: {
      chatDecider: async () => ({
        ok: true,
        action: "goal.new",
        text: "",
        goal: "play dosbox game",
        confirmOk: null,
      }),
    },
  });
  await h.driver.handleAsk({ id: "a1", request: "открой досбокс" });
  assert.equal(h.sessionRunner.sessions.length, 1);
  assert.equal(h.sessionRunner.sessions[0].goal, "play dosbox game");
  const ack = h.child.answerFor("a1");
  assert.equal(ack, "On it, starting now.");
  assert.equal(ack.includes("play dosbox game"), false);
  assert.equal(ack.includes("открой досбокс"), false);
});

test("LLM routing: a goal.new with an empty or too-short goal asks for clarification and starts nothing", async (t) => {
  const h = await startDriver(t, {
    driver: {
      chatDecider: async () => ({
        ok: true,
        action: "goal.new",
        text: "",
        goal: "ok",
        confirmOk: null,
      }),
    },
  });
  await h.driver.handleAsk({ id: "a1", request: "открой что-то непонятное" });
  assert.equal(h.sessionRunner.sessions.length, 0);
  assert.match(h.child.answerFor("a1"), /Уточните, что именно сделать\?/);
});

test("LLM routing: a throwing or failed decider on an action-like phrase never starts a session", async (t) => {
  let mode = "throw";
  const chatCalls = [];
  const h = await startDriver(t, {
    driver: {
      chatDecider: async () => {
        if (mode === "throw") throw new Error("gateway down");
        return { ok: false, reason: "chat_decision_parse_failed" };
      },
      chatBrain: async (args) => {
        chatCalls.push(args);
        return { ok: true, text: `Clarify ${chatCalls.length}.` };
      },
    },
  });
  await h.driver.handleAsk({ id: "a1", request: "открой что-то непонятное" });
  assert.equal(h.sessionRunner.sessions.length, 0);
  assert.equal(h.child.answerFor("a1"), "Clarify 1.");
  assert.equal(chatCalls.length, 1);
  mode = "fail";
  h.clock.advance(9000);
  await h.driver.handleAsk({
    id: "a2",
    request: "открой другую непонятную вещь",
  });
  assert.equal(h.sessionRunner.sessions.length, 0);
  assert.equal(h.child.answerFor("a2"), "Clarify 2.");
  assert.equal(chatCalls.length, 2);
});

test("LLM routing: a hung decider times out into the chat path and starts no session", async (t) => {
  const h = await startDriver(t, {
    driver: {
      chatDecider: () => new Promise(() => {}),
      chatDeciderTimeoutMs: 25,
      chatBrain: async () => ({ ok: true, text: "Не поняла." }),
    },
  });
  await h.driver.handleAsk({ id: "a1", request: "открой что-то непонятное" });
  assert.equal(h.child.answerFor("a1"), "Не поняла.");
  assert.equal(h.sessionRunner.sessions.length, 0);
  assert.equal(h.events("voice_chat_decider_unavailable").length, 1);
});

test("LLM routing: explicit stop phrases bypass the decider entirely", async (t) => {
  let deciderCalls = 0;
  const h = await startDriver(t, {
    driver: {
      chatDecider: async () => {
        deciderCalls += 1;
        return {
          ok: true,
          action: "goal.new",
          text: "",
          goal: "should never start",
          confirmOk: null,
        };
      },
    },
  });
  await h.driver.handleAsk({ id: "a1", request: "стоп" });
  assert.equal(h.child.answerFor("a1"), "Nothing is running.");
  h.clock.advance(9000);
  await h.driver.handleAsk({ id: "a2", request: "stop" });
  assert.equal(h.child.answerFor("a2"), "Nothing is running.");
  assert.equal(deciderCalls, 0);
  assert.equal(h.sessionRunner.sessions.length, 0);
});

test("LLM routing: goal.stop stops the active session cleanly", async (t) => {
  const h = await startDriver(t, {
    driver: {
      chatDecider: async (input) => {
        if (input.text.includes("заканчивай")) {
          return { ok: true, action: "goal.stop", text: "", goal: "" };
        }
        return {
          ok: true,
          action: "goal.new",
          text: "",
          goal: "open Calculator",
        };
      },
    },
  });
  await h.driver.handleAsk({ id: "a1", request: "open Calculator" });
  const session = h.sessionRunner.sessions[0];
  assert.equal(session.goal, "open Calculator");
  await h.driver.handleAsk({
    id: "a2",
    request: "хватит уже, заканчивай",
  });
  assert.equal(h.child.answerFor("a2"), "Stopped.");
  assert.deepEqual(session.aborts, ["owner_stop"]);
  assert.equal(h.readStatus().activeSession, null);
});

test("LLM routing: goal.steer forwards the clean directive and speaks a non-echo ack", async (t) => {
  const h = await startDriver(t, {
    driver: {
      chatDecider: async (input) => {
        if (input.text.includes("быстрее")) {
          return {
            ok: true,
            action: "goal.steer",
            text: "",
            goal: "go faster",
          };
        }
        return {
          ok: true,
          action: "goal.new",
          text: "",
          goal: "open Calculator",
        };
      },
    },
  });
  await h.driver.handleAsk({ id: "a1", request: "open Calculator" });
  const session = h.sessionRunner.sessions[0];
  await h.driver.handleAsk({ id: "a2", request: "давай быстрее" });
  assert.deepEqual(session.steers, ["go faster"]);
  const ack = h.child.answerFor("a2");
  assert.equal(ack, "Got it.");
  assert.equal(ack.includes("go faster"), false);
  assert.equal(h.sessionRunner.sessions.length, 1);
  assert.equal(ack.includes("давай быстрее"), false);
});

test("LLM routing: spoken dedupe suppresses a repeated reply inside 8 seconds and allows it after", async (t) => {
  let calls = 0;
  const h = await startDriver(t, {
    driver: {
      chatDecider: async () => {
        calls += 1;
        return { ok: true, action: "chat", text: "Одинаковый ответ." };
      },
    },
  });
  await h.driver.handleAsk({ id: "a1", request: "расскажи что-нибудь" });
  assert.equal(h.child.answerFor("a1"), "Одинаковый ответ.");
  h.clock.advance(2000);
  await h.driver.handleAsk({ id: "a2", request: "расскажи что-нибудь" });
  assert.equal(h.child.answerFor("a2"), null);
  assert.equal(h.events("voice_say_deduped").length, 1);
  assert.equal(calls, 2);
  h.clock.advance(10000);
  await h.driver.handleAsk({ id: "a3", request: "расскажи что-нибудь" });
  assert.equal(h.child.answerFor("a3"), "Одинаковый ответ.");
});

test("spoken dedupe also applies to say messages", async (t) => {
  const h = await startDriver(t);
  assert.equal(h.driver.say("Done."), true);
  assert.equal(h.driver.say("Done."), true);
  assert.equal(h.child.says().length, 1);
  assert.equal(h.events("voice_say_deduped").length, 1);
  h.clock.advance(10000);
  assert.equal(h.driver.say("Done."), true);
  assert.equal(h.child.says().length, 2);
});

test("listening state writes truthful listeningReason and connection fields into voice-status.json", async (t) => {
  const h = await startDriver(t);
  h.driver.handleLine(
    JSON.stringify({
      type: "listening",
      listening: true,
      reason: null,
      connection: "open",
    }),
  );
  let status = h.readStatus();
  assert.equal(status.listening, true);
  assert.equal(status.listeningReason, null);
  assert.equal(status.connection, "open");

  h.driver.handleLine(
    JSON.stringify({
      type: "listening",
      listening: true,
      reason: "idle_sleep",
      connection: "idle",
    }),
  );
  status = h.readStatus();
  assert.equal(status.listening, true, "local mic listening stays true");
  assert.equal(status.listeningReason, "idle_sleep");
  assert.equal(status.connection, "idle");

  h.driver.handleLine(
    JSON.stringify({
      type: "listening",
      listening: false,
      reason: "mic_stall",
      connection: "idle",
    }),
  );
  status = h.readStatus();
  assert.equal(status.listening, false);
  assert.equal(status.listeningReason, "mic_stall");
  assert.equal(status.connection, "idle");
});

test("createLiveSession attaches a string-helper summary to a done settle result", async (t) => {
  const dir = tempDir(t, "jev-voice-live-");
  const stateDir = join(dir, "state");
  const runsDir = join(dir, "runs");
  const summarizeCalls = [];
  let decisions = 0;
  let frameSeq = 0;
  const session = createLiveSession({
    goal: "read my unread email",
    config: defaultConfig(),
    stateDir,
    runsDir,
    stringHelper: {
      summarize: async (args) => {
        summarizeCalls.push(args);
        return "You have 3 unread messages.";
      },
    },
    perceive: async () => ({
      state: {
        app: "Mail",
        window_title: "Inbox",
        focused: null,
        elements: [
          {
            id: "e1",
            role: "static_text",
            label: "Unread",
            value: "3 messages",
          },
        ],
      },
      frame: { seq: frameSeq++ },
    }),
    decide: () => {
      decisions += 1;
      if (decisions === 1) {
        return {
          outcome: "act",
          action: "read_screen",
          reason: "model_choice",
        };
      }
      return { outcome: "stop", action: "stop", reason: "done" };
    },
    sender: async () => ({ ok: true }),
    pollMs: 5,
  });
  const result = await session.settled;
  assert.equal(result.status, "done");
  assert.equal(summarizeCalls.length, 1);
  assert.equal(summarizeCalls[0].goal, "read my unread email");
  assert.match(summarizeCalls[0].observation, /Mail/);
  assert.match(summarizeCalls[0].observation, /Unread: 3 messages/);
  assert.equal(result.answer, "You have 3 unread messages.");
});

test("createLiveSession leaves the result without a summary when the string helper fails", async (t) => {
  const dir = tempDir(t, "jev-voice-live-fail-");
  const stateDir = join(dir, "state");
  const runsDir = join(dir, "runs");
  let decisions = 0;
  let frameSeq = 0;
  const session = createLiveSession({
    goal: "read my unread email",
    config: defaultConfig(),
    stateDir,
    runsDir,
    stringHelper: {
      summarize: async () => {
        throw new Error("helper unavailable");
      },
    },
    perceive: async () => ({
      state: {
        app: "Mail",
        window_title: "Inbox",
        focused: null,
        elements: [{ id: "e1", role: "static_text", label: "Unread" }],
      },
      frame: { seq: frameSeq++ },
    }),
    decide: () => {
      decisions += 1;
      if (decisions === 1) {
        return {
          outcome: "act",
          action: "read_screen",
          reason: "model_choice",
        };
      }
      return { outcome: "stop", action: "stop", reason: "done" };
    },
    sender: async () => ({ ok: true }),
    pollMs: 5,
  });
  const result = await session.settled;
  assert.equal(result.status, "done");
  assert.equal(result.answer, undefined);
});
