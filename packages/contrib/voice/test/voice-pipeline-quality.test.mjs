// Pipeline voice quality: minimal ack policy, local start cue IPC, spoken-only
// text cleanup, settle summary and question handling, per-turn LLM abort and
// epoch guards, barge_in parent handling, child env wiring and the two-tier
// Fish TTS fallback chain. All tests use fakes; zero mic/speaker/network use.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  classifyVoiceRequest,
  createVoiceDriver,
  sessionSettledSpeech,
  speechFriendly,
} from "../../controller/voice.mjs";
import { defaultConfig } from "../../controller/config.mjs";
import {
  createLocalVoiceTts,
  resolveLocalVoiceConfig,
} from "../local-voice-client.mjs";
import { createFishHttpTts } from "../tts-engines.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, what, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error(`timeout waiting for ${what}`);
}

function tempDir(t, prefix = "voice-pq-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function deferred() {
  let resolvePromise;
  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}

class FakeChild extends EventEmitter {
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
        try {
          const msg = JSON.parse(line);
          this.sent.push(msg);
          if (msg?.type === "stop") this.exit(0, null);
        } catch {
          // ignore malformed line in fake child
        }
      }
    });
  }
  exit(code = 0, signal = null) {
    if (this.exitCode != null) return;
    this.exitCode = code;
    this.signalCode = signal;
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
  cues() {
    return this.sent.filter((m) => m.type === "cue");
  }
  answerFor(id) {
    return this.answers().find((m) => m.id === id)?.text ?? null;
  }
}

function makeSessionRunner() {
  const sessions = [];
  const runner = async (ctx) => {
    let settleFn;
    const settled = new Promise((resolve) => {
      settleFn = resolve;
    });
    const session = {
      goal: ctx.goal,
      kind: ctx.kind,
      steps: 0,
      status: "running",
      steers: [],
      settled,
      settledDone: false,
      steer(text) {
        this.steers.push(text);
        return { ok: true };
      },
      pause() {},
      resume() {},
      abort() {
        this.finish({ status: "stopped_by_owner", steps: [] });
      },
      finish(result) {
        if (this.settledDone) return;
        this.settledDone = true;
        settleFn(result);
      },
      release() {
        return { ok: true };
      },
    };
    sessions.push(session);
    return session;
  };
  runner.sessions = sessions;
  return runner;
}

async function startDriver(t, { voice = {}, driver = {} } = {}) {
  const dir = tempDir(t);
  const child = new FakeChild();
  const logs = [];
  const sessionRunner = driver.sessionRunner ?? makeSessionRunner();
  const baseVoice = defaultConfig().voice;
  const cfg = {
    ...defaultConfig(),
    voice: {
      ...baseVoice,
      ...voice,
      tts: { ...baseVoice.tts, ...(voice.tts ?? {}) },
    },
  };
  let childEnv = null;
  const driverObj = await createVoiceDriver({
    voiceDir: join(dir, "voice"),
    stateDir: join(dir, "state"),
    runsDir: join(dir, "runs"),
    env: {
      HOME: dir,
      BRAID_HOME: join(dir, "braid"),
      PATH: "/usr/bin:/bin",
      FISH_API_KEY: "test-key",
    },
    fishKey: "test-key",
    config: cfg,
    childFactory: (opts) => {
      childEnv = opts.env;
      return child;
    },
    sessionRunner,
    pollMs: 0,
    logFile: join(dir, "driver.log"),
    log: (kind, data) => logs.push({ kind, data }),
    installSignals: false,
    watchParentStdin: false,
    childStopTimeoutMs: 80,
    childKillTimeoutMs: 40,
    settleTimeoutMs: 400,
    ...driver,
  });
  t.after(async () => {
    try {
      await driverObj.shutdown("test_done");
    } catch {
      // driver already stopped
    }
  });
  return {
    dir,
    child,
    driver: driverObj,
    logs,
    sessionRunner,
    childEnv: () => childEnv,
  };
}

// ── speechFriendly and question grammar ─────────────────────────────────────

test("speechFriendly strips markdown, shortens links and paths, caps cleanly", () => {
  const raw =
    "## Итог\n**Готово**: отчёт `out.txt` [подробнее](https://example.com/docs/a?x=1) " +
    "смотри https://docs.example.org/path?q=2 и файл /tmp/work/report.txt; финал.";
  const clean = speechFriendly(raw);
  assert.ok(!clean.includes("*"), clean);
  assert.ok(!clean.includes("`"), clean);
  assert.ok(!clean.includes("#"), clean);
  assert.ok(!clean.includes("](https"), clean);
  assert.ok(!clean.includes("/tmp/work/"), clean);
  assert.ok(!clean.includes("q=2"), clean);
  assert.ok(clean.includes("подробнее"), clean);
  assert.ok(clean.includes("docs.example.org"), clean);
  assert.ok(clean.includes("report.txt"), clean);
  assert.ok(!clean.includes(";"), clean);

  const longText = "слово ".repeat(120).trim();
  const capped = speechFriendly(longText, 60);
  assert.ok(capped.length <= 60, String(capped.length));
  assert.ok(capped.endsWith("."), capped);
  assert.ok(!capped.endsWith(" ."));
  assert.equal(speechFriendly("", 40), "");
});

test("ambiguous pure questions classify as chat while explicit actions stay goals", () => {
  for (const text of [
    "Сколько будет два плюс два",
    "Сколько будет два плюс два?",
    "Почему небо голубое",
    "Что такое фотосинтез",
    "Какой сегодня день недели",
    "Where is the capital of France",
  ]) {
    assert.equal(classifyVoiceRequest(text).intent, "chat", text);
  }
  for (const text of [
    "Открой калькулятор",
    "Play dosbox game",
    "Open Safari and search for weather",
  ]) {
    assert.notEqual(classifyVoiceRequest(text).intent, "chat", text);
  }
});

// ── Minimal ack policy, chime cue, echo compatibility ───────────────────────

test("minimal acks default: goal start sends local start cue, zero spoken ack; startChime false is silent", async (t) => {
  const a = await startDriver(t, {
    driver: {
      chatDecider: async () => ({
        ok: true,
        action: "goal.new",
        goal: "open Calculator",
        text: "",
      }),
    },
  });
  await a.driver.handleAsk({ id: "g1", request: "Открой калькулятор" });
  assert.equal(a.sessionRunner.sessions.length, 1);
  assert.equal(a.child.answers().length, 0);
  assert.deepEqual(a.child.cues(), [{ type: "cue", cue: "start" }]);

  const b = await startDriver(t, {
    voice: { startChime: false },
    driver: {
      chatDecider: async () => ({
        ok: true,
        action: "goal.new",
        goal: "open Calculator",
        text: "",
      }),
    },
  });
  await b.driver.handleAsk({ id: "g1", request: "Открой калькулятор" });
  assert.equal(b.sessionRunner.sessions.length, 1);
  assert.equal(b.child.cues().length, 0);
  assert.equal(b.child.answers().length, 0);
});

test("minimal steering speaks no ack while echo mode keeps legacy acks", async (t) => {
  const steerDecider = async () => ({
    ok: true,
    action: "goal.steer",
    goal: "нажми влево",
    text: "",
  });
  const minimal = await startDriver(t, {
    driver: { chatDecider: steerDecider },
  });
  await minimal.driver.handleAsk({ id: "g1", request: "открой досбокс" });
  assert.equal(minimal.sessionRunner.sessions.length, 1);
  const session = minimal.sessionRunner.sessions[0];
  await minimal.driver.handleAsk({ id: "s1", request: "нажми влево" });
  assert.deepEqual(session.steers, ["нажми влево"]);
  assert.equal(minimal.child.answerFor("s1"), null);
  assert.ok(minimal.logs.some((l) => l.kind === "voice_steer_minimal_ack"));

  const echo = await startDriver(t, {
    voice: { acks: "echo" },
    driver: { chatDecider: steerDecider },
  });
  await echo.driver.handleAsk({ id: "g1", request: "открой досбокс" });
  assert.ok(echo.child.answerFor("g1"));
  await echo.driver.handleAsk({ id: "s1", request: "нажми влево" });
  assert.equal(echo.child.answerFor("s1"), "Принял.");
});

// ── Ambiguous question routing + stale LLM guards ───────────────────────────

test("pure question without question mark answers via chatAnswer and starts no desktop session", async (t) => {
  const chatCalls = [];
  const h = await startDriver(t, {
    driver: {
      chatDecider: async () => ({ ok: false }),
      chatAnswer: async ({ text }) => {
        chatCalls.push(text);
        return { ok: true, text: "Четыре." };
      },
    },
  });
  await h.driver.handleAsk({ id: "q1", request: "Сколько будет два плюс два" });
  assert.deepEqual(chatCalls, ["Сколько будет два плюс два"]);
  assert.equal(h.sessionRunner.sessions.length, 0);
  assert.equal(h.child.answerFor("q1"), "Четыре.");
});

test("explicit goal command starts computer session via decider", async (t) => {
  const h = await startDriver(t, {
    driver: {
      chatDecider: async () => ({
        ok: true,
        action: "goal.new",
        goal: "открой калькулятор",
        text: "",
      }),
    },
  });
  await h.driver.handleAsk({ id: "g1", request: "Открой калькулятор" });
  assert.equal(h.sessionRunner.sessions.length, 1);
});

test("late turn-1 brain answer is dropped after turn 2 starts, signal aborted", async (t) => {
  const first = deferred();
  const signals = [];
  let calls = 0;
  const h = await startDriver(t, {
    driver: {
      chatDecider: async () => ({ ok: true, action: "chat", text: "" }),
      chatAnswer: ({ signal }) => {
        signals.push(signal);
        calls += 1;
        if (calls === 1) return first.promise;
        return Promise.resolve({ ok: true, text: "Второй ответ." });
      },
    },
  });
  const p1 = h.driver.handleAsk({ id: "t1", request: "первый вопрос?" });
  await waitFor(() => calls === 1, "turn 1 reached brain");
  assert.ok(signals[0] instanceof globalThis.AbortSignal);
  await h.driver.handleAsk({ id: "t2", request: "второй вопрос?" });
  assert.equal(signals[0].aborted, true, "turn 2 aborted turn 1 signal");
  first.resolve({ ok: true, text: "Поздний первый ответ" });
  await p1;
  assert.deepEqual(
    h.child.answers().map((a) => [a.id, a.text]),
    [["t2", "Второй ответ."]],
  );
  assert.equal(h.child.answerFor("t1"), null);
  assert.ok(h.logs.some((l) => l.kind === "voice_chat_stale_ignored"));
});

test("barge_in IPC aborts in-flight decider, blocks late goal.new and keeps desktop session alive", async (t) => {
  const deciderCall = deferred();
  let seenSignal = null;
  const h = await startDriver(t, {
    driver: {
      chatDecider: ({ signal }) => {
        seenSignal = signal;
        return deciderCall.promise;
      },
    },
  });
  const pending = h.driver.handleAsk({
    id: "b1",
    request: "Открой калькулятор",
  });
  await waitFor(() => seenSignal !== null, "decider called");
  h.driver.handleLine(JSON.stringify({ type: "barge_in", at: 777 }));
  assert.equal(seenSignal.aborted, true);
  assert.ok(h.logs.some((l) => l.kind === "voice_barge_in"));
  deciderCall.resolve({
    ok: true,
    action: "goal.new",
    goal: "open Calculator",
    text: "",
  });
  await pending;
  assert.equal(h.sessionRunner.sessions.length, 0);
  assert.equal(h.child.answers().length, 0);
  assert.equal(h.child.cues().length, 0);

  // With an active session running, barge_in alone must not abort the session.
  const activeH = await startDriver(t, {
    driver: {
      chatDecider: async () => ({
        ok: true,
        action: "goal.new",
        goal: "open Calculator",
        text: "",
      }),
    },
  });
  await activeH.driver.handleAsk({ id: "run1", request: "Открой калькулятор" });
  assert.ok(activeH.driver.activeSession());
  activeH.driver.handleLine(JSON.stringify({ type: "barge_in", at: 900 }));
  assert.ok(
    activeH.driver.activeSession(),
    "barge-in alone keeps desktop session",
  );
  assert.equal(activeH.sessionRunner.sessions[0].settledDone, false);
});

// ── Settle speech and Desk lastReply separation ─────────────────────────────

test("settle speaks one cleaned summary while lastReply keeps full summary text", async (t) => {
  const h = await startDriver(t, {
    driver: {
      chatDecider: async () => ({
        ok: true,
        action: "goal.new",
        goal: "open Calculator",
        text: "",
      }),
    },
  });
  await h.driver.handleAsk({ id: "g1", request: "Открой калькулятор" });
  const session = h.sessionRunner.sessions[0];
  const summary =
    "Готово. **Калькулятор** открыт, итог [подробнее](https://example.com/a) в /tmp/work/out.txt.";
  session.finish({ status: "done", summary });
  await waitFor(() => h.child.says().length >= 1, "settle say spoken");
  await sleep(20);
  assert.equal(h.child.says().length, 1, "exactly one settle summary spoken");
  const spoken = h.child.says()[0].text;
  assert.ok(!spoken.includes("*"), spoken);
  assert.ok(!spoken.includes("https://"), spoken);
  assert.ok(!spoken.includes("/tmp/work/"), spoken);
  assert.equal(h.driver.status().lastReply.text, summary);
  assert.equal(
    sessionSettledSpeech(
      "g",
      { status: "needs_owner", question: "Какой файл?" },
      "ru",
    ).includes("Какой файл?"),
    true,
  );
});

// ── Child env forwarding for config voice keys ──────────────────────────────

test("childEnv maps bargeIn, ownerOnly, aec and fallbackModel to LOCAL_VOICE_* env", async (t) => {
  const custom = await startDriver(t, {
    voice: {
      bargeIn: true,
      bargeInOwnerOnly: false,
      aec: false,
      tts: { fallbackModel: "s3-pro-free", dailyBudgetUsd: 1.25 },
    },
  });
  const env = custom.childEnv();
  assert.equal(env.LOCAL_VOICE_BARGE_IN, "1");
  assert.equal(env.LOCAL_VOICE_BARGE_IN_OWNER_ONLY, "0");
  assert.equal(env.LOCAL_VOICE_AEC, "0");
  assert.equal(env.LOCAL_VOICE_TTS_FALLBACK_MODEL, "s3-pro-free");
  assert.equal(env.LOCAL_VOICE_FISH_TTS_LATENCY, "low");
  assert.equal(env.LOCAL_VOICE_TTS_DAILY_BUDGET_USD, "1.25");

  const defs = await startDriver(t);
  const denv = defs.childEnv();
  assert.equal(denv.LOCAL_VOICE_BARGE_IN, "0");
  assert.equal(denv.LOCAL_VOICE_BARGE_IN_OWNER_ONLY, "1");
  assert.equal(denv.LOCAL_VOICE_AEC, "1");
  assert.equal(denv.LOCAL_VOICE_TTS_FALLBACK_MODEL, "");
});

// ── WP4 secondary Fish TTS fallback tier ────────────────────────────────────

function stubEngine() {
  return {
    speak: async () => ({ bytes: 0 }),
    flush() {},
    shutdown() {},
    isActive: () => false,
  };
}

test("createLocalVoiceTts wires secondary Fish model with -free prosody/budget safety", (t) => {
  const dir = tempDir(t);
  const base = resolveLocalVoiceConfig({
    env: { HOME: dir, FISH_VOICE_DIR: join(dir, "v"), FISH_API_KEY: "k" },
  });
  const calls = [];
  const instances = [];
  const createFishTtsImpl = (opts) => {
    calls.push(opts);
    const e = stubEngine();
    instances.push(e);
    return e;
  };
  createLocalVoiceTts({
    config: {
      ...base,
      fishTtsSpeed: 1.2,
      ttsFallbackModel: "s3-pro-free",
    },
    createFishTtsImpl,
  });
  assert.equal(calls.length, 2);
  const [secondaryOpts, primaryOpts] = calls;
  assert.equal(secondaryOpts.model, "s3-pro-free");
  assert.equal(secondaryOpts.speed, 1.0);
  assert.equal(secondaryOpts.latency, "balanced");
  assert.equal(secondaryOpts.priceUsdPerMBytes, 0);
  assert.equal(secondaryOpts.ledgerPath, null);
  assert.equal(primaryOpts.fallbackTts, instances[0]);
  assert.equal(secondaryOpts.fallbackTts !== null, true);
  assert.equal(primaryOpts.ledgerPath, base.ttsLedgerFile);

  calls.length = 0;
  createLocalVoiceTts({
    config: {
      ...base,
      fishTtsSpeed: 1.15,
      ttsFallbackModel: "s3-custom-paid",
    },
    createFishTtsImpl,
  });
  assert.equal(calls[0].priceUsdPerMBytes, 15);
  assert.equal(calls[0].speed, 1.15);
  assert.equal(calls[0].model, "s3-custom-paid");

  calls.length = 0;
  createLocalVoiceTts({
    config: { ...base, ttsFallbackModel: "s3-pro" },
    createFishTtsImpl,
  });
  assert.equal(
    calls.length,
    1,
    "same fallback model as primary is not built twice",
  );
});

function pcmResponse(bytes) {
  return {
    ok: true,
    status: 200,
    body: (async function* () {
      yield bytes;
    })(),
  };
}

test("primary budget exhausted falls back to s3-pro-free HTTP once without prosody and touches no paid ledger", async (t) => {
  const dir = tempDir(t);
  const paidLedger = join(dir, "paid-ledger.json");
  const fetched = [];
  const fetchImpl = async (url, init) => {
    fetched.push({
      url,
      model: init.headers.model,
      body: JSON.parse(init.body),
    });
    return pcmResponse(Buffer.from([1, 2, 3, 4]));
  };
  const player = {
    writes: [],
    write(b) {
      this.writes.push(Buffer.from(b));
    },
    flush() {},
    stop() {},
  };

  const secondary = createFishHttpTts({
    apiKey: "test-key",
    model: "s3-pro-free",
    referenceId: "ref-123",
    latency: "balanced",
    speed: 1.0,
    dailyBudgetUsd: 1,
    priceUsdPerMBytes: 0,
    ledgerPath: null,
    fetchImpl,
    player,
    fallbackTts: null,
    idleMs: 20,
    echoTailMs: 0,
  });
  const primary = createFishHttpTts({
    apiKey: "test-key",
    model: "s3-pro",
    referenceId: "ref-123",
    latency: "low",
    speed: 1.2,
    dailyBudgetUsd: 0.25,
    ledgerPath: paidLedger,
    fetchImpl,
    player,
    fallbackTts: secondary,
    idleMs: 20,
    echoTailMs: 0,
  });
  // Exhaust the paid daily budget up front by pre-seeding its ledger.
  const { writeFileSync, existsSync } = await import("node:fs");
  writeFileSync(
    paidLedger,
    JSON.stringify({
      day: new Date().toISOString().slice(0, 10),
      bytes: 20_000,
      requests: 5,
    }),
  );
  const before = (await import("node:fs")).readFileSync(paidLedger, "utf8");

  const result = await primary.speak("Привет мир", { lang: "ru" });
  assert.equal(
    fetched.length,
    1,
    "primary skipped on budget, one Fish HTTP call total",
  );
  assert.equal(fetched[0].model, "s3-pro-free");
  assert.equal(
    "prosody" in fetched[0].body,
    false,
    "s3-pro-free payload omits prosody",
  );
  assert.equal(result.fallback, true);
  assert.ok(player.writes.length >= 1, "secondary PCM reached player");
  assert.equal(
    (await import("node:fs")).readFileSync(paidLedger, "utf8"),
    before,
    "fallback did not consume primary paid budget",
  );
  assert.ok(existsSync(paidLedger));
  primary.shutdown();
});

test("primary 401 then secondary 401 terminates in local fallback with at most 2 Fish fetches", async (t) => {
  void t;
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    return { ok: false, status: 401, body: null };
  };
  const localFallback = {
    calls: [],
    speak(text) {
      this.calls.push(text);
      return Promise.resolve({ text, bytes: 0 });
    },
    flush() {},
    shutdown() {},
    isActive: () => false,
  };
  const player = { write() {}, flush() {}, stop() {} };
  const secondary = createFishHttpTts({
    apiKey: "test-key",
    model: "s3-pro-free",
    speed: 1.0,
    dailyBudgetUsd: 1,
    priceUsdPerMBytes: 0,
    ledgerPath: null,
    fetchImpl,
    player,
    fallbackTts: localFallback,
    idleMs: 20,
    echoTailMs: 0,
  });
  const primary = createFishHttpTts({
    apiKey: "test-key",
    model: "s3-pro",
    dailyBudgetUsd: 1,
    ledgerPath: null,
    fetchImpl,
    player,
    fallbackTts: secondary,
    idleMs: 20,
    echoTailMs: 0,
  });
  await primary.speak("Проверка связи", { lang: "ru" });
  assert.equal(
    fetchCalls,
    2,
    "strict chain primary -> secondary -> local, never loops",
  );
  assert.equal(localFallback.calls.length, 1);
  primary.shutdown();
});
