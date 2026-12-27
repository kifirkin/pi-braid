// Parakeet TDT v3 int8 ASR engine: config defaults and model selection,
// recognizer constructor shape (transducer + optional ort.config provider),
// silero gating, trimmed decode results for both async and synchronous decode
// shapes, and the clear error when Parakeet files are missing. Every case
// injects a fake sherpa module over a temporary model directory; no model
// file is loaded and no audio device or microphone is touched.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createSherpaAsr,
  LOCAL_VOICE_DEFAULTS,
  resolveLocalVoiceConfig,
} from "../local-voice-client.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "parakeet-asr-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeParakeetFixture(dir, { ort = true } = {}) {
  const model = join(dir, LOCAL_VOICE_DEFAULTS.asrModel);
  mkdirSync(model, { recursive: true });
  for (const name of [
    "encoder.int8.onnx",
    "decoder.int8.onnx",
    "joiner.int8.onnx",
    "tokens.txt",
  ]) {
    writeFileSync(join(model, name), "");
  }
  if (ort) writeFileSync(join(model, "ort.config"), "");
  writeFileSync(join(dir, "silero_vad.onnx"), "");
  return model;
}

function writeWhisperFixture(dir) {
  const model = join(dir, "sherpa-onnx-whisper-base");
  mkdirSync(model, { recursive: true });
  for (const name of [
    "base-encoder.int8.onnx",
    "base-decoder.int8.onnx",
    "base-tokens.txt",
  ]) {
    writeFileSync(join(model, name), "");
  }
  return model;
}

function resolveConfig(dir) {
  const modelsDir = join(dir, "models");
  writeParakeetFixture(modelsDir);
  return resolveLocalVoiceConfig({
    env: {
      HOME: dir,
      FISH_VOICE_DIR: join(dir, "voice"),
      LOCAL_VOICE_MODELS_DIR: modelsDir,
    },
  });
}

function makeFakeSherpa({
  segments = 1,
  decodeText = " привет ",
  getResultText = " привет ",
  decodeResultText = null,
} = {}) {
  const state = {
    recognizers: [],
    vads: [],
    streams: 0,
    decodeCalls: 0,
    decodeSyncCalls: 0,
    getResultCalls: 0,
    lastStream: null,
  };
  class OfflineRecognizer {
    constructor(config) {
      this.config = config;
      state.recognizers.push(this);
    }
    createStream() {
      state.streams += 1;
      const calls = [];
      const stream = {
        calls,
        setOption: (key, value) => calls.push(["setOption", key, value]),
        acceptWaveform: (obj) =>
          calls.push(["acceptWaveform", obj.sampleRate, obj.samples.length]),
      };
      state.lastStream = stream;
      return stream;
    }
    async decodeAsync(stream) {
      state.decodeCalls += 1;
      state.lastStream = stream;
      return {
        text: decodeResultText ?? decodeText,
        lang: "ru",
      };
    }
    decode(stream) {
      state.decodeSyncCalls += 1;
      state.lastStream = stream;
    }
    getResult(stream) {
      state.getResultCalls += 1;
      state.lastStream = stream;
      return { text: getResultText };
    }
  }
  class Vad {
    constructor(config, bufferSize) {
      this.config = config;
      this.bufferSize = bufferSize;
      this.fed = 0;
      this.resets = 0;
      this.queue = [];
      this.produced = 0;
      state.vads.push(this);
    }
    reset() {
      this.resets += 1;
      this.queue = [];
      this.produced = 0;
    }
    acceptWaveform(samples) {
      this.fed += 1;
      if (
        this.produced < segments &&
        samples &&
        samples.some((value) => value !== 0)
      ) {
        this.queue.push({ samples });
        this.produced += 1;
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
  const sherpa = { OfflineRecognizer, Vad };
  return { sherpa, state };
}

test("resolveLocalVoiceConfig defaults to the Parakeet dir and honours an explicit Whisper model", (t) => {
  const dir = tempDir(t);
  const modelsDir = join(dir, "models");
  const defaults = resolveLocalVoiceConfig({
    env: {
      HOME: dir,
      FISH_VOICE_DIR: join(dir, "voice"),
      LOCAL_VOICE_MODELS_DIR: modelsDir,
    },
  });
  assert.equal(defaults.asrEngine, "parakeet");
  assert.equal(
    defaults.asrModel,
    join(modelsDir, "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8"),
  );

  const whisper = writeWhisperFixture(modelsDir);
  const explicit = resolveLocalVoiceConfig({
    env: {
      HOME: dir,
      FISH_VOICE_DIR: join(dir, "voice"),
      LOCAL_VOICE_MODELS_DIR: modelsDir,
      LOCAL_VOICE_ASR_MODEL: "sherpa-onnx-whisper-base",
    },
  });
  assert.equal(explicit.asrEngine, "whisper");
  assert.equal(explicit.asrModel, whisper);
});

test("createSherpaAsr builds the Parakeet transducer with ort.config provider when present", (t) => {
  const dir = tempDir(t);
  const config = resolveConfig(dir);
  const { sherpa, state } = makeFakeSherpa();
  const asr = createSherpaAsr({ sherpa, config });
  assert.equal(asr.engine, "parakeet");
  assert.equal(state.recognizers.length, 1);
  const modelConfig = state.recognizers[0].config.modelConfig;
  assert.equal(modelConfig.modelType, "nemo_transducer");
  assert.equal(
    modelConfig.transducer.encoder,
    join(config.asrModel, "encoder.int8.onnx"),
  );
  assert.equal(
    modelConfig.transducer.decoder,
    join(config.asrModel, "decoder.int8.onnx"),
  );
  assert.equal(
    modelConfig.transducer.joiner,
    join(config.asrModel, "joiner.int8.onnx"),
  );
  assert.equal(modelConfig.tokens, join(config.asrModel, "tokens.txt"));
  assert.equal(
    modelConfig.provider,
    `cpu:${join(config.asrModel, "ort.config")}`,
  );
  assert.equal(modelConfig.numThreads, config.threads);
  assert.equal("whisper" in modelConfig, false);
  assert.equal(state.vads.length, 1);
  assert.equal(state.vads[0].config.sampleRate, 16000);
});

test("createSherpaAsr uses the plain cpu provider when ort.config is missing", (t) => {
  const dir = tempDir(t);
  const modelsDir = join(dir, "models");
  writeParakeetFixture(modelsDir, { ort: false });
  const config = resolveLocalVoiceConfig({
    env: {
      HOME: dir,
      FISH_VOICE_DIR: join(dir, "voice"),
      LOCAL_VOICE_MODELS_DIR: modelsDir,
    },
  });
  const { sherpa, state } = makeFakeSherpa();
  createSherpaAsr({ sherpa, config });
  assert.equal(state.recognizers[0].config.modelConfig.provider, "cpu");
});

test("transcribe gates on silero and returns trimmed decodeAsync result without setOption", async (t) => {
  const dir = tempDir(t);
  const config = resolveConfig(dir);
  const { sherpa, state } = makeFakeSherpa({
    decodeText: "  открывай окно  ",
    getResultText: "  открывай окно  ",
  });
  const asr = createSherpaAsr({ sherpa, config });
  const samples = new Float32Array(1024).fill(0.2);
  const result = await asr.transcribe(samples);
  assert.equal(result.text, "открывай окно");
  assert.equal(result.segments, 1);
  assert.equal(state.decodeCalls, 1);
  assert.equal(state.getResultCalls, 1);
  assert.deepEqual(state.lastStream.calls, [["acceptWaveform", 16000, 1024]]);
  assert.ok(state.vads[0].fed > 1024 / 512, "silero saw the waveform windows");
});

test("transcribe falls back to decodeAsync result when getResult is absent", async (t) => {
  const dir = tempDir(t);
  const config = resolveConfig(dir);
  const { sherpa, state } = makeFakeSherpa({ decodeText: "  hello  " });
  class NoGetRecognizer extends sherpa.OfflineRecognizer {
    getResult() {
      return undefined;
    }
  }
  const fake = { ...sherpa, OfflineRecognizer: NoGetRecognizer };
  const asr = createSherpaAsr({ sherpa: fake, config });
  const result = await asr.transcribe(new Float32Array(1024).fill(0.2));
  assert.equal(result.text, "hello");
  assert.equal(result.lang, "ru");
  assert.deepEqual(state.lastStream.calls, [["acceptWaveform", 16000, 1024]]);
});

test("transcribe uses synchronous decode plus getResult when decodeAsync is absent", async (t) => {
  const dir = tempDir(t);
  const config = resolveConfig(dir);
  const { sherpa, state } = makeFakeSherpa({ getResultText: "  Привет.  " });
  class SyncRecognizer {
    constructor(cfg) {
      this.config = cfg;
      state.recognizers.push(this);
    }
    createStream() {
      return sherpa.OfflineRecognizer.prototype.createStream.call(this);
    }
    decode(stream) {
      state.decodeSyncCalls += 1;
      state.lastStream = stream;
    }
    getResult(stream) {
      state.getResultCalls += 1;
      state.lastStream = stream;
      return { text: "  Привет.  " };
    }
  }
  const fake = { OfflineRecognizer: SyncRecognizer };
  const asr = createSherpaAsr({ sherpa: fake, config });
  const result = await asr.transcribe(new Float32Array(1024).fill(0.2));
  assert.equal(result.text, "Привет.");
  assert.equal(state.decodeSyncCalls, 1);
  assert.equal(state.getResultCalls, 1);
  assert.deepEqual(state.lastStream.calls, [["acceptWaveform", 16000, 1024]]);
});

test("transcribe returns empty without touching the recognizer when silero finds no speech", async (t) => {
  const dir = tempDir(t);
  const config = resolveConfig(dir);
  const { sherpa, state } = makeFakeSherpa();
  const asr = createSherpaAsr({ sherpa, config });
  const sampleStreams = state.streams;
  const silent = await asr.transcribe(new Float32Array(2048).fill(0));
  assert.equal(silent.text, "");
  assert.equal(silent.segments, 0);
  assert.equal(silent.decodeMs, 0);
  assert.equal(state.streams, sampleStreams);
  assert.equal(state.decodeCalls, 0);
  assert.equal(state.decodeSyncCalls, 0);
});

test("missing Parakeet files throw a named error and never build a Whisper recognizer", (t) => {
  const dir = tempDir(t);
  const modelsDir = join(dir, "models");
  const emptyModel = join(
    modelsDir,
    "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
  );
  mkdirSync(emptyModel, { recursive: true });
  // Only a partial set of files: tokens.txt present, weights absent.
  writeFileSync(join(emptyModel, "tokens.txt"), "");
  const whisper = writeWhisperFixture(modelsDir);
  const config = resolveLocalVoiceConfig({
    env: {
      HOME: dir,
      FISH_VOICE_DIR: join(dir, "voice"),
      LOCAL_VOICE_MODELS_DIR: modelsDir,
      LOCAL_VOICE_ASR_ENGINE: "parakeet",
    },
  });
  assert.equal(config.asrModel, emptyModel);
  assert.ok(config.asrModel !== whisper);
  const { sherpa, state } = makeFakeSherpa();
  assert.throws(
    () => createSherpaAsr({ sherpa, config }),
    (err) => {
      assert.match(
        err.message,
        new RegExp(emptyModel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      );
      assert.match(err.message, /encoder\.int8\.onnx/);
      assert.match(err.message, /decoder\.int8\.onnx/);
      assert.match(err.message, /joiner\.int8\.onnx/);
      return true;
    },
  );
  assert.equal(state.recognizers.length, 0);
});
