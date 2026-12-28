// speech-http transport in the voice driver: audio turns stream PCM to the
// child, fall back to the text pipeline, enforce control safety, abort on
// barge-in and supersede, and route brain calls through voice.brain. Fakes
// only: no audio device, network or real child process runs here.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { ANSWER_FILE, readAnswer, writePending } from "../confirm-channel.mjs";
import { DEFAULT_CHAT_DECIDER_PROMPT } from "../chat-brain.mjs";
import { defaultConfig } from "../config.mjs";
import { pcm16ToWav } from "../speech-turn-client.mjs";
import {
  buildVoicePlan,
  createVoiceDriver,
  defaultVoiceClientPath,
  readVoiceStatus,
} from "../voice.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error(`timeout waiting for ${label}`);
}

function minimalEnv(dir, extra = {}) {
  return {
    HOME: dir,
    BRAID_HOME: join(dir, "braid"),
    PATH: process.env.PATH ?? "",
    ...extra,
  };
}

function makeWavBase64(ms = 500) {
  const pcm = Buffer.alloc(Math.round((16000 * 2 * ms) / 1000));
  for (let i = 0; i < pcm.length; i += 2) {
    pcm.writeInt16LE(Math.round(Math.sin(i / 20) * 4000), i);
  }
  return pcm16ToWav(pcm, 16000).toString("base64");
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
        let msg;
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

  emitMessage(msg) {
    this.stdout.write(`${JSON.stringify(msg)}\n`);
  }

  emitAsk(msg) {
    this.emitMessage({ type: "ask", ...msg });
  }

  emitAudio(msg) {
    this.emitMessage({ type: "ask_audio", ...msg });
  }

  emitShadow(id, text) {
    this.emitMessage({ type: "shadow_transcript", id, text });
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

  answerFor(id) {
    const found = this.answers().find((m) => m.id === id);
    return found ? found.text : null;
  }
}

function makeSessionRunner() {
  const runner = (ctx) => {
    let settleFn = null;
    const settled = new Promise((resolve) => {
      settleFn = resolve;
    });
    let done = false;
    const session = {
      goal: ctx.goal,
      kind: ctx.kind,
      game: ctx.game,
      startedAt: ctx.startedAt,
      settled,
      aborts: [],
      statusObj: {
        status: "running",
        paused: false,
        steps: 0,
        lastAction: null,
        pending: null,
        question: null,
      },
      steer: () => ({ ok: true }),
      pause() {},
      resume() {},
      abort(reason) {
        this.aborts.push(reason ?? "abort");
        if (!done) {
          done = true;
          settleFn({
            status: "stopped_by_owner",
            reason: reason ?? "owner_stop",
            steps: [],
          });
        }
      },
      status: () => ({ ...session.statusObj }),
      release: () => ({ ok: true }),
    };
    runner.sessions.push(session);
    return session;
  };
  runner.sessions = [];
  return runner;
}

async function startDriver(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jev-voice-speech-http-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const voiceDir = join(dir, "voice");
  const stateDir = join(dir, "state");
  const runsDir = join(dir, "runs");
  mkdirSync(voiceDir, { recursive: true });
  const child = new FakeVoiceChild();
  const logs = [];
  const sessionRunner = overrides.sessionRunner ?? makeSessionRunner();
  const driver = await createVoiceDriver({
    voiceDir,
    stateDir,
    runsDir,
    env: minimalEnv(dir, {
      FISH_API_KEY: "test-key",
      AGENT_ZERO_API_KEY_P0: "fake-test-key-not-real",
    }),
    fishKey: "test-key",
    pollMs: 5,
    childFactory: () => child,
    sessionRunner,
    log: (kind, data) => logs.push({ kind, data }),
    logFile: join(dir, "driver.log"),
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
    logs,
    sessionRunner,
    readStatus: () => readVoiceStatus(stateDir),
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((resolveP) => {
    resolve = resolveP;
  });
  return { promise, resolve };
}

test("defaultVoiceClientPath and buildVoicePlan wire the speech-http IPC contract", () => {
  const clientPath = defaultVoiceClientPath({
    config: { voice: { mode: "speech-http" } },
  });
  assert.equal(basename(clientPath), "speech-http-voice.mjs");
  const plan = buildVoicePlan({
    voiceDir: "/tmp/v",
    stateDir: "/tmp/s",
    runsDir: "/tmp/r",
    voiceClientPath: clientPath,
    config: { voice: { mode: "speech-http" } },
  });
  assert.ok(plan.ipc.in.includes("ask_audio"));
  assert.ok(plan.ipc.out.includes("play_pcm"));
  assert.ok(plan.ipc.out.includes("play_end"));
  assert.ok(plan.ipc.out.includes("stop_playback"));
});

test("speech turn streams play_pcm then play_end and updates lastReply without local TTS", async (t) => {
  const chunks = [];
  const speechTurnClient = {
    async runTurn({ signal, onAudioChunk }) {
      void signal;
      await onAudioChunk(Buffer.alloc(4800));
      chunks.push(4800);
      return {
        type: "speech",
        transcript: "Проверил, всё хорошо",
        audioBytes: 4800,
        cost: { usdMicros: 100 },
      };
    },
  };
  const h = await startDriver(t, { driver: { speechTurnClient } });
  h.child.emitAudio({ id: "s1", wavBase64: makeWavBase64(), durationMs: 500 });
  await waitFor(
    () => h.child.sent.some((m) => m.type === "play_end"),
    "play_end for speech turn",
  );
  const sent = h.child.sent;
  const stopIdx = sent.findIndex((m) => m.type === "stop_playback");
  const pcmIdx = sent.findIndex((m) => m.type === "play_pcm" && m.id === "s1");
  const endIdx = sent.findIndex((m) => m.type === "play_end" && m.id === "s1");
  assert.ok(
    stopIdx >= 0 && pcmIdx > stopIdx,
    "stop_playback precedes play_pcm",
  );
  assert.ok(endIdx > pcmIdx, "play_end follows play_pcm");
  assert.equal(sent[pcmIdx].pcmBase64, Buffer.alloc(4800).toString("base64"));
  assert.equal(sent[endIdx].transcript, "Проверил, всё хорошо");
  assert.equal(h.driver.status().lastReply.text, "Проверил, всё хорошо");
  assert.equal(
    sent.filter((m) => m.type === "answer" || m.type === "say").length,
    0,
    "a speech turn is never re-spoken through local TTS",
  );
  assert.equal(chunks.length, 1);
});

test("desktop_task starts a session with the exact task goal and stops playback first", async (t) => {
  const sessionRunner = makeSessionRunner();
  const speechTurnClient = {
    async runTurn() {
      return {
        type: "desktop_task",
        task: "Открой калькулятор и посчитай 380000 плюс 15 процентов",
        cost: { usdMicros: 200 },
      };
    },
  };
  const h = await startDriver(t, {
    driver: { speechTurnClient },
    sessionRunner,
  });
  h.child.emitAudio({ id: "d1", wavBase64: makeWavBase64(), durationMs: 500 });
  await waitFor(() => sessionRunner.sessions.length === 1, "session start");
  assert.equal(
    sessionRunner.sessions[0].goal,
    "Открой калькулятор и посчитай 380000 плюс 15 процентов",
  );
  const sent = h.child.sent;
  const stopCount = sent.filter((m) => m.type === "stop_playback").length;
  assert.ok(stopCount >= 1, "stop_playback before the task starts");
  const cueIdx = sent.findIndex((m) => m.type === "cue");
  const lastStopIdx = sent
    .map((m, i) => (m.type === "stop_playback" ? i : -1))
    .reduce((a, b) => Math.max(a, b), -1);
  assert.ok(cueIdx === -1 || cueIdx > lastStopIdx);
  assert.equal(
    h.readStatus().activeSession.goal,
    sessionRunner.sessions[0].goal,
  );
});

test("shadow_transcript updates lastAsk for the current id and ignores a stale id", async (t) => {
  const gate = deferred();
  const speechTurnClient = {
    async runTurn() {
      await gate.promise;
      return { type: "speech", transcript: "ok", audioBytes: 0 };
    },
  };
  const h = await startDriver(t, { driver: { speechTurnClient } });
  h.child.emitAudio({ id: "d2", wavBase64: makeWavBase64(), durationMs: 200 });
  h.child.emitShadow("d2", "свежий текст");
  await waitFor(
    () => h.driver.status().lastAsk?.text === "свежий текст",
    "current shadow text",
  );
  h.child.emitAudio({ id: "d3", wavBase64: makeWavBase64(), durationMs: 200 });
  h.child.emitShadow("d2", "устаревший текст");
  await sleep(30);
  assert.equal(h.driver.status().lastAsk?.text, "свежий текст");
  gate.resolve();
  await waitFor(
    () => h.child.sent.some((m) => m.type === "play_end" && m.id === "d3"),
    "d3 play_end",
  );
});

test("control confirm_yes without a pending file replies and writes no answer", async (t) => {
  const speechTurnClient = {
    async runTurn() {
      return { type: "control", kind: "confirm_yes" };
    },
  };
  const h = await startDriver(t, { driver: { speechTurnClient } });
  h.child.emitAudio({ id: "c1", wavBase64: makeWavBase64(), durationMs: 200 });
  await waitFor(() => h.child.answerFor("c1") !== null, "no pending reply");
  assert.equal(h.child.answerFor("c1"), "There is no pending confirmation.");
  assert.equal(readAnswer(h.stateDir), null);
  assert.equal(existsSync(join(h.stateDir, ANSWER_FILE)), false);
});

test("control confirm_yes with a pending file writes the confirmation answer", async (t) => {
  const speechTurnClient = {
    async runTurn() {
      return { type: "control", kind: "confirm_yes" };
    },
  };
  const h = await startDriver(t, { driver: { speechTurnClient } });
  const now = Date.now();
  const confirmId = "confirm-0123456789abcdef";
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
  h.child.emitAudio({ id: "c2", wavBase64: makeWavBase64(), durationMs: 200 });
  await waitFor(() => h.child.answerFor("c2") !== null, "confirmed reply");
  assert.equal(h.child.answerFor("c2"), "Confirmed.");
  const answer = readAnswer(h.stateDir);
  assert.equal(answer?.ok, true);
  assert.equal(answer?.confirmId, confirmId);
});

test("control stop with no active session replies Nothing is running.", async (t) => {
  const speechTurnClient = {
    async runTurn() {
      return { type: "control", kind: "stop" };
    },
  };
  const h = await startDriver(t, { driver: { speechTurnClient } });
  h.child.emitAudio({ id: "c3", wavBase64: makeWavBase64(), durationMs: 200 });
  await waitFor(() => h.child.answerFor("c3") !== null, "stop reply");
  assert.equal(h.child.answerFor("c3"), "Nothing is running.");
});

test("fallback with a shadow status transcript answers from the text pipeline", async (t) => {
  const entered = deferred();
  const gate = deferred();
  const speechTurnClient = {
    async runTurn() {
      entered.resolve();
      await gate.promise;
      return { type: "fallback", reason: "daily_budget" };
    },
  };
  const h = await startDriver(t, {
    driver: { speechTurnClient, chatDecider: null },
  });
  h.child.emitAudio({ id: "f1", wavBase64: makeWavBase64(), durationMs: 200 });
  await entered.promise;
  h.child.emitShadow("f1", "status");
  await waitFor(
    () => h.driver.status().lastAsk?.text === "status",
    "shadow status stored",
  );
  gate.resolve();
  await waitFor(() => h.child.answerFor("pipe-f1") !== null, "status answer");
  const text = h.child.answerFor("pipe-f1");
  assert.match(text, /No session is running\./);
  assert.equal(
    h.child.sent.filter((m) => m.type === "play_pcm").length,
    0,
    "fallback never streams PCM",
  );
});

test("fallback without a shadow transcript asks the caller to repeat", async (t) => {
  const speechTurnClient = {
    async runTurn() {
      return { type: "fallback", reason: "rate_limited" };
    },
  };
  const h = await startDriver(t, { driver: { speechTurnClient } });
  h.child.emitAudio({ id: "f2", wavBase64: makeWavBase64(), durationMs: 200 });
  await waitFor(
    () => h.child.answerFor("f2") === "I did not catch that. Please repeat.",
    "repeat reply",
    2500,
  );
  assert.equal(h.child.sent.filter((m) => m.type === "play_pcm").length, 0);
});

test("barge_in aborts the in-flight speech turn and sends no play_end", async (t) => {
  let seenSignal = null;
  const speechTurnClient = {
    runTurn({ signal }) {
      seenSignal = signal;
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve({ type: "aborted" }), {
          once: true,
        });
      });
    },
  };
  const h = await startDriver(t, { driver: { speechTurnClient } });
  h.child.emitAudio({ id: "b1", wavBase64: makeWavBase64(), durationMs: 200 });
  await waitFor(() => seenSignal !== null, "runTurn entered");
  h.child.emitMessage({ type: "barge_in", at: Date.now() });
  await waitFor(() => seenSignal.aborted === true, "barge abort", 500);
  await sleep(20);
  assert.equal(
    h.child.sent.filter((m) => m.type === "play_end" && m.id === "b1").length,
    0,
  );
});

test("a new ask_audio supersedes and aborts the previous speech turn", async (t) => {
  const calls = [];
  const client = {
    runTurn({ signal, onAudioChunk }) {
      const index = calls.length;
      calls.push({ signal });
      if (index === 0) {
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve({ type: "aborted" }), {
            once: true,
          });
        });
      }
      return (async () => {
        await onAudioChunk(Buffer.alloc(960));
        return { type: "speech", transcript: "second", audioBytes: 960 };
      })();
    },
  };
  const h = await startDriver(t, { driver: { speechTurnClient: client } });
  h.child.emitAudio({ id: "x1", wavBase64: makeWavBase64(), durationMs: 200 });
  await waitFor(() => calls.length === 1, "x1 runTurn entered");
  h.child.emitAudio({ id: "x2", wavBase64: makeWavBase64(), durationMs: 200 });
  await waitFor(() => calls.length === 2, "x2 runTurn entered");
  await waitFor(() => calls[0].signal.aborted === true, "x1 aborted", 500);
  await waitFor(
    () => h.child.sent.some((m) => m.type === "play_end" && m.id === "x2"),
    "x2 play_end",
  );
  const pcm = h.child.sent.filter((m) => m.type === "play_pcm");
  assert.ok(pcm.length >= 1);
  for (const msg of pcm) assert.equal(msg.id, "x2");
  assert.equal(
    h.child.sent.filter((m) => m.type === "play_end" && m.id === "x1").length,
    0,
  );
});

test("voice.brain model and reasoning_effort reach the decoder and brain calls", async (t) => {
  const bodies = [];
  const fetchImpl = async (url, init) => {
    void url;
    const body = JSON.parse(init.body);
    bodies.push(body);
    const system = String(body.messages?.[0]?.content ?? "");
    const isDecider = system.includes("Return ONLY one JSON object");
    const content = isDecider
      ? JSON.stringify({ action: "chat", text: "", goal: "" })
      : "Всё хорошо, тест прошёл.";
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { role: "assistant", content } }],
        model: body.model,
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    };
  };
  const cfg = defaultConfig();
  const h = await startDriver(t, {
    driver: {
      config: cfg,
      fetchImpl,
      chatDecider: null,
      chatAnswer: null,
    },
  });
  h.child.emitAsk({
    id: "b1",
    request: "Расскажи коротко, как дела на рынке сегодня?",
  });
  await waitFor(() => h.child.answerFor("b1") !== null, "brain answer");
  assert.equal(h.child.answerFor("b1"), "Всё хорошо, тест прошёл.");
  assert.ok(
    bodies.length >= 2,
    `expected decider and brain calls, got ${bodies.length}`,
  );
  for (const body of bodies) {
    assert.equal(body.model, "qwen-3-8-flash");
    assert.equal(body.reasoning_effort, "none");
  }
  assert.ok(
    bodies.some((b) =>
      String(b.messages?.[0]?.content ?? "").includes(
        DEFAULT_CHAT_DECIDER_PROMPT.slice(0, 40),
      ),
    ),
  );
});

test("injected chatDecider and chatAnswer override voice.brain without fetch", async (t) => {
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    throw new Error("fetch must not be called with injected handlers");
  };
  const h = await startDriver(t, {
    driver: {
      config: defaultConfig(),
      fetchImpl,
      chatDecider: async () => ({
        ok: true,
        action: "chat",
        text: "",
        goal: "",
      }),
      chatAnswer: async () => ({ ok: true, text: "Ответ из инъекции." }),
    },
  });
  h.child.emitAsk({
    id: "b2",
    request: "Расскажи коротко, как дела на рынке сегодня?",
  });
  await waitFor(() => h.child.answerFor("b2") !== null, "injected answer");
  assert.equal(h.child.answerFor("b2"), "Ответ из инъекции.");
  assert.equal(fetchCalls, 0);
});

test("driver shutdown during an in-flight speech turn aborts runTurn and settles cleanly", async (t) => {
  let seenSignal = null;
  const speechTurnClient = {
    runTurn({ signal }) {
      seenSignal = signal;
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve({ type: "aborted" }), {
          once: true,
        });
      });
    },
  };
  const h = await startDriver(t, { driver: { speechTurnClient } });
  h.child.emitAudio({ id: "z1", wavBase64: makeWavBase64(), durationMs: 200 });
  await waitFor(() => seenSignal !== null, "runTurn entered");
  const result = await h.driver.shutdown("test_done");
  assert.equal(result.ok, true);
  assert.equal(seenSignal.aborted, true);
  const doneResult = await h.driver.done;
  assert.equal(doneResult.reason, "test_done");
  assert.equal(h.child.sent.filter((m) => m.type === "play_pcm").length, 0);
});
