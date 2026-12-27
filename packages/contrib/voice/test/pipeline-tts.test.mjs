// TTS pipeline engines on injected fakes: Fish HTTP streaming, odd-byte
// alignment, request contract, daily spend ledger and budget boundary,
// 402/500/timeout fallback policy, barge-in flush with late-chunk suppression,
// Supertonic constructor shape and sentence order, and the provider facade.
// No microphone, player device, network call or pcmplay child is opened.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createVoiceTtsPipeline } from "../local-voice-client.mjs";
import { createFishHttpTts, createSupertonicTts } from "../tts-engines.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "voice-pipeline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makePlayer(events = null) {
  return {
    writes: [],
    flushes: 0,
    stops: 0,
    write(buf) {
      const copy = Buffer.from(buf);
      this.writes.push(copy);
      events?.push(["write", copy]);
    },
    flush() {
      this.flushes += 1;
      events?.push(["flush"]);
    },
    stop() {
      this.stops += 1;
      events?.push(["stop"]);
    },
  };
}

function makeFallback(name = "fallback") {
  const calls = [];
  const state = { flushes: 0, shutdowns: 0, active: false, name };
  return {
    calls,
    state,
    speak(text, { lang = "en" } = {}) {
      calls.push({ text, lang });
      return Promise.resolve({
        lang,
        chars: text.length,
        reason: "idle",
        firstByteMs: 1,
        genMs: 2,
        bytes: 4,
        sampleRate: 24000,
        audioMs: 0,
      });
    },
    flush() {
      state.flushes += 1;
      state.active = false;
    },
    isActive() {
      return state.active;
    },
    shutdown() {
      state.shutdowns += 1;
      state.active = false;
    },
  };
}

function makeControlledBody() {
  const queue = [];
  const waiters = [];
  let closed = false;
  return {
    push(chunk) {
      const value = Buffer.from(chunk);
      if (waiters.length > 0) waiters.shift()({ value, done: false });
      else queue.push(value);
    },
    close() {
      closed = true;
      while (waiters.length > 0) waiters.shift()({ done: true });
    },
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (queue.length > 0) {
            return Promise.resolve({ value: queue.shift(), done: false });
          }
          if (closed) return Promise.resolve({ done: true });
          return new Promise((resolve) => waiters.push(resolve));
        },
        return() {
          closed = true;
          return Promise.resolve({ done: true });
        },
      };
    },
  };
}

function bodyFromChunks(chunks) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield Buffer.from(chunk);
    },
  };
}

function writeSupertonicFixture(dir) {
  const modelDir = join(dir, "supertonic");
  mkdirSync(modelDir, { recursive: true });
  for (const name of [
    "duration_predictor.int8.onnx",
    "text_encoder.int8.onnx",
    "vector_estimator.int8.onnx",
    "vocoder.int8.onnx",
    "tts.json",
    "unicode_indexer.bin",
    "voice.bin",
  ]) {
    writeFileSync(join(modelDir, name), "");
  }
  return modelDir;
}

function makeFakeSupertonic({
  sampleCount = 4410,
  sampleRate = 44100,
  generateImpl = null,
} = {}) {
  const state = { ttsConfigs: [], generations: [], generationConfigs: [] };
  class GenerationConfig {
    constructor(config) {
      this.config = config;
      state.generationConfigs.push(config);
    }
  }
  class OfflineTts {
    constructor(config) {
      this.config = config;
      state.ttsConfigs.push(config);
    }
    generate({ text, generationConfig }) {
      state.generations.push({ text, generationConfig });
      if (generateImpl) return generateImpl({ text, generationConfig, state });
      const samples = new Float32Array(sampleCount);
      for (let i = 0; i < samples.length; i++) samples[i] = 0.25;
      return { samples, sampleRate };
    }
  }
  return { sherpa: { OfflineTts, GenerationConfig }, state };
}

// ── Fish HTTP ────────────────────────────────────────────────────────────────

test("Fish HTTP streams PCM before the body ends, aligns odd chunks and sends the documented request", async (t) => {
  const dir = tempDir(t);
  const ledgerPath = join(dir, "spend.json");
  const events = [];
  const player = makePlayer(events);
  const requests = [];
  let body = null;
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    body = makeControlledBody();
    return { ok: true, status: 200, body };
  };
  const tts = createFishHttpTts({
    apiKey: "test-fish-key",
    ledgerPath,
    fetchImpl,
    player,
    idleMs: 20,
    echoTailMs: 0,
    now: () => Date.UTC(2026, 0, 15, 12, 0, 0),
  });
  let settled = false;
  const pending = tts.speak("Привет мир", { lang: "ru" }).then((stats) => {
    settled = true;
    return stats;
  });
  await sleep(5);
  assert.equal(requests.length, 1);
  const { url, init } = requests[0];
  assert.equal(url, "https://api.fish.audio/v1/tts");
  assert.equal(init.method, "POST");
  assert.equal(init.headers.Authorization, "Bearer test-fish-key");
  assert.equal(init.headers["Content-Type"], "application/json");
  assert.equal(init.headers.model, "s3-pro");
  const bodyJson = JSON.parse(init.body);
  assert.equal(bodyJson.text, "Привет мир");
  assert.equal(bodyJson.reference_id, "8ff3d6856bb34a839a0aba13485b3721");
  assert.equal(bodyJson.format, "pcm");
  assert.equal(bodyJson.sample_rate, 24000);
  assert.equal(bodyJson.latency, "balanced");
  assert.equal(bodyJson.normalize, true);
  assert.deepEqual(bodyJson.prosody, { speed: 1, volume: 0 });

  body.push(Buffer.from([1, 2, 3]));
  await sleep(5);
  assert.equal(settled, false, "stream has not ended yet");
  assert.equal(player.writes.length, 1);
  assert.deepEqual([...player.writes[0]], [1, 2]);

  body.push(Buffer.from([4, 5]));
  await sleep(5);
  assert.equal(player.writes.length, 2);
  assert.deepEqual([...player.writes[1]], [3, 4]);

  body.push(Buffer.from([6]));
  await sleep(5);
  assert.equal(player.writes.length, 3);
  assert.deepEqual([...player.writes[2]], [5, 6]);
  assert.equal(
    Buffer.concat(player.writes).equals(Buffer.from([1, 2, 3, 4, 5, 6])),
    true,
    "no byte slipped across odd chunks",
  );
  body.close();
  const stats = await pending;
  assert.equal(stats.reason, "idle");
  assert.equal(stats.lang, "ru");
  assert.equal(stats.bytes, 6);
  assert.equal(stats.sampleRate, 24000);
  assert.ok(stats.firstByteMs !== null && stats.firstByteMs >= 0);

  const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
  assert.equal(ledger.day, "2026-01-15");
  assert.equal(ledger.bytes, Buffer.byteLength("Привет мир", "utf8"));
  assert.equal(ledger.requests, 1);
  assert.equal(typeof ledger.updatedAt, "string");
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.startsWith("spend.json.tmp")),
    [],
    "ledger written atomically without leftover temp file",
  );
  tts.shutdown();
});

test("Fish HTTP supports a getReader body stream and counts its ledger bytes", async (t) => {
  const dir = tempDir(t);
  const ledgerPath = join(dir, "spend.json");
  const player = makePlayer();
  const chunks = [Buffer.from([10, 11]), Buffer.from([12, 13])];
  let index = 0;
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    body: {
      getReader() {
        return {
          async read() {
            if (index >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: chunks[index++] };
          },
          releaseLock() {},
        };
      },
    },
  });
  const tts = createFishHttpTts({
    apiKey: "test-fish-key",
    ledgerPath,
    fetchImpl,
    player,
    idleMs: 10,
    echoTailMs: 0,
  });
  const stats = await tts.speak("Hi", { lang: "en" });
  assert.equal(stats.reason, "idle");
  assert.equal(
    Buffer.concat(player.writes).equals(Buffer.from([10, 11, 12, 13])),
    true,
  );
  assert.equal(JSON.parse(readFileSync(ledgerPath, "utf8")).bytes, 2);
  tts.shutdown();
});

test("Fish daily byte budget: Cyrillic UTF-8 cost, exact boundary, persistence and midnight reset", async (t) => {
  const dir = tempDir(t);
  const ledgerPath = join(dir, "spend.json");
  const fallback = makeFallback();
  const logs = [];
  let fetchCount = 0;
  const fetchImpl = async () => {
    fetchCount += 1;
    return {
      ok: true,
      status: 200,
      body: bodyFromChunks([Buffer.from([1, 2])]),
    };
  };
  let nowMs = Date.UTC(2026, 0, 15, 10, 0, 0);
  const engine = createFishHttpTts({
    apiKey: "test-fish-key",
    priceUsdPerMBytes: 1_000_000,
    dailyBudgetUsd: 12,
    ledgerPath,
    fetchImpl,
    fallbackTts: fallback,
    idleMs: 5,
    echoTailMs: 0,
    log: (kind, data) => logs.push({ kind, data }),
    now: () => nowMs,
  });
  const text = "Привет";
  const bytes = Buffer.byteLength(text, "utf8");
  assert.equal(bytes, 12);
  const first = await engine.speak(text, { lang: "ru" });
  assert.equal(first.reason, "idle");
  assert.equal(fetchCount, 1);
  assert.equal(fallback.calls.length, 0);
  const ledger1 = JSON.parse(readFileSync(ledgerPath, "utf8"));
  assert.equal(ledger1.day, "2026-01-15");
  assert.equal(ledger1.bytes, 12);
  assert.equal(ledger1.requests, 1);

  const second = await engine.speak(text, { lang: "ru" });
  assert.equal(fetchCount, 1);
  assert.equal(fallback.calls.length, 1);
  assert.deepEqual(fallback.calls[0], { text, lang: "ru" });
  assert.equal(second.fallback, true);
  assert.equal(second.fallbackReason, "daily_budget");
  assert.ok(
    logs.some(
      (row) =>
        row.kind === "tts_budget_fallback" &&
        row.data.reason === "daily_budget" &&
        row.data.budgetUsd === 12,
    ),
  );
  assert.equal(JSON.parse(readFileSync(ledgerPath, "utf8")).bytes, 12);

  // A fresh engine on the same day reloads the ledger from disk.
  const reloaded = createFishHttpTts({
    apiKey: "test-fish-key",
    priceUsdPerMBytes: 1_000_000,
    dailyBudgetUsd: 12,
    ledgerPath,
    fetchImpl,
    fallbackTts: fallback,
    idleMs: 5,
    echoTailMs: 0,
    now: () => nowMs,
  });
  const third = await reloaded.speak("Да", { lang: "ru" });
  assert.equal(fetchCount, 1);
  assert.equal(fallback.calls.length, 2);
  assert.equal(third.fallbackReason, "daily_budget");

  // Zero budget means zero Fish spend, always local fallback.
  const zeroBudget = createFishHttpTts({
    apiKey: "test-fish-key",
    dailyBudgetUsd: 0,
    ledgerPath: join(dir, "zero.json"),
    fetchImpl,
    fallbackTts: fallback,
    idleMs: 5,
    echoTailMs: 0,
    now: () => nowMs,
  });
  const zero = await zeroBudget.speak("Hi", { lang: "en" });
  assert.equal(fetchCount, 1);
  assert.equal(zero.fallback, true);
  assert.equal(zero.fallbackReason, "daily_budget");
  assert.equal(existsSync(join(dir, "zero.json")), false);

  // Next UTC day resets the day's byte total.
  nowMs = Date.UTC(2026, 0, 16, 0, 0, 5);
  const nextDay = await reloaded.speak("Да", { lang: "ru" });
  assert.equal(nextDay.reason, "idle");
  assert.equal(fetchCount, 2);
  const ledger2 = JSON.parse(readFileSync(ledgerPath, "utf8"));
  assert.equal(ledger2.day, "2026-01-16");
  assert.equal(ledger2.bytes, Buffer.byteLength("Да", "utf8"));
  assert.equal(ledger2.requests, 1);
});

test("Fish HTTP 402 disables Fish for the UTC day and commits no spend", async (t) => {
  const dir = tempDir(t);
  const ledgerPath = join(dir, "spend.json");
  const fallback = makeFallback();
  const logs = [];
  let fetchCount = 0;
  const fetchImpl = async () => {
    fetchCount += 1;
    return { ok: false, status: 402, body: bodyFromChunks([]) };
  };
  let nowMs = Date.UTC(2026, 0, 15, 10, 0, 0);
  const tts = createFishHttpTts({
    apiKey: "test-fish-key",
    ledgerPath,
    fetchImpl,
    fallbackTts: fallback,
    idleMs: 5,
    echoTailMs: 0,
    log: (kind, data) => logs.push({ kind, data }),
    now: () => nowMs,
  });
  const first = await tts.speak("Привет", { lang: "ru" });
  assert.equal(fetchCount, 1);
  assert.equal(fallback.calls.length, 1);
  assert.equal(first.fallback, true);
  assert.equal(first.fallbackReason, "http_402");
  assert.equal(existsSync(ledgerPath), false);
  assert.ok(
    logs.some(
      (row) => row.kind === "tts_fish_http_error" && row.data.status === 402,
    ),
  );
  assert.equal(
    JSON.stringify(logs).includes("test-fish-key"),
    false,
    "the API key never appears in logs",
  );
  const second = await tts.speak("Ещё", { lang: "ru" });
  assert.equal(fetchCount, 1, "402 keeps Fish disabled for the day");
  assert.equal(fallback.calls.length, 2);
  assert.equal(second.fallbackReason, "disabled_for_day");
});

test("Fish HTTP 500 falls back into cooldown, then retries after the cooldown", async (t) => {
  const dir = tempDir(t);
  const fallback = makeFallback();
  let fetchCount = 0;
  const fetchImpl = async () => {
    fetchCount += 1;
    return { ok: false, status: 500, body: bodyFromChunks([]) };
  };
  let nowMs = Date.UTC(2026, 0, 15, 10, 0, 0);
  const tts = createFishHttpTts({
    apiKey: "test-fish-key",
    ledgerPath: join(dir, "spend.json"),
    cooldownMs: 1000,
    fetchImpl,
    fallbackTts: fallback,
    idleMs: 5,
    echoTailMs: 0,
    now: () => nowMs,
  });
  const first = await tts.speak("Привет", { lang: "ru" });
  assert.equal(first.fallbackReason, "http_500");
  assert.equal(fetchCount, 1);
  assert.equal(fallback.calls.length, 1);
  const during = await tts.speak("Ещё", { lang: "ru" });
  assert.equal(fetchCount, 1);
  assert.equal(fallback.calls.length, 2);
  assert.equal(during.fallbackReason, "cooldown");
  nowMs += 1001;
  const after = await tts.speak("Снова", { lang: "ru" });
  assert.equal(fetchCount, 2);
  assert.equal(fallback.calls.length, 3);
  assert.equal(after.fallbackReason, "http_500");
});

test("Fish HTTP timeout aborts the request and resolves through local fallback", async (t) => {
  const dir = tempDir(t);
  const fallback = makeFallback();
  let fetches = 0;
  const fetchImpl = (_url, init) => {
    fetches += 1;
    return new Promise((_resolve, reject) => {
      const fail = () => {
        const err = new Error("aborted");
        err.name = "AbortError";
        reject(err);
      };
      if (init.signal.aborted) fail();
      else init.signal.addEventListener("abort", fail, { once: true });
    });
  };
  const tts = createFishHttpTts({
    apiKey: "test-fish-key",
    timeoutMs: 25,
    ledgerPath: join(dir, "spend.json"),
    fetchImpl,
    fallbackTts: fallback,
    idleMs: 5,
    echoTailMs: 0,
  });
  const result = await tts.speak("Привет", { lang: "ru" });
  assert.equal(fetches, 1);
  assert.equal(fallback.calls.length, 1);
  assert.equal(result.fallback, true);
  assert.equal(result.fallbackReason, "timeout");
});

test("Fish HTTP stream break after partial audio does not double-speak the sentence", async (t) => {
  const dir = tempDir(t);
  const player = makePlayer();
  const fallback = makeFallback();
  const logs = [];
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    body: {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from([1, 2]);
        throw new Error("connection reset");
      },
    },
  });
  const tts = createFishHttpTts({
    apiKey: "test-fish-key",
    ledgerPath: join(dir, "spend.json"),
    fetchImpl,
    player,
    fallbackTts: fallback,
    idleMs: 10,
    echoTailMs: 0,
    log: (kind, data) => logs.push({ kind, data }),
  });
  const result = await tts.speak("Долгая фраза.", { lang: "ru" });
  assert.equal(result.reason, "stream_cut");
  assert.equal(fallback.calls.length, 0);
  assert.deepEqual([...player.writes[0]], [1, 2]);
  assert.ok(logs.some((row) => row.kind === "tts_fish_stream_cut"));
});

test("Fish HTTP missing API key never calls fetch and falls back immediately", async (t) => {
  const dir = tempDir(t);
  const fallback = makeFallback();
  let fetches = 0;
  const tts = createFishHttpTts({
    apiKey: "",
    ledgerPath: join(dir, "spend.json"),
    fetchImpl: async () => {
      fetches += 1;
      return { ok: true, status: 200, body: bodyFromChunks([]) };
    },
    fallbackTts: fallback,
    idleMs: 5,
    echoTailMs: 0,
  });
  const result = await tts.speak("Привет", { lang: "ru" });
  assert.equal(fetches, 0);
  assert.equal(fallback.calls.length, 1);
  assert.equal(fallback.calls[0].text, "Привет");
  assert.equal(result.fallback, true);
  assert.equal(result.fallbackReason, "missing_api_key");
});

test("Fish HTTP resolves env.FISH_AUDIO_API_KEY when apiKey option is absent", async (t) => {
  const dir = tempDir(t);
  let seenAuth = null;
  const tts = createFishHttpTts({
    env: { FISH_AUDIO_API_KEY: "env-fish-key" },
    ledgerPath: join(dir, "spend.json"),
    fetchImpl: async (_url, init) => {
      seenAuth = init.headers.Authorization;
      return {
        ok: true,
        status: 200,
        body: bodyFromChunks([Buffer.from([1, 2])]),
      };
    },
    player: null,
    idleMs: 5,
    echoTailMs: 0,
  });
  const result = await tts.speak("Hi", { lang: "en" });
  assert.equal(result.reason, "idle");
  assert.equal(seenAuth, "Bearer env-fish-key");
});

test("Fish flush aborts the stream, resolves immediately, drops late chunks and keeps echo tail", async (t) => {
  const dir = tempDir(t);
  const events = [];
  const player = makePlayer(events);
  const fallback = makeFallback();
  const bodies = [];
  const signals = [];
  const fetchImpl = async (_url, init) => {
    const body = makeControlledBody();
    bodies.push(body);
    signals.push(init.signal);
    return { ok: true, status: 200, body };
  };
  const tts = createFishHttpTts({
    apiKey: "test-fish-key",
    ledgerPath: join(dir, "spend.json"),
    fetchImpl,
    player,
    fallbackTts: fallback,
    idleMs: 15,
    echoTailMs: 60,
  });
  const pending = tts.speak("Долгая фраза.", { lang: "ru" });
  await sleep(5);
  bodies[0].push(Buffer.from([1, 2]));
  await sleep(5);
  assert.equal(player.writes.length, 1);
  tts.flush();
  assert.equal(signals[0].aborted, true);
  assert.equal(player.flushes, 1);
  assert.equal(fallback.state.flushes, 1);
  assert.equal(tts.isActive(), false);
  const flushed = await pending;
  assert.equal(flushed.reason, "flushed");
  bodies[0].push(Buffer.from([3, 4]));
  await sleep(5);
  assert.equal(player.writes.length, 1, "late chunk after flush is dropped");

  // Natural completion keeps isActive true for the echo tail window.
  const second = tts.speak("Готово.", { lang: "ru" });
  await sleep(5);
  bodies[1].push(Buffer.from([5, 6]));
  bodies[1].close();
  const done = await second;
  assert.equal(done.reason, "idle");
  assert.equal(tts.isActive(), true);
  await sleep(80);
  assert.equal(tts.isActive(), false);
  tts.shutdown();
});

// ── Supertonic local ─────────────────────────────────────────────────────────

test("Supertonic configures OfflineTts, uses per-sentence lang and resamples 44.1 kHz audio", async (t) => {
  const dir = tempDir(t);
  const modelDir = writeSupertonicFixture(dir);
  const player = makePlayer();
  const { sherpa, state } = makeFakeSupertonic({
    sampleCount: 44100,
    sampleRate: 44100,
  });
  const tts = createSupertonicTts({
    sherpa,
    modelDir,
    player,
    idleMs: 10,
    echoTailMs: 0,
  });
  const ru = await tts.speak("Проверка.", { lang: "ru" });
  assert.equal(state.ttsConfigs.length, 1);
  const config = state.ttsConfigs[0];
  const supertonic = config.model.supertonic;
  assert.equal(
    supertonic.durationPredictor,
    join(modelDir, "duration_predictor.int8.onnx"),
  );
  assert.equal(
    supertonic.textEncoder,
    join(modelDir, "text_encoder.int8.onnx"),
  );
  assert.equal(
    supertonic.vectorEstimator,
    join(modelDir, "vector_estimator.int8.onnx"),
  );
  assert.equal(supertonic.vocoder, join(modelDir, "vocoder.int8.onnx"));
  assert.equal(supertonic.ttsJson, join(modelDir, "tts.json"));
  assert.equal(
    supertonic.unicodeIndexer,
    join(modelDir, "unicode_indexer.bin"),
  );
  assert.equal(supertonic.voiceStyle, join(modelDir, "voice.bin"));
  assert.equal(config.model.provider, "cpu");
  assert.equal(config.model.numThreads, 4);
  assert.equal(config.model.debug, 0);
  assert.equal(config.maxNumSentences, 1);
  assert.equal(state.generationConfigs[0].extra.lang, "ru");
  assert.equal(state.generationConfigs[0].sid, 0);
  assert.equal(state.generationConfigs[0].speed, 1);
  assert.equal(state.generationConfigs[0].numSteps, 8);
  assert.equal(ru.sampleRate, 44100);
  const expectedBytes = ((44100 / 44100) * 24000 * 2) | 0;
  assert.ok(
    Math.abs(ru.bytes - expectedBytes) <= expectedBytes * 0.05,
    `bytes ${ru.bytes} within 5% of ${expectedBytes}`,
  );
  assert.equal(
    Buffer.concat(player.writes).length,
    expectedBytes,
    "utterance wrote resampled 24 kHz PCM",
  );

  const en = await tts.speak("Hello.", { lang: "en" });
  assert.equal(state.generationConfigs[1].extra.lang, "en");
  assert.equal(en.sampleRate, 44100);
  tts.shutdown();
});

test("Supertonic synthesizes sentence 2 only after sentence 1 PCM reaches the player", async (t) => {
  const dir = tempDir(t);
  const modelDir = writeSupertonicFixture(dir);
  const events = [];
  const player = makePlayer(events);
  const { sherpa, state } = makeFakeSupertonic({
    generateImpl: ({ text }) => {
      events.push(["generate", text]);
      return { samples: new Float32Array(441).fill(0.2), sampleRate: 44100 };
    },
  });
  const tts = createSupertonicTts({
    sherpa,
    modelDir,
    player,
    idleMs: 10,
    echoTailMs: 0,
  });
  const stats = await tts.speak("Первая фраза. Вторая фраза.", { lang: "ru" });
  assert.equal(state.generations.length, 2);
  assert.equal(events.length, 4);
  assert.deepEqual(events[0].slice(0, 2), ["generate", "Первая фраза."]);
  assert.equal(events[1][0], "write");
  assert.deepEqual(events[2].slice(0, 2), ["generate", "Вторая фраза."]);
  assert.equal(events[3][0], "write");
  assert.ok(stats.bytes > 0);
  tts.shutdown();
});

test("Supertonic flush mid-generation writes zero PCM from the second sentence", async (t) => {
  const dir = tempDir(t);
  const modelDir = writeSupertonicFixture(dir);
  const player = makePlayer();
  let calls = 0;
  let releaseSecond = null;
  const { sherpa } = makeFakeSupertonic({
    generateImpl: () => {
      calls += 1;
      if (calls === 1) {
        return { samples: new Float32Array(441).fill(0.2), sampleRate: 44100 };
      }
      return new Promise((resolve) => {
        releaseSecond = () =>
          resolve({
            samples: new Float32Array(441).fill(0.2),
            sampleRate: 44100,
          });
      });
    },
  });
  const tts = createSupertonicTts({
    sherpa,
    modelDir,
    player,
    idleMs: 10,
    echoTailMs: 0,
  });
  const pending = tts.speak("Первая фраза. Вторая фраза.", { lang: "ru" });
  await sleep(10);
  assert.equal(calls, 2);
  const writesBeforeFlush = player.writes.length;
  assert.equal(writesBeforeFlush, 1);
  tts.flush();
  const stats = await pending;
  assert.equal(stats.reason, "flushed");
  assert.equal(typeof releaseSecond, "function");
  releaseSecond();
  await sleep(10);
  assert.equal(player.writes.length, writesBeforeFlush);
  tts.shutdown();
});

test("Supertonic falls back to Piper when the model directory is missing or synthesis throws", async (t) => {
  const dir = tempDir(t);
  const fallback = makeFallback();
  const missing = createSupertonicTts({
    sherpa: null,
    modelDir: join(dir, "missing-model"),
    piperFallback: fallback,
    idleMs: 5,
    echoTailMs: 0,
  });
  const result = await missing.speak("Привет.", { lang: "ru" });
  assert.equal(fallback.calls.length, 1);
  assert.equal(fallback.calls[0].text, "Привет.");
  assert.equal(result.fallback, true);
  assert.equal(result.fallbackReason, "model_unavailable");
  missing.shutdown();

  const modelDir = writeSupertonicFixture(dir);
  const { sherpa } = makeFakeSupertonic({
    generateImpl: () => {
      throw new Error("synthesis failed");
    },
  });
  const broken = createSupertonicTts({
    sherpa,
    modelDir,
    piperFallback: fallback,
    idleMs: 5,
    echoTailMs: 0,
  });
  const errorResult = await broken.speak("Ещё.", { lang: "ru" });
  assert.equal(fallback.calls.length, 2);
  assert.equal(errorResult.fallbackReason, "supertonic_error");
  broken.shutdown();
});

// ── Provider facade ──────────────────────────────────────────────────────────

test("pipeline facade selects the provider and fans flush, isActive and shutdown to every engine", async () => {
  const makeEngine = (name) => ({
    name,
    calls: [],
    flushes: 0,
    shutdowns: 0,
    active: false,
    speak(text, { lang } = {}) {
      this.calls.push({ text, lang });
      return Promise.resolve({
        lang,
        chars: text.length,
        reason: "idle",
        firstByteMs: 1,
        genMs: 1,
        bytes: 2,
        sampleRate: 24000,
        audioMs: 0,
      });
    },
    flush() {
      this.flushes += 1;
    },
    isActive() {
      return this.active;
    },
    shutdown() {
      this.shutdowns += 1;
    },
  });
  const fish = makeEngine("fish");
  const local = makeEngine("local");
  const piper = makeEngine("piper");
  const facade = createVoiceTtsPipeline({
    ttsProvider: "fish-http",
    fish,
    local,
    piper,
  });
  assert.equal(facade.provider, "fish-http");
  const result = await facade.speak("Привет", { lang: "ru" });
  assert.equal(result.reason, "idle");
  assert.equal(fish.calls.length, 1);
  assert.equal(fish.calls[0].text, "Привет");
  assert.equal(local.calls.length, 0);
  assert.equal(piper.calls.length, 0);

  assert.equal(facade.isActive(), false);
  local.active = true;
  assert.equal(facade.isActive(), true);
  local.active = false;
  piper.active = true;
  assert.equal(facade.isActive(), true);
  piper.active = false;
  fish.active = true;
  assert.equal(facade.isActive(), true);
  fish.active = false;
  assert.equal(facade.isActive(), false);

  facade.flush();
  assert.equal(fish.flushes, 1);
  assert.equal(local.flushes, 1);
  assert.equal(piper.flushes, 1);
  facade.shutdown();
  assert.equal(fish.shutdowns, 1);
  assert.equal(local.shutdowns, 1);
  assert.equal(piper.shutdowns, 1);

  const localFacade = createVoiceTtsPipeline({
    provider: "local",
    fish,
    local,
    piper,
  });
  await localFacade.speak("Локально", { lang: "ru" });
  assert.equal(local.calls.length, 1);
  const piperFacade = createVoiceTtsPipeline({
    provider: "piper",
    fish,
    local,
    piper,
  });
  await piperFacade.speak("Piper", { lang: "en" });
  assert.equal(piper.calls.length, 1);
});

test("pipeline facade flush resolves a pending Fish utterance while flushing fallback engines", async (t) => {
  const dir = tempDir(t);
  const player = makePlayer();
  const body = makeControlledBody();
  const local = makeFallback("supertonic");
  const piper = makeFallback("piper");
  const fish = createFishHttpTts({
    apiKey: "test-fish-key",
    ledgerPath: join(dir, "spend.json"),
    fetchImpl: async () => ({ ok: true, status: 200, body }),
    player,
    fallbackTts: local,
    idleMs: 15,
    echoTailMs: 0,
  });
  const facade = createVoiceTtsPipeline({
    ttsProvider: "fish-http",
    fish,
    local,
    piper,
  });
  const pending = facade.speak("Привет", { lang: "ru" });
  await sleep(5);
  body.push(Buffer.from([1, 2]));
  await sleep(5);
  assert.equal(player.writes.length, 1);
  facade.flush();
  const stats = await pending;
  assert.equal(stats.reason, "flushed");
  assert.ok(local.state.flushes >= 1);
  assert.equal(piper.state.flushes, 1);
  facade.shutdown();
  assert.ok(local.state.shutdowns >= 1);
  assert.equal(piper.state.shutdowns, 1);
});
