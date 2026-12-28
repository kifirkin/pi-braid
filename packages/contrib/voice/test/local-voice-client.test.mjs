// Local RU+EN voice child: config resolution, model-missing fatal, the child
// IPC sequence (listening heartbeat, ask, answer/say spoken, stop shutdown),
// language selection, the silero + whisper seam and the resident piper TTS
// channel. Every case runs on injected fakes; no microphone, audio device,
// model file, piper binary or network is needed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  createLocalVoiceClient,
  createPiperTts,
  createSherpaAsr,
  languageForText,
  LOCAL_VOICE_DEFAULTS,
  missingModelFiles,
  resampleS16To24k,
  resolveAsrLanguage,
  resolveLocalVoiceConfig,
  resolveWhisperFiles,
} from "../local-voice-client.mjs";

const VOICE_DIR = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const CLIENT = join(VOICE_DIR, "local-voice-client.mjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tempDir(t, prefix = "local-voice-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Constant-amplitude s16le 24 kHz PCM: speech frames then optional silence. */
function pcmFrames({ speechMs = 200, silentMs = 80, value = 6000 } = {}) {
  const speech = Buffer.alloc(Math.round((24000 * 2 * speechMs) / 1000));
  for (let i = 0; i + 1 < speech.length; i += 2) speech.writeInt16LE(value, i);
  const silence = Buffer.alloc(Math.round((24000 * 2 * silentMs) / 1000));
  return Buffer.concat([speech, silence]);
}

function writeDummyModels(dir) {
  const whisper = join(dir, "sherpa-onnx-whisper-base");
  mkdirSync(whisper, { recursive: true });
  for (const name of [
    "base-encoder.int8.onnx",
    "base-decoder.int8.onnx",
    "base-tokens.txt",
  ]) {
    writeFileSync(join(whisper, name), "");
  }
  const parakeet = join(dir, LOCAL_VOICE_DEFAULTS.asrModel);
  mkdirSync(parakeet, { recursive: true });
  for (const name of [
    "encoder.int8.onnx",
    "decoder.int8.onnx",
    "joiner.int8.onnx",
    "tokens.txt",
    "ort.config",
  ]) {
    writeFileSync(join(parakeet, name), "");
  }
  writeFileSync(join(dir, "silero_vad.onnx"), "");
  for (const voice of [
    "vits-piper-ru_RU-dmitri-medium/ru_RU-dmitri-medium.onnx",
    "vits-piper-en_US-lessac-low/en_US-lessac-low.onnx",
  ]) {
    mkdirSync(join(dir, voice, ".."), { recursive: true });
    writeFileSync(join(dir, voice), "");
    writeFileSync(join(dir, `${voice}.json`), "{}");
  }
}

function startClient(t, overrides = {}) {
  const messages = [];
  const logs = [];
  let clockMs = 1_700_000_000_000;
  const spoken = [];
  const ttsState = { playing: false, flushed: 0, shutdowns: 0 };
  const tts = overrides.tts ?? {
    speak(text, { lang } = {}) {
      spoken.push({ text, lang });
      ttsState.playing = true;
      return Promise.resolve({
        lang,
        chars: text.length,
        firstByteMs: 5,
        bytes: 120,
        audioMs: 3,
      });
    },
    flush() {
      ttsState.flushed += 1;
      ttsState.playing = false;
    },
    isActive: () => ttsState.playing,
    shutdown() {
      ttsState.shutdowns += 1;
      ttsState.playing = false;
    },
  };
  const asrQueue = [];
  const asrCalls = [];
  const asr = overrides.asr ?? {
    async transcribe(samples) {
      asrCalls.push(samples);
      return asrQueue.shift() ?? { text: "", lang: null };
    },
  };
  const shutdownCalls = [];
  const client = createLocalVoiceClient({
    config: {
      vad: {
        dbfs: -40,
        startFrames: 2,
        minSpeechMs: 60,
        silenceMs: 40,
        prerollMs: 20,
      },
      language: "auto",
      micStallMs: 5000,
      heartbeatMs: 5000,
      bargeIn: false,
      ...(overrides.config ?? {}),
    },
    ipc: (message) => messages.push(message),
    log: (kind, data) => logs.push({ kind, data }),
    now: () => clockMs,
    asr,
    tts,
    speaker: overrides.speaker ?? null,
    speakerNames: overrides.speakerNames ?? new Map(),
    canCommit: overrides.canCommit ?? null,
    addresseeConfig: overrides.addresseeConfig ?? { mode: "off" },
    transcript: overrides.transcript ?? [],
    onShutdown: ({ reason, exitCode }) =>
      shutdownCalls.push({ reason, exitCode }),
  });
  return {
    client,
    messages,
    logs,
    spoken,
    ttsState,
    asrCalls,
    asrQueue,
    shutdownCalls,
    tts,
    advance(ms) {
      clockMs += ms;
    },
    kinds: () => logs.map((entry) => entry.kind),
    ofKinds: (kind) => messages.filter((message) => message.type === kind),
  };
}

// ── Config and model files ───────────────────────────────────────────────────

test("resolveLocalVoiceConfig resolves model paths under the models dir and honours env overrides", (t) => {
  const dir = tempDir(t);
  const voiceDir = join(dir, "voice");
  const base = resolveLocalVoiceConfig({
    env: { HOME: dir, FISH_VOICE_DIR: voiceDir },
  });
  assert.equal(base.voiceDir, voiceDir);
  assert.equal(base.modelsDir, join(voiceDir, "models"));
  assert.equal(
    base.asrModel,
    join(voiceDir, "models", LOCAL_VOICE_DEFAULTS.asrModel),
  );
  assert.equal(
    base.vadModel,
    join(voiceDir, "models", LOCAL_VOICE_DEFAULTS.vadModel),
  );
  assert.equal(
    base.ruVoice,
    join(voiceDir, "models", LOCAL_VOICE_DEFAULTS.ruVoice),
  );
  assert.equal(
    base.enVoice,
    join(voiceDir, "models", LOCAL_VOICE_DEFAULTS.enVoice),
  );
  assert.equal(base.language, "auto");
  assert.equal(base.bargeIn, false);
  assert.equal(base.micStallMs, LOCAL_VOICE_DEFAULTS.micStallMs);
  assert.equal(base.heartbeatMs, LOCAL_VOICE_DEFAULTS.heartbeatMs);
  assert.equal(base.asrEngine, "parakeet");
  assert.equal(
    base.asrModel,
    join(voiceDir, "models", "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8"),
  );
  assert.equal(base.ttsProvider, "fish-http");
  assert.equal(base.voiceMode, "pipeline");
  assert.equal(base.fishTtsModel, "s3-pro");
  assert.equal(base.fishTtsReferenceId, "8ff3d6856bb34a839a0aba13485b3721");
  assert.equal(base.fishTtsDailyBudgetUsd, 0.25);
  assert.equal(
    base.supertonicDir,
    join(voiceDir, "models", LOCAL_VOICE_DEFAULTS.supertonicDir),
  );
  assert.equal(base.ttsLedgerFile, join(voiceDir, "voice-tts-spend.json"));

  const overridden = resolveLocalVoiceConfig({
    env: {
      HOME: dir,
      FISH_VOICE_DIR: voiceDir,
      LOCAL_VOICE_MODELS_DIR: join(dir, "models"),
      LOCAL_VOICE_ASR_MODEL: "sherpa-onnx-whisper-small",
      LOCAL_VOICE_RU_VOICE: "/opt/voices/ru.onnx",
      LOCAL_VOICE_EN_VOICE: join(dir, "en.onnx"),
      LOCAL_VOICE_PIPER_BIN: "/opt/piper",
      LOCAL_VOICE_BARGE_IN: "1",
      LOCAL_VOICE_HEARTBEAT_MS: "2000",
      LOCAL_VOICE_DIR: join(dir, "local"),
      FISH_VOICE_LANGUAGE: "ru",
    },
  });
  assert.equal(
    overridden.asrModel,
    join(dir, "models", "sherpa-onnx-whisper-small"),
  );
  assert.equal(overridden.ruVoice, "/opt/voices/ru.onnx");
  assert.equal(overridden.enVoice, join(dir, "en.onnx"));
  assert.equal(overridden.piperBin, "/opt/piper");
  assert.equal(overridden.bargeIn, true);
  assert.equal(overridden.heartbeatMs, 2000);
  assert.equal(overridden.localDir, join(dir, "local"));
  assert.equal(overridden.language, "ru");
});

test("ASR engine and TTS provider selection follow explicit overrides", (t) => {
  const dir = tempDir(t);
  const voiceDir = join(dir, "voice");
  const modelsDir = join(voiceDir, "models");
  const whisper = join(modelsDir, "sherpa-onnx-whisper-base");
  mkdirSync(whisper, { recursive: true });
  for (const name of [
    "base-encoder.int8.onnx",
    "base-decoder.int8.onnx",
    "base-tokens.txt",
  ]) {
    writeFileSync(join(whisper, name), "");
  }
  const byModel = resolveLocalVoiceConfig({
    env: {
      HOME: dir,
      FISH_VOICE_DIR: voiceDir,
      LOCAL_VOICE_MODELS_DIR: modelsDir,
      LOCAL_VOICE_ASR_MODEL: "sherpa-onnx-whisper-base",
    },
  });
  assert.equal(byModel.asrEngine, "whisper");
  assert.equal(byModel.asrModel, whisper);

  const byEngine = resolveLocalVoiceConfig({
    env: {
      HOME: dir,
      FISH_VOICE_DIR: voiceDir,
      LOCAL_VOICE_MODELS_DIR: modelsDir,
      LOCAL_VOICE_ASR_ENGINE: "whisper",
    },
  });
  assert.equal(byEngine.asrEngine, "whisper");
  assert.equal(byEngine.asrModel, whisper);

  const localMode = resolveLocalVoiceConfig({
    env: {
      HOME: dir,
      FISH_VOICE_DIR: voiceDir,
      LOCAL_VOICE_MODE: "local",
    },
  });
  assert.equal(localMode.ttsProvider, "local");
  assert.equal(localMode.voiceMode, "local");

  const localModeExplicit = resolveLocalVoiceConfig({
    env: {
      HOME: dir,
      FISH_VOICE_DIR: voiceDir,
      LOCAL_VOICE_MODE: "local",
      LOCAL_VOICE_TTS_PROVIDER: "fish-http",
    },
  });
  assert.equal(localModeExplicit.ttsProvider, "fish-http");

  const piper = resolveLocalVoiceConfig({
    env: {
      HOME: dir,
      FISH_VOICE_DIR: voiceDir,
      LOCAL_VOICE_TTS_PROVIDER: "piper",
      LOCAL_VOICE_FISH_TTS_MODEL: "s3-pro-free",
      LOCAL_VOICE_FISH_TTS_REF: "voice-ref",
      LOCAL_VOICE_FISH_TTS_LATENCY: "low",
      LOCAL_VOICE_FISH_TTS_SPEED: "1.5",
      LOCAL_VOICE_TTS_DAILY_BUDGET_USD: "2",
      LOCAL_VOICE_FISH_TTS_TIMEOUT_MS: "2500",
      LOCAL_VOICE_FISH_TTS_COOLDOWN_MS: "3000",
      LOCAL_VOICE_TTS_LEDGER_PATH: join(dir, "ledger.json"),
    },
  });
  assert.equal(piper.ttsProvider, "piper");
  assert.equal(piper.fishTtsModel, "s3-pro-free");
  assert.equal(piper.fishTtsReferenceId, "voice-ref");
  assert.equal(piper.fishTtsLatency, "low");
  assert.equal(piper.fishTtsSpeed, 1.5);
  assert.equal(piper.fishTtsDailyBudgetUsd, 2);
  assert.equal(piper.fishTtsTimeoutMs, 2500);
  assert.equal(piper.fishTtsCooldownMs, 3000);
  assert.equal(piper.ttsLedgerFile, join(dir, "ledger.json"));
});

test("resolveWhisperFiles prefers int8 weights and missingModelFiles lists every absent file", (t) => {
  const dir = tempDir(t);
  for (const name of [
    "base-encoder.onnx",
    "base-encoder.int8.onnx",
    "base-decoder.onnx",
    "base-decoder.int8.onnx",
    "base-tokens.txt",
  ]) {
    writeFileSync(join(dir, name), "");
  }
  assert.deepEqual(resolveWhisperFiles(dir), {
    encoder: join(dir, "base-encoder.int8.onnx"),
    decoder: join(dir, "base-decoder.int8.onnx"),
    tokens: join(dir, "base-tokens.txt"),
  });
  const fp32 = tempDir(t);
  for (const name of [
    "base-encoder.onnx",
    "base-decoder.onnx",
    "base-tokens.txt",
  ]) {
    writeFileSync(join(fp32, name), "");
  }
  assert.equal(
    resolveWhisperFiles(fp32).encoder,
    join(fp32, "base-encoder.onnx"),
  );
  assert.equal(resolveWhisperFiles(join(dir, "absent")), null);

  const modelsDir = join(dir, "models");
  const config = resolveLocalVoiceConfig({
    env: {
      HOME: dir,
      FISH_VOICE_DIR: join(dir, "voice"),
      LOCAL_VOICE_MODELS_DIR: modelsDir,
    },
  });
  const missing = missingModelFiles(config);
  assert.ok(missing.includes(config.asrModel));
  assert.ok(missing.includes(config.vadModel));
  assert.ok(missing.includes(config.ruVoice));
  assert.ok(missing.includes(config.enVoice));
  writeDummyModels(modelsDir);
  assert.deepEqual(missingModelFiles(config), []);
});

test("child exits 2 with one machine-readable fatal line when models are missing", (t) => {
  const dir = tempDir(t, "local-voice-missing-");
  const proc = spawnSync(process.execPath, [CLIENT], {
    env: {
      HOME: dir,
      FISH_VOICE_DIR: join(dir, "voice"),
      PATH: process.env.PATH ?? "",
    },
    encoding: "utf8",
    timeout: 20000,
  });
  assert.equal(proc.status, 2, proc.stderr);
  const lines = proc.stdout.trim().split("\n").filter(Boolean);
  assert.equal(lines.length, 1);
  const payload = JSON.parse(lines[0]);
  assert.equal(payload.type, "fatal");
  assert.equal(payload.code, "models_missing");
  assert.ok(
    payload.missing.includes(join(dir, "voice", "models", "silero_vad.onnx")),
  );
  assert.match(proc.stderr, /models_missing/);
});

test("child --self-test reports the resolved model paths and exits 0 when models exist", (t) => {
  const dir = tempDir(t, "local-voice-selftest-");
  const modelsDir = join(dir, "models");
  writeDummyModels(modelsDir);
  const proc = spawnSync(process.execPath, [CLIENT, "--self-test"], {
    env: {
      HOME: dir,
      FISH_VOICE_DIR: join(dir, "voice"),
      LOCAL_VOICE_MODELS_DIR: modelsDir,
      PATH: process.env.PATH ?? "",
    },
    encoding: "utf8",
    timeout: 20000,
  });
  assert.equal(proc.status, 0, proc.stderr);
  const payload = JSON.parse(proc.stdout.trim());
  assert.equal(payload.ok, true);
  assert.equal(payload.mode, "self-test");
  assert.equal(payload.modelsDir, modelsDir);
  assert.deepEqual(payload.missing, []);
});

// ── Language and resampling ──────────────────────────────────────────────────

test("language selection follows Cyrillic script, configured language and auto", () => {
  assert.equal(languageForText("Продолжай.", "auto"), "ru");
  assert.equal(languageForText("Got it.", "auto"), "en");
  assert.equal(languageForText("Got it.", "en-US"), "en");
  assert.equal(languageForText("Got it.", "ru"), "ru");
  assert.equal(languageForText("Стоп.", "en"), "ru");
  assert.equal(languageForText("", "auto"), "en");
  assert.equal(resolveAsrLanguage("auto"), "");
  assert.equal(resolveAsrLanguage("ru-RU"), "ru");
  assert.equal(resolveAsrLanguage("en"), "en");
});

test("resampleS16To24k maps 22050 Hz to 24000 Hz and keeps a constant signal", () => {
  const input = Buffer.alloc(1000 * 2);
  for (let i = 0; i < 1000; i++) input.writeInt16LE(1234, i * 2);
  const out = resampleS16To24k(input, 22050, 24000);
  assert.equal(out.length, Math.round((1000 * 24000) / 22050) * 2);
  for (let i = 0; i < out.length / 2; i++) {
    assert.equal(out.readInt16LE(i * 2), 1234);
  }
  assert.deepEqual(resampleS16To24k(input, 24000, 24000), input);
  assert.equal(resampleS16To24k(Buffer.alloc(0), 16000, 24000).length, 0);
});

// ── Child IPC sequence on injected fakes ─────────────────────────────────────

test("listening starts as model_loading, turns true on mic chunks and refreshes within the stale window", (t) => {
  const h = startClient(t);
  assert.deepEqual(h.messages, []);
  const first = h.client.emitListening({ force: true });
  assert.equal(first.type, "listening");
  assert.equal(first.listening, false);
  assert.equal(first.connection, "local");
  assert.equal(first.reason, "model_loading");

  const ready = h.client.setReady(true, { micBackend: "coreaudio" });
  assert.equal(ready.listening, false);
  assert.equal(ready.reason, "mic_starting");
  assert.equal(ready.micBackend, "coreaudio");

  h.client.feedChunk(pcmFrames({ speechMs: 20, silentMs: 0 }));
  const live = h.messages.at(-1);
  assert.equal(live.type, "listening");
  assert.equal(live.listening, true);
  assert.equal(live.reason, null);
  assert.equal(live.micAgeMs, 0);

  const before = h.messages.length;
  h.advance(4000);
  assert.equal(h.client.heartbeat(), null);
  assert.equal(h.messages.length, before);
  h.advance(1001);
  const refreshed = h.client.heartbeat();
  assert.equal(refreshed.listening, true);
  assert.equal(h.messages.length, before + 1);

  h.advance(6000);
  const stale = h.client.heartbeat();
  assert.equal(stale.listening, false);
  assert.equal(stale.reason, "mic_stale");
});

test("a committed turn becomes one ask with request, speaker and context", async (t) => {
  const h = startClient(t);
  h.client.setReady(true, { micBackend: "coreaudio" });
  h.asrQueue.push({
    text: "  продолжай  ",
    lang: "ru",
    decodeMs: 210,
    segments: 1,
  });
  h.client.feedChunk(pcmFrames({ speechMs: 200, silentMs: 80 }));
  await h.client.idle();
  const asks = h.ofKinds("ask");
  assert.equal(asks.length, 1);
  const ask = asks[0];
  assert.match(ask.id, /^local_\d+$/);
  assert.equal(ask.request, "продолжай");
  assert.equal(ask.context, "");
  assert.equal(ask.speaker.personId, "unknown");
  assert.equal(ask.speaker.quality.reason, "gate_open");
  assert.equal(h.asrCalls.length, 1);
  assert.ok(h.asrCalls[0] instanceof Float32Array);
  assert.ok(h.kinds().includes("turn_commit"));

  h.client.handleLine(
    JSON.stringify({ type: "answer", id: ask.id, text: "Продолжаю работу." }),
  );
  h.ttsState.playing = false;
  h.asrQueue.push({ text: "status", lang: "en" });
  h.client.feedChunk(pcmFrames({ speechMs: 200, silentMs: 80 }));
  await h.client.idle();
  const asks2 = h.ofKinds("ask");
  assert.equal(asks2.length, 2);
  assert.match(asks2[1].context, /Caller: продолжай/);
  assert.match(asks2[1].context, /Braid: Продолжаю работу\./);
  assert.equal(asks2[1].request, "status");
});

test("answer and say reach TTS with the reply language and unknown lines are ignored", async (t) => {
  const h = startClient(t);
  h.client.handleLine(
    JSON.stringify({ type: "answer", id: "a1", text: "Готово." }),
  );
  h.client.handleLine(JSON.stringify({ type: "say", text: "Got it." }));
  h.client.handleLine("not json");
  h.client.handleLine(JSON.stringify({ type: "notice", text: "ignored" }));
  await sleep(0);
  assert.deepEqual(h.spoken, [
    { text: "Готово.", lang: "ru" },
    { text: "Got it.", lang: "en" },
  ]);
  assert.ok(h.kinds().includes("ipc_bad_line"));
  assert.ok(h.kinds().includes("ipc_ignored"));
  assert.ok(h.logs.some((l) => l.kind === "tts_done" && l.data.kind === "say"));
});

test("stop IPC shuts down, stops TTS and emits a final listening false", (t) => {
  const h = startClient(t);
  h.client.setReady(true, { micBackend: "coreaudio" });
  h.client.handleLine(JSON.stringify({ type: "stop" }));
  assert.equal(h.client.state().shuttingDown, true);
  assert.equal(h.ttsState.shutdowns, 1);
  assert.deepEqual(h.shutdownCalls, [{ reason: "parent_stop", exitCode: 0 }]);
  const last = h.messages.at(-1);
  assert.equal(last.type, "listening");
  assert.equal(last.listening, false);
  assert.equal(last.reason, "shutdown");
  h.client.handleLine(JSON.stringify({ type: "stop" }));
  assert.equal(h.ttsState.shutdowns, 1);
});

test("a cleared turn and an empty transcript never emit an ask", async (t) => {
  const h = startClient(t);
  h.client.setReady(true, { micBackend: "coreaudio" });
  h.client.feedChunk(pcmFrames({ speechMs: 40, silentMs: 60 }));
  await h.client.idle();
  assert.equal(h.ofKinds("ask").length, 0);
  assert.ok(h.logs.some((l) => l.kind === "turn_cleared"));

  h.client.feedChunk(pcmFrames({ speechMs: 0, silentMs: 300 }));
  await h.client.idle();
  assert.equal(h.ofKinds("ask").length, 0);

  h.asrQueue.push({ text: "   ", lang: null });
  h.client.feedChunk(pcmFrames({ speechMs: 200, silentMs: 80 }));
  await h.client.idle();
  assert.equal(h.ofKinds("ask").length, 0);
  assert.ok(h.kinds().includes("transcript_empty"));
});

test("ask carries the resolved speaker payload when a speaker seam is present", async (t) => {
  const ownerSpeaker = {
    resolve: ({ samples }) => {
      assert.ok(samples instanceof Float32Array);
      return {
        personId: "owner",
        bestPerson: "owner",
        confidence: 0.91,
        margin: 0.8,
        bestScore: 0.91,
        secondScore: 0.11,
        embedding: new Float32Array(4),
        quality: { durSec: 0.3, rmsDb: -20, gateOk: true, reason: null },
      };
    },
  };
  const h = startClient(t, {
    speaker: ownerSpeaker,
    speakerNames: new Map([["owner", "Kifir"]]),
  });
  h.client.setReady(true, { micBackend: "coreaudio" });
  h.asrQueue.push({ text: "продолжай", lang: "ru" });
  h.client.feedChunk(pcmFrames({ speechMs: 200, silentMs: 80 }));
  await h.client.idle();
  const ask = h.ofKinds("ask")[0];
  assert.equal(ask.speaker.personId, "owner");
  assert.equal(ask.speaker.name, "Kifir");
  assert.equal(ask.speaker.confidence, 0.91);
  assert.equal("embedding" in ask.speaker, false);
  assert.equal(JSON.stringify(ask).includes("embedding"), false);
});

test("voice playback gates mic turns until it ends", async (t) => {
  const h = startClient(t);
  h.client.setReady(true, { micBackend: "coreaudio" });
  h.client.handleLine(
    JSON.stringify({ type: "answer", id: "a1", text: "Сейчас проверю." }),
  );
  assert.equal(h.ttsState.playing, true);
  h.asrQueue.push({ text: "тишина", lang: "ru" });
  h.client.feedChunk(pcmFrames({ speechMs: 200, silentMs: 80 }));
  await h.client.idle();
  assert.equal(h.ofKinds("ask").length, 0);

  h.ttsState.playing = false;
  h.client.feedChunk(pcmFrames({ speechMs: 200, silentMs: 80 }));
  await h.client.idle();
  assert.equal(h.ofKinds("ask").length, 1);
});

test("barge-in flushes playback for an owner turn and ignores a non-owner turn", async (t) => {
  const ownerSpeaker = {
    resolve: () => ({
      personId: "owner",
      bestPerson: "owner",
      confidence: 0.95,
      margin: 0.9,
      bestScore: 0.95,
      secondScore: 0.05,
      quality: { durSec: 0.2, rmsDb: -15, gateOk: true, reason: null },
    }),
  };
  const owner = startClient(t, {
    config: { bargeIn: true },
    speaker: ownerSpeaker,
  });
  owner.client.setReady(true, { micBackend: "coreaudio" });
  owner.ttsState.playing = true;
  owner.asrQueue.push({ text: "стоп", lang: "ru" });
  owner.client.feedChunk(pcmFrames({ speechMs: 200, silentMs: 80 }));
  await owner.client.idle();
  assert.equal(owner.ttsState.flushed, 1);
  assert.equal(owner.ofKinds("ask").length, 1);

  const guestSpeaker = {
    resolve: () => ({
      personId: "guest",
      name: "Guest",
      confidence: 0.9,
      margin: 0.5,
      quality: { durSec: 0.2, rmsDb: -15, gateOk: true, reason: null },
    }),
  };
  const guest = startClient(t, {
    config: { bargeIn: true },
    speaker: guestSpeaker,
    canCommit: () => true,
  });
  guest.client.setReady(true, { micBackend: "coreaudio" });
  guest.ttsState.playing = true;
  guest.asrQueue.push({ text: "привет", lang: "ru" });
  guest.client.feedChunk(pcmFrames({ speechMs: 200, silentMs: 80 }));
  await guest.client.idle();
  assert.equal(
    guest.ttsState.flushed,
    1,
    "barge turn cuts playback at onset before speaker-id commit gate",
  );
  assert.equal(guest.ofKinds("ask").length, 0);
  assert.ok(guest.kinds().includes("barge_non_owner_ignored"));
  assert.ok(guest.ofKinds("barge_in").length >= 1);
});

test("addressee mode on suppresses a turn with no address cue and asks on one with a cue", async (t) => {
  const h = startClient(t, {
    addresseeConfig: { mode: "on", arm: "rule", cues: ["бри", "bridget"] },
  });
  h.client.setReady(true, { micBackend: "coreaudio" });
  h.asrQueue.push({ text: "открой окно", lang: "ru" });
  h.client.feedChunk(pcmFrames({ speechMs: 200, silentMs: 80 }));
  await h.client.idle();
  assert.equal(h.ofKinds("ask").length, 0);
  assert.ok(h.kinds().includes("addressee_suppressed"));

  h.asrQueue.push({ text: "Бри, открой окно", lang: "ru" });
  h.client.feedChunk(pcmFrames({ speechMs: 200, silentMs: 80 }));
  await h.client.idle();
  const asks = h.ofKinds("ask");
  assert.equal(asks.length, 1);
  assert.equal(asks[0].request, "Бри, открой окно");
  assert.ok(
    h.client
      .transcript()
      .some(
        (entry) => entry.role === "caller" && entry.addressee?.mode === "on",
      ),
  );
});

// ── sherpa seam: whisper options and silero filtering ────────────────────────

function makeFakeSherpa() {
  const state = { recognizers: [], vads: [], decodeCalls: 0, lastStream: null };
  class OfflineRecognizer {
    constructor(config) {
      this.config = config;
      state.recognizers.push(this);
    }
    createStream() {
      const calls = [];
      return {
        calls,
        setOption: (key, value) => calls.push(["setOption", key, value]),
        acceptWaveform: (obj) =>
          calls.push(["acceptWaveform", obj.sampleRate, obj.samples.length]),
      };
    }
    async decodeAsync(stream) {
      state.decodeCalls += 1;
      state.lastStream = stream;
      return { text: " Продолжай. ", lang: "ru" };
    }
  }
  class Vad {
    constructor(config, bufferSize) {
      this.config = config;
      this.bufferSize = bufferSize;
      this.queue = [];
      this.fed = 0;
      this.resets = 0;
      this.produce = false;
      state.vads.push(this);
    }
    reset() {
      this.queue = [];
      this.resets += 1;
    }
    acceptWaveform(samples) {
      this.fed += 1;
      if (this.produce && samples.some((value) => value !== 0)) {
        this.queue.push({ samples: Float32Array.from(samples) });
      }
    }
    isEmpty() {
      return this.queue.length === 0;
    }
    front() {
      return this.queue[0];
    }
    pop() {
      this.queue.shift();
    }
  }
  return { sherpa: { OfflineRecognizer, Vad }, state };
}

test("createSherpaAsr configures whisper, caps tokens, gates on silero and decodes async", async (t) => {
  const dir = tempDir(t);
  writeDummyModels(dir);
  const config = resolveLocalVoiceConfig({
    env: {
      HOME: dir,
      FISH_VOICE_DIR: join(dir, "voice"),
      LOCAL_VOICE_MODELS_DIR: dir,
      LOCAL_VOICE_ASR_ENGINE: "whisper",
    },
  });
  const { sherpa, state } = makeFakeSherpa();
  const asr = createSherpaAsr({ sherpa, config });
  const model = state.recognizers[0].config.modelConfig;
  assert.equal(model.whisper.language, "");
  assert.equal(model.whisper.task, "transcribe");
  assert.equal(model.numThreads, 4);
  assert.match(model.whisper.encoder, /encoder\.int8\.onnx$/);
  assert.match(model.whisper.decoder, /decoder\.int8\.onnx$/);
  assert.match(model.tokens, /tokens\.txt$/);
  assert.equal(state.vads.length, 1);
  assert.equal(state.vads[0].config.sileroVad.model, config.vadModel);
  assert.equal(state.vads[0].config.sampleRate, 16000);

  const vad = state.vads[0];
  vad.produce = false;
  const silent = await asr.transcribe(new Float32Array(2048).fill(0));
  assert.equal(silent.text, "");
  assert.equal(silent.segments, 0);
  assert.equal(state.decodeCalls, 0);
  assert.ok(vad.fed > 2048 / 512);

  vad.produce = true;
  const samples = new Float32Array(1500).fill(0.25);
  const result = await asr.transcribe(samples);
  assert.equal(result.text, "Продолжай.");
  assert.equal(result.lang, "ru");
  assert.equal(result.segments, 3);
  assert.equal(state.decodeCalls, 1);
  // the gate only confirms speech: whisper gets the whole turn audio, not a
  // trimmed VAD segment
  assert.deepEqual(state.lastStream.calls, [
    ["setOption", "max_tokens_per_second", "12"],
    ["acceptWaveform", 16000, 1500],
  ]);
});

// ── piper TTS: voice switch, resample, idle end, flush ───────────────────────

let piperPid = 1000;
class FakePiper extends EventEmitter {
  constructor(argv) {
    super();
    this.argv = argv;
    this.lines = [];
    this.killed = null;
    this.pid = piperPid++;
    this.exitCode = null;
    this.signalCode = null;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.stdin = {
      write: (line) => {
        this.lines.push(line);
      },
      on() {},
      end() {},
    };
  }
  kill(signal) {
    this.killed = signal;
    this.signalCode = signal;
    this.emit("exit", null, signal);
    return true;
  }
}

test("piper TTS switches voices, resamples to 24 kHz and ends an utterance on the idle gap", async () => {
  const spawns = [];
  const writes = [];
  const tts = createPiperTts({
    voices: {
      ru: { bin: "/fake/piper", model: "/models/ru.onnx", sampleRate: 22050 },
      en: { bin: "/fake/piper", model: "/models/en.onnx", sampleRate: 16000 },
    },
    player: { write: (buf) => writes.push(buf), flush() {}, stop() {} },
    idleMs: 25,
    echoTailMs: 150,
    spawnImpl: (bin, args) => {
      const proc = new FakePiper([bin, ...args]);
      spawns.push(proc);
      return proc;
    },
  });

  const ru = tts.speak("Привет.", { lang: "ru" });
  assert.equal(spawns.length, 1);
  assert.deepEqual(spawns[0].argv, [
    "/fake/piper",
    "-m",
    "/models/ru.onnx",
    "--output-raw",
  ]);
  assert.deepEqual(spawns[0].lines, ["Привет.\n"]);
  spawns[0].stdout.emit("data", Buffer.alloc(200, 1));
  const ruStats = await ru;
  assert.equal(ruStats.lang, "ru");
  assert.equal(ruStats.reason, "idle");
  assert.equal(ruStats.sampleRate, 22050);
  assert.equal(ruStats.bytes, Math.round((100 * 24000) / 22050) * 2);
  assert.equal(writes.length, 1);
  assert.ok(ruStats.firstByteMs >= 0);
  assert.equal(tts.isActive(), true);
  await sleep(200);
  assert.equal(tts.isActive(), false);

  const en = tts.speak("Stop.", { lang: "en" });
  assert.equal(spawns.length, 2);
  assert.deepEqual(spawns[1].argv, [
    "/fake/piper",
    "-m",
    "/models/en.onnx",
    "--output-raw",
  ]);
  spawns[1].stdout.emit("data", Buffer.alloc(160, 2));
  const enStats = await en;
  assert.equal(enStats.lang, "en");
  assert.equal(enStats.sampleRate, 16000);
  assert.equal(enStats.bytes, Math.round((80 * 24000) / 16000) * 2);
  tts.shutdown();
});

test("piper flush drops the current utterance and respawns the voice for the next line", async () => {
  const spawns = [];
  let flushes = 0;
  const tts = createPiperTts({
    voices: {
      ru: { bin: "/fake/piper", model: "/models/ru.onnx", sampleRate: 22050 },
      en: { bin: "/fake/piper", model: "/models/en.onnx", sampleRate: 16000 },
    },
    player: {
      write() {},
      flush: () => {
        flushes += 1;
      },
      stop() {},
    },
    idleMs: 50,
    echoTailMs: 10,
    spawnImpl: (bin, args) => {
      const proc = new FakePiper([bin, ...args]);
      spawns.push(proc);
      return proc;
    },
  });
  const pending = tts.speak("Долгая фраза.", { lang: "ru" });
  spawns[0].stdout.emit("data", Buffer.alloc(100, 1));
  tts.flush();
  const stats = await pending;
  assert.equal(stats.reason, "flushed");
  assert.equal(flushes, 1);
  assert.equal(spawns[0].killed, "SIGTERM");
  assert.equal(tts.isActive(), false);

  const next = tts.speak("Ещё.", { lang: "ru" });
  assert.equal(spawns.length, 2);
  spawns[1].stdout.emit("data", Buffer.alloc(100, 1));
  const nextStats = await next;
  assert.equal(nextStats.reason, "idle");
  tts.shutdown();
});
