#!/usr/bin/env node
/* eslint-disable max-lines */
/* global performance, setInterval, clearInterval, setImmediate */
// Local RU+EN voice child for the controller voice seat. Mic -> silero VAD +
// whisper (sherpa-onnx OfflineRecognizer) -> parent ask IPC -> resident piper
// TTS -> pcmplay. It speaks the same stdin/stdout JSON-line child contract as
// fish-realtime-voice.mjs, so the controller driver needs no knowledge of the
// backend beyond the resolved client path.
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import {
  decideJev,
  decideRule,
  failOpenDecision,
  loadAddresseeConfig,
} from "./addressee.mjs";
import {
  createSherpaAsr,
  missingAsrFiles,
  parakeetFilesPresent,
  resolveAsrLanguage,
  whisperFilesPresent,
  WHISPER_DEFAULT_MODEL,
} from "./asr-engines.mjs";
import { loadVoiceConfig } from "./config.mjs";
import { ensureMicCaptureBinary, micCaptureArgs } from "./mic-capture.mjs";
import { createBargeTracker } from "./barge-helper.mjs";
import { createChimePlayer } from "./start-chime.mjs";
import {
  createFishHttpTts,
  createSupertonicTts,
  resampleS16To24k,
} from "./tts-engines.mjs";
import { createSpeakerId, pcm24kTo16k } from "./speaker-id.mjs";
import { createTurnTracker, DEFAULT_VAD } from "./turn-gate.mjs";
import { createVoiceMemory } from "./voice-memory.mjs";

export {
  createSherpaAsr,
  resolveAsrLanguage,
  resolveWhisperFiles,
} from "./asr-engines.mjs";
export {
  createFishHttpTts,
  createSupertonicTts,
  resampleS16To24k,
} from "./tts-engines.mjs";

const require = createRequire(import.meta.url);

const RATE = 24000;
const ASR_RATE = 16000;
const CYRILLIC_RE = /[\u0400-\u04FF]/u;
const TRANSCRIPT_MAX_ENTRIES = 200;
const TRANSCRIPT_CONTEXT_CHARS = 1200;
const TRANSCRIPT_REPLAY_MS = 6 * 60 * 60 * 1000;

export const LOCAL_VOICE_DEFAULTS = Object.freeze({
  asrEngine: "parakeet",
  asrModel: "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
  whisperModel: WHISPER_DEFAULT_MODEL,
  vadModel: "silero_vad.onnx",
  ruVoice: "vits-piper-ru_RU-dmitri-medium/ru_RU-dmitri-medium.onnx",
  enVoice: "vits-piper-en_US-lessac-low/en_US-lessac-low.onnx",
  speakerModel: "3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx",
  voiceMode: "pipeline",
  ttsProvider: "fish-http",
  supertonicDir: ["sherpa-onnx-supertonic-3-tts-int8", "2026", "05", "11"].join(
    "-",
  ),
  supertonicSid: 0,
  supertonicSpeed: 1.0,
  fishTtsModel: "s3-pro",
  fishTtsReferenceId: "8ff3d6856bb34a839a0aba13485b3721",
  fishTtsLatency: "balanced",
  fishTtsSpeed: 1.0,
  fishTtsDailyBudgetUsd: 0.25,
  fishTtsPriceUsdPerMBytes: 15,
  fishTtsTimeoutMs: 10000,
  fishTtsCooldownMs: 15000,
  threads: 4,
  maxTokensPerSecond: 12,
  ttsIdleMs: 700,
  ttsFirstByteTimeoutMs: 15000,
  echoTailMs: 350,
  heartbeatMs: 5000,
  micStallMs: 5000,
  micMaxRestarts: 3,
});

const USAGE =
  "usage: local-voice-client.mjs [--self-test [--wav <file.wav>] [--say <text>]]";

// ── Small env helpers ────────────────────────────────────────────────────────

function envStr(env, name, fallback = "") {
  const value = env?.[name];
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function envNum(env, name, fallback) {
  const value = Number(env?.[name]);
  return Number.isFinite(value) ? value : fallback;
}

function envFlag(env, name, fallback = false) {
  const value = env?.[name];
  if (value === undefined || String(value).trim() === "") return fallback;
  return ["1", "on", "true", "yes"].includes(
    String(value).trim().toLowerCase(),
  );
}

function clipError(err) {
  return String(err?.message ?? err).slice(0, 200);
}

// ── Configuration ────────────────────────────────────────────────────────────

/**
 * Resolve the local child's settings. The model directory defaults to
 * <voice dir>/models and every model path is a path under it (or an absolute
 * path from its env override), so no model location is baked into the code.
 */
export function resolveLocalVoiceConfig({
  env = process.env,
  voiceDir = null,
  voiceConfig = null,
} = {}) {
  const home = envStr(env, "HOME", homedir());
  const resolvedVoiceDir = resolve(
    voiceDir ||
      envStr(env, "FISH_VOICE_DIR") ||
      join(home, ".pi", "agent", "braid", "voice"),
  );
  const localDir = resolve(envStr(env, "LOCAL_VOICE_DIR", resolvedVoiceDir));
  const modelsDir = resolve(
    envStr(env, "LOCAL_VOICE_MODELS_DIR", join(resolvedVoiceDir, "models")),
  );
  const vc = voiceConfig ?? loadVoiceConfig({ dir: resolvedVoiceDir, env });
  const values = vc?.values ?? {};
  const modelPath = (value, fallback) => {
    const raw = value || fallback;
    return isAbsolute(raw) ? raw : join(modelsDir, raw);
  };
  const piperDefault = existsSync(join(home, ".local", "bin", "piper"))
    ? join(home, ".local", "bin", "piper")
    : "piper";
  const logOverride = envStr(env, "LOCAL_VOICE_LOG");
  const transcriptOverride = envStr(env, "LOCAL_VOICE_TRANSCRIPT");
  const voiceModeRaw = envStr(
    env,
    "LOCAL_VOICE_MODE",
    LOCAL_VOICE_DEFAULTS.voiceMode,
  ).toLowerCase();
  const voiceMode = ["pipeline", "local", "realtime"].includes(voiceModeRaw)
    ? voiceModeRaw
    : LOCAL_VOICE_DEFAULTS.voiceMode;
  const providerRaw = envStr(env, "LOCAL_VOICE_TTS_PROVIDER").toLowerCase();
  const ttsProvider = ["fish-http", "local", "piper"].includes(providerRaw)
    ? providerRaw
    : voiceMode === "local"
      ? "local"
      : LOCAL_VOICE_DEFAULTS.ttsProvider;
  const asrEngineEnv = envStr(env, "LOCAL_VOICE_ASR_ENGINE").toLowerCase();
  const explicitEngine = ["parakeet", "whisper"].includes(asrEngineEnv)
    ? asrEngineEnv
    : "";
  const asrModelOverride = envStr(env, "LOCAL_VOICE_ASR_MODEL");
  let asrEngine;
  let asrModel;
  if (explicitEngine) {
    asrEngine = explicitEngine;
    const fallback =
      asrEngine === "whisper"
        ? LOCAL_VOICE_DEFAULTS.whisperModel
        : LOCAL_VOICE_DEFAULTS.asrModel;
    asrModel = modelPath(asrModelOverride, fallback);
  } else if (asrModelOverride) {
    asrModel = modelPath(asrModelOverride, LOCAL_VOICE_DEFAULTS.asrModel);
    if (parakeetFilesPresent(asrModel)) asrEngine = "parakeet";
    else if (whisperFilesPresent(asrModel)) asrEngine = "whisper";
    else asrEngine = "parakeet";
  } else {
    asrEngine = "parakeet";
    asrModel = modelPath("", LOCAL_VOICE_DEFAULTS.asrModel);
  }
  const fishLatency = envStr(
    env,
    "LOCAL_VOICE_FISH_TTS_LATENCY",
    LOCAL_VOICE_DEFAULTS.fishTtsLatency,
  ).toLowerCase();
  const ledgerOverride = envStr(env, "LOCAL_VOICE_TTS_LEDGER_PATH");
  return {
    voiceDir: resolvedVoiceDir,
    localDir,
    modelsDir,
    voiceConfigPath: vc?.path ?? join(resolvedVoiceDir, "config.json"),
    logFile: logOverride
      ? resolve(logOverride)
      : join(localDir, "local-voice.log"),
    transcriptFile: transcriptOverride
      ? resolve(transcriptOverride)
      : join(localDir, "local-transcript.jsonl"),
    asrEngine,
    asrModel,
    voiceMode,
    ttsProvider,
    vadModel: modelPath(
      envStr(env, "LOCAL_VOICE_VAD_MODEL"),
      LOCAL_VOICE_DEFAULTS.vadModel,
    ),
    ruVoice: modelPath(
      envStr(env, "LOCAL_VOICE_RU_VOICE"),
      LOCAL_VOICE_DEFAULTS.ruVoice,
    ),
    enVoice: modelPath(
      envStr(env, "LOCAL_VOICE_EN_VOICE"),
      LOCAL_VOICE_DEFAULTS.enVoice,
    ),
    speakerModel: modelPath(
      envStr(env, "LOCAL_VOICE_SPK_MODEL"),
      LOCAL_VOICE_DEFAULTS.speakerModel,
    ),
    speakerEnabled:
      envStr(env, "LOCAL_VOICE_SPK", envStr(env, "FISH_VOICE_SPK", "1")) !==
      "0",
    speakerThreads: Math.max(
      1,
      Math.round(
        envNum(
          env,
          "LOCAL_VOICE_SPK_THREADS",
          envNum(env, "FISH_VOICE_SPK_THREADS", 2),
        ),
      ),
    ),
    speakerMinDurationSec: Math.max(
      0.3,
      envNum(env, "FISH_VOICE_SPK_MIN_DURATION_SEC", 1.5),
    ),
    speakerCosineThreshold: values.speakerCosineThreshold,
    speakerMarginThreshold: values.speakerMarginThreshold,
    piperBin: envStr(env, "LOCAL_VOICE_PIPER_BIN", piperDefault),
    threads: Math.max(
      1,
      Math.round(
        envNum(env, "LOCAL_VOICE_THREADS", LOCAL_VOICE_DEFAULTS.threads),
      ),
    ),
    maxTokensPerSecond: Math.max(
      1,
      envNum(
        env,
        "LOCAL_VOICE_ASR_MAX_TOKENS_PER_SECOND",
        LOCAL_VOICE_DEFAULTS.maxTokensPerSecond,
      ),
    ),
    language: values.language ?? "auto",
    addresseeEnv: vc?.env ?? env,
    vad: {
      dbfs: envNum(env, "FISH_VOICE_VAD_DBFS", DEFAULT_VAD.dbfs),
      silenceMs: envNum(
        env,
        "FISH_VOICE_VAD_SILENCE_MS",
        DEFAULT_VAD.silenceMs,
      ),
      minSpeechMs: envNum(
        env,
        "FISH_VOICE_VAD_MIN_SPEECH_MS",
        DEFAULT_VAD.minSpeechMs,
      ),
    },
    silero: {
      threshold: envNum(env, "LOCAL_VOICE_VAD_THRESHOLD", 0.5),
      minSilenceDuration: envNum(env, "LOCAL_VOICE_VAD_MIN_SILENCE_SEC", 0.25),
      minSpeechDuration: envNum(env, "LOCAL_VOICE_VAD_MIN_SPEECH_SEC", 0.25),
      maxSpeechDuration: envNum(env, "LOCAL_VOICE_VAD_MAX_SPEECH_SEC", 20),
      windowSize: 512,
    },
    ttsIdleMs: Math.max(
      50,
      envNum(env, "LOCAL_VOICE_TTS_IDLE_MS", LOCAL_VOICE_DEFAULTS.ttsIdleMs),
    ),
    ttsFirstByteTimeoutMs: Math.max(
      1000,
      envNum(
        env,
        "LOCAL_VOICE_TTS_FIRST_BYTE_TIMEOUT_MS",
        LOCAL_VOICE_DEFAULTS.ttsFirstByteTimeoutMs,
      ),
    ),
    echoTailMs: Math.max(
      0,
      envNum(env, "LOCAL_VOICE_ECHO_TAIL_MS", LOCAL_VOICE_DEFAULTS.echoTailMs),
    ),
    heartbeatMs: Math.max(
      500,
      envNum(env, "LOCAL_VOICE_HEARTBEAT_MS", LOCAL_VOICE_DEFAULTS.heartbeatMs),
    ),
    micStallMs: Math.max(
      500,
      envNum(env, "LOCAL_VOICE_MIC_STALL_MS", LOCAL_VOICE_DEFAULTS.micStallMs),
    ),
    micMaxRestarts: Math.max(
      0,
      Math.round(
        envNum(
          env,
          "LOCAL_VOICE_MIC_MAX_RESTARTS",
          LOCAL_VOICE_DEFAULTS.micMaxRestarts,
        ),
      ),
    ),
    micDevice: envStr(
      env,
      "LOCAL_VOICE_INPUT_DEVICE",
      envStr(env, "FISH_VOICE_INPUT", ":0"),
    ),
    micBinary: envStr(env, "LOCAL_VOICE_MIC_BINARY") || null,
    inputFile: envStr(env, "LOCAL_VOICE_INPUT_FILE") || null,
    noAudio:
      envStr(
        env,
        "LOCAL_VOICE_NO_AUDIO",
        envStr(env, "FISH_VOICE_NO_AUDIO"),
      ) === "1",
    bargeIn: envFlag(env, "LOCAL_VOICE_BARGE_IN", false),
    bargeInOwnerOnly: envFlag(
      env,
      "LOCAL_VOICE_BARGE_IN_OWNER_ONLY",
      true,
    ),
    aec: envFlag(env, "LOCAL_VOICE_AEC", true),
    ttsFallbackModel:
      envStr(env, "LOCAL_VOICE_TTS_FALLBACK_MODEL", "") || null,
    supertonicDir: modelPath(
      envStr(env, "LOCAL_VOICE_SUPERTONIC_DIR"),
      LOCAL_VOICE_DEFAULTS.supertonicDir,
    ),
    supertonicSid: Math.max(
      0,
      Math.round(
        envNum(
          env,
          "LOCAL_VOICE_SUPERTONIC_SID",
          LOCAL_VOICE_DEFAULTS.supertonicSid,
        ),
      ),
    ),
    supertonicSpeed: Math.min(
      2,
      Math.max(
        0.5,
        envNum(
          env,
          "LOCAL_VOICE_SUPERTONIC_SPEED",
          LOCAL_VOICE_DEFAULTS.supertonicSpeed,
        ),
      ),
    ),
    fishTtsModel: envStr(
      env,
      "LOCAL_VOICE_FISH_TTS_MODEL",
      LOCAL_VOICE_DEFAULTS.fishTtsModel,
    ),
    fishTtsReferenceId: envStr(
      env,
      "LOCAL_VOICE_FISH_TTS_REF",
      LOCAL_VOICE_DEFAULTS.fishTtsReferenceId,
    ),
    fishTtsLatency: fishLatency === "low" ? "low" : "balanced",
    fishTtsSpeed: Math.min(
      2,
      Math.max(
        0.5,
        envNum(
          env,
          "LOCAL_VOICE_FISH_TTS_SPEED",
          LOCAL_VOICE_DEFAULTS.fishTtsSpeed,
        ),
      ),
    ),
    fishTtsDailyBudgetUsd: Math.min(
      100,
      Math.max(
        0,
        envNum(
          env,
          "LOCAL_VOICE_TTS_DAILY_BUDGET_USD",
          LOCAL_VOICE_DEFAULTS.fishTtsDailyBudgetUsd,
        ),
      ),
    ),
    fishTtsPriceUsdPerMBytes: Math.max(
      0,
      envNum(
        env,
        "LOCAL_VOICE_FISH_TTS_PRICE_USD_PER_M_BYTES",
        LOCAL_VOICE_DEFAULTS.fishTtsPriceUsdPerMBytes,
      ),
    ),
    fishTtsTimeoutMs: Math.max(
      100,
      envNum(
        env,
        "LOCAL_VOICE_FISH_TTS_TIMEOUT_MS",
        LOCAL_VOICE_DEFAULTS.fishTtsTimeoutMs,
      ),
    ),
    fishTtsCooldownMs: Math.max(
      0,
      envNum(
        env,
        "LOCAL_VOICE_FISH_TTS_COOLDOWN_MS",
        LOCAL_VOICE_DEFAULTS.fishTtsCooldownMs,
      ),
    ),
    ttsLedgerFile: ledgerOverride
      ? resolve(ledgerOverride)
      : join(localDir, "voice-tts-spend.json"),
  };
}

/** Model files the client cannot start without; the speaker model is optional. */
export function missingModelFiles(config) {
  const missing = [];
  for (const path of missingAsrFiles(config)) missing.push(path);
  if (!existsSync(config.vadModel)) missing.push(config.vadModel);
  for (const voice of [config.ruVoice, config.enVoice]) {
    if (!existsSync(voice)) missing.push(voice);
    else if (!existsSync(`${voice}.json`)) missing.push(`${voice}.json`);
  }
  return missing;
}

/** Machine-readable startup failure: one fatal IPC line on stdout and a plain line on stderr. */
export function writeFatal({
  code = "local_voice_error",
  message,
  extra = {},
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  const payload = {
    type: "fatal",
    code,
    message: String(message ?? code).slice(0, 300),
    ...extra,
  };
  try {
    stdout.write(`${JSON.stringify(payload)}\n`);
  } catch {
    /* best-effort */
  }
  try {
    stderr.write(`local-voice-client: ${payload.code}: ${payload.message}\n`);
  } catch {
    /* best-effort */
  }
  return payload;
}

// ── Language and audio helpers ───────────────────────────────────────────────

/** TTS voice language per reply: Cyrillic script wins, then the config value, else English. */
export function languageForText(text, configured = "auto") {
  if (CYRILLIC_RE.test(String(text ?? ""))) return "ru";
  return resolveAsrLanguage(configured) === "ru" ? "ru" : "en";
}

/** Sample rate recorded beside a piper voice (<model>.onnx.json). */
export function readVoiceSampleRate(voicePath, fallback = 22050) {
  try {
    const cfg = JSON.parse(readFileSync(`${voicePath}.json`, "utf8"));
    const rate = Number(cfg?.audio?.sample_rate);
    return Number.isFinite(rate) && rate > 0 ? rate : fallback;
  } catch {
    return fallback;
  }
}

// ── TTS: resident piper per language, resampled into pcmplay ─────────────────

export function createPcmPlayer({
  bin,
  log = () => {},
  spawnImpl = spawn,
} = {}) {
  let proc = null;
  function ensure() {
    if (proc && proc.exitCode === null && proc.signalCode === null) return proc;
    const child = spawnImpl(bin, ["1.0"], {
      stdio: ["pipe", "ignore", "pipe"],
    });
    proc = child;
    child.stdin?.on?.("error", () => {});
    child.stderr?.on?.("data", (data) =>
      log("player_stderr", { text: data.toString().trim().slice(0, 200) }),
    );
    child.on?.("error", (err) =>
      log("player_error", { error: clipError(err) }),
    );
    child.on?.("exit", (code, signal) => log("player_exit", { code, signal }));
    return child;
  }
  return {
    write(chunk) {
      if (!chunk?.length) return;
      try {
        ensure().stdin.write(chunk);
      } catch {
        /* best-effort */
      }
    },
    flush() {
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        try {
          process.kill(proc.pid, "SIGUSR1");
        } catch {
          /* best-effort */
        }
      }
    },
    stop() {
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill("SIGTERM");
        } catch {
          /* best-effort */
        }
      }
      proc = null;
    },
    pid: () => proc?.pid ?? null,
  };
}

/**
 * Resident `piper --output-raw` children, one per language, with a serial
 * utterance queue. piper streams raw PCM without an end marker, so the end of
 * one utterance is the idle gap after the last chunk; barge-in flushes the
 * player and kills the speaking voice so its remaining audio cannot leak into
 * the next utterance.
 */
export function createPiperTts({
  voices,
  player = null,
  idleMs = LOCAL_VOICE_DEFAULTS.ttsIdleMs,
  firstByteTimeoutMs = LOCAL_VOICE_DEFAULTS.ttsFirstByteTimeoutMs,
  echoTailMs = LOCAL_VOICE_DEFAULTS.echoTailMs,
  log = () => {},
  now = () => Date.now(),
  spawnImpl = spawn,
} = {}) {
  const channels = new Map();
  const queue = [];
  let utterance = null;
  let timer = null;
  let tailUntil = 0;

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function armTimer(ms, reason) {
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      if (!utterance) return;
      if (utterance.firstAt === null && reason === "first_byte") {
        log("tts_no_audio", { lang: utterance.lang });
      }
      finishUtterance(reason);
    }, ms);
  }

  function stats(done, reason) {
    const sampleRate = voices[done.lang]?.sampleRate ?? RATE;
    return {
      lang: done.lang,
      chars: done.text.length,
      reason,
      firstByteMs:
        done.firstAt === null
          ? null
          : Math.round(done.firstAt - done.startedAt),
      genMs: Math.round((done.lastAt ?? now()) - done.startedAt),
      bytes: done.bytes,
      sampleRate,
      audioMs: Math.round((done.bytes / 2 / RATE) * 1000),
    };
  }

  function finishUtterance(reason) {
    if (!utterance) return;
    clearTimer();
    const done = utterance;
    utterance = null;
    tailUntil = now() + echoTailMs;
    done.resolve(stats(done, reason));
    pump();
  }

  function failUtterance(reason) {
    if (!utterance) return;
    clearTimer();
    const done = utterance;
    utterance = null;
    tailUntil = now() + echoTailMs;
    done.resolve({ ...stats(done, reason), error: reason });
    pump();
  }

  function onAudio(lang, chunk) {
    if (!utterance || utterance.lang !== lang) return;
    const at = now();
    if (utterance.firstAt === null) {
      utterance.firstAt = at;
      log("tts_first_byte", { lang, ms: at - utterance.startedAt });
    }
    const pcm = resampleS16To24k(chunk, voices[lang].sampleRate, RATE);
    utterance.bytes += pcm.length;
    utterance.lastAt = at;
    if (player && pcm.length) player.write(pcm);
    armTimer(idleMs, "idle");
  }

  function channelFor(lang) {
    const voice = voices?.[lang];
    if (!voice?.model) return null;
    const existing = channels.get(lang);
    if (
      existing &&
      existing.proc &&
      existing.proc.exitCode === null &&
      existing.proc.signalCode === null
    ) {
      return existing;
    }
    const proc = spawnImpl(voice.bin, ["-m", voice.model, "--output-raw"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const channel = { proc, lang };
    proc.stderr?.on?.("data", (data) => {
      const text = data.toString().trim();
      if (text) log("piper_stderr", { lang, text: text.slice(0, 200) });
    });
    proc.stdin?.on?.("error", () => {});
    proc.stdout?.on?.("data", (chunk) => onAudio(lang, chunk));
    proc.on?.("error", (err) => {
      log("piper_error", { lang, error: clipError(err) });
      if (channels.get(lang) === channel) channels.delete(lang);
      if (utterance && utterance.lang === lang) failUtterance("piper_error");
    });
    proc.on?.("exit", (code, signal) => {
      log("piper_exit", { lang, code, signal });
      if (channels.get(lang) === channel) channels.delete(lang);
      if (utterance && utterance.lang === lang) failUtterance("piper_exit");
    });
    channels.set(lang, channel);
    log("piper_started", { lang, model: voice.model, pid: proc.pid ?? null });
    return channel;
  }

  function pump() {
    if (utterance || queue.length === 0) return;
    const item = queue.shift();
    const lang = voices?.[item.lang] ? item.lang : Object.keys(voices ?? {})[0];
    const channel = lang ? channelFor(lang) : null;
    if (!channel) {
      log("tts_unsupported_language", { lang: item.lang });
      item.resolve({
        lang: item.lang,
        chars: item.text.length,
        reason: "no_voice",
        error: "no_voice",
        firstByteMs: null,
        bytes: 0,
        sampleRate: null,
        audioMs: 0,
      });
      return pump();
    }
    utterance = {
      text: item.text,
      lang,
      startedAt: now(),
      firstAt: null,
      lastAt: null,
      bytes: 0,
      resolve: item.resolve,
    };
    armTimer(firstByteTimeoutMs, "first_byte");
    try {
      channel.proc.stdin.write(`${item.text}\n`);
    } catch (err) {
      log("tts_write_error", { lang, error: clipError(err) });
      failUtterance("write_error");
    }
  }

  function speak(text, { lang = "en" } = {}) {
    const clean = String(text ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 4000);
    if (!clean) {
      return Promise.resolve({
        lang,
        chars: 0,
        reason: "empty",
        firstByteMs: null,
        bytes: 0,
        sampleRate: voices?.[lang]?.sampleRate ?? null,
        audioMs: 0,
      });
    }
    return new Promise((resolve) => {
      queue.push({ text: clean, lang, resolve });
      pump();
    });
  }

  function flush() {
    clearTimer();
    tailUntil = 0;
    const done = utterance;
    utterance = null;
    if (done) {
      done.resolve(stats(done, "flushed"));
      const channel = channels.get(done.lang);
      channels.delete(done.lang);
      try {
        channel?.proc?.kill?.("SIGTERM");
      } catch {
        /* best-effort */
      }
    }
    try {
      player?.flush?.();
    } catch {
      /* best-effort */
    }
    pump();
  }

  function shutdown() {
    clearTimer();
    tailUntil = 0;
    const done = utterance;
    utterance = null;
    if (done) done.resolve(stats(done, "shutdown"));
    queue.length = 0;
    for (const channel of channels.values()) {
      try {
        channel.proc?.kill?.("SIGTERM");
      } catch {
        /* best-effort */
      }
    }
    channels.clear();
    try {
      player?.stop?.();
    } catch {
      /* best-effort */
    }
  }

  return {
    speak,
    flush,
    shutdown,
    isActive: () => Boolean(utterance) || now() < tailUntil,
    voices: Object.keys(voices ?? {}),
  };
}

/** One tts facade for the session loop: primary provider, shared flush/isActive/shutdown. */
export function createVoiceTtsPipeline({
  provider = null,
  ttsProvider = "fish-http",
  fish = null,
  local = null,
  piper = null,
} = {}) {
  const selected = provider ?? ttsProvider ?? "fish-http";
  const parts = [fish, local, piper].filter(Boolean);
  const primary =
    selected === "piper"
      ? (piper ?? local ?? fish)
      : selected === "local"
        ? (local ?? piper ?? fish)
        : (fish ?? local ?? piper);
  return {
    provider: selected,
    speak(text, opts = {}) {
      if (!primary || typeof primary.speak !== "function") {
        return Promise.resolve({
          lang: opts.lang ?? "en",
          chars: String(text ?? "").length,
          reason: "unavailable",
          error: "unavailable",
          firstByteMs: null,
          bytes: 0,
          sampleRate: null,
          audioMs: 0,
        });
      }
      return primary.speak(text, opts);
    },
    flush() {
      for (const part of parts) {
        try {
          part.flush?.();
        } catch {
          // one engine failing to flush must not stop the others
        }
      }
    },
    shutdown() {
      for (const part of parts) {
        try {
          part.shutdown?.();
        } catch {
          // one engine failing to shut down must not stop the others
        }
      }
    },
    isActive() {
      return parts.some((part) => {
        try {
          return Boolean(part.isActive?.());
        } catch {
          return false;
        }
      });
    },
    voices: primary?.voices ?? [],
  };
}

/** Build the configured TTS stack (Fish HTTP -> Supertonic -> Piper, or local/piper). */
export function createLocalVoiceTts({
  config,
  sherpa = null,
  player = null,
  env = process.env,
  log = () => {},
  spawnImpl = null,
  fetchImpl = null,
  now = null,
  createFishTtsImpl = createFishHttpTts,
} = {}) {
  const provider = config?.ttsProvider ?? "fish-http";
  const piper = createPiperTts({
    voices: {
      ru: {
        bin: config.piperBin,
        model: config.ruVoice,
        sampleRate: readVoiceSampleRate(config.ruVoice),
      },
      en: {
        bin: config.piperBin,
        model: config.enVoice,
        sampleRate: readVoiceSampleRate(config.enVoice),
      },
    },
    player,
    idleMs: config.ttsIdleMs,
    firstByteTimeoutMs: config.ttsFirstByteTimeoutMs,
    echoTailMs: config.echoTailMs,
    log,
    ...(spawnImpl ? { spawnImpl } : {}),
  });
  if (provider === "piper") {
    return createVoiceTtsPipeline({ provider, piper });
  }
  const supertonic = createSupertonicTts({
    sherpa,
    modelDir: config.supertonicDir,
    sid: config.supertonicSid,
    speed: config.supertonicSpeed,
    player,
    idleMs: config.ttsIdleMs,
    firstByteTimeoutMs: config.ttsFirstByteTimeoutMs,
    echoTailMs: config.echoTailMs,
    piperFallback: piper,
    log,
    ...(now ? { now } : {}),
  });
  if (provider === "local") {
    return createVoiceTtsPipeline({ provider, local: supertonic, piper });
  }
  const fallbackModel =
    typeof config.ttsFallbackModel === "string" &&
    config.ttsFallbackModel.trim() &&
    config.ttsFallbackModel.trim() !== config.fishTtsModel
      ? config.ttsFallbackModel.trim()
      : null;
  const apiKey =
    envStr(env, "FISH_API_KEY") || envStr(env, "FISH_AUDIO_API_KEY");
  let secondaryFish = null;
  if (fallbackModel) {
    const isFree = fallbackModel.endsWith("-free");
    secondaryFish = createFishTtsImpl({
      apiKey,
      model: fallbackModel,
      referenceId: config.fishTtsReferenceId,
      latency: "balanced",
      speed: isFree ? 1.0 : config.fishTtsSpeed,
      dailyBudgetUsd: 1,
      priceUsdPerMBytes: isFree ? 0 : 15,
      timeoutMs: config.fishTtsTimeoutMs,
      cooldownMs: config.fishTtsCooldownMs,
      ledgerPath: null,
      fetchImpl,
      player,
      fallbackTts: supertonic,
      idleMs: config.ttsIdleMs,
      firstByteTimeoutMs: config.ttsFirstByteTimeoutMs,
      echoTailMs: config.echoTailMs,
      log,
      ...(now ? { now } : {}),
    });
  }
  const fish = createFishTtsImpl({
    apiKey,
    model: config.fishTtsModel,
    referenceId: config.fishTtsReferenceId,
    latency: config.fishTtsLatency,
    speed: config.fishTtsSpeed,
    dailyBudgetUsd: config.fishTtsDailyBudgetUsd,
    priceUsdPerMBytes: config.fishTtsPriceUsdPerMBytes,
    timeoutMs: config.fishTtsTimeoutMs,
    cooldownMs: config.fishTtsCooldownMs,
    ledgerPath: config.ttsLedgerFile,
    fetchImpl,
    player,
    fallbackTts: secondaryFish ?? supertonic,
    idleMs: config.ttsIdleMs,
    firstByteTimeoutMs: config.ttsFirstByteTimeoutMs,
    echoTailMs: config.echoTailMs,
    log,
    ...(now ? { now } : {}),
  });
  return createVoiceTtsPipeline({ provider, fish, local: supertonic, piper });
}

// ── Local child terminal: turn gate, ASR ask, addressee, TTS playback ────────

export function createLocalVoiceClient({
  config,
  ipc = (message) => {
    try {
      process.stdout.write(`${JSON.stringify(message)}\n`);
    } catch {
      /* best-effort */
    }
  },
  log = () => {},
  asr = null,
  tts = null,
  speaker = null,
  speakerNames = new Map(),
  canCommit = null,
  voiceMemory = null,
  addresseeConfig = null,
  decideAddressee = null,
  transcript = [],
  recordTranscriptEntry = null,
  reloadVoiceConfig = null,
  now = () => Date.now(),
  onShutdown = null,
  chime = null,
  getMicAecActive = null,
} = {}) {
  const entries = Array.isArray(transcript) ? [...transcript] : [];
  let addressee =
    addresseeConfig ??
    loadAddresseeConfig({ env: config.addresseeEnv ?? process.env });
  let language = config.language ?? "auto";
  let configMtimeMs = null;

  let ready = false;
  let micBackend = null;
  let lastMicChunkAt = null;
  let micBytesTotal = 0;
  let micWindow = { start: now(), bytes: 0, sumSq: 0, samples: 0 };
  let lastListeningKey = "";
  let lastListeningAt = 0;
  let shuttingDown = false;
  let askSequence = 0;
  let processing = Promise.resolve();
  const pendingAskIds = new Set();
  const askSentAt = new Map();

  function refreshConfig() {
    if (!config.voiceConfigPath || typeof reloadVoiceConfig !== "function") {
      return;
    }
    try {
      const mtimeMs = statSync(config.voiceConfigPath).mtimeMs;
      if (mtimeMs === configMtimeMs) return;
      configMtimeMs = mtimeMs;
      const next = reloadVoiceConfig();
      if (!next) return;
      if (next.addressee) addressee = next.addressee;
      if (next.language) language = next.language;
      if (
        speaker &&
        typeof speaker.setThresholds === "function" &&
        next.speakerCosineThreshold !== undefined
      ) {
        speaker.setThresholds({
          cosineThreshold: next.speakerCosineThreshold,
          marginThreshold: next.speakerMarginThreshold,
        });
      }
      log("voice_config_reloaded", {
        addressee: addressee?.mode ?? "off",
        language,
      });
    } catch (err) {
      if (err?.code !== "ENOENT") {
        log("voice_config_reload_error", { error: clipError(err) });
      }
    }
  }

  function recordTranscript(role, text, extra = {}) {
    const entry = {
      at: new Date(now()).toISOString(),
      role,
      text: String(text).slice(0, 4000),
      ...(extra.speaker ? { speaker: extra.speaker } : {}),
      ...(extra.addressee ? { addressee: extra.addressee } : {}),
    };
    entries.push(entry);
    while (entries.length > TRANSCRIPT_MAX_ENTRIES) entries.shift();
    try {
      recordTranscriptEntry?.(entry);
    } catch {
      /* best-effort */
    }
  }

  function recentEntries(maxChars) {
    const cutoff = now() - TRANSCRIPT_REPLAY_MS;
    const out = [];
    let total = 0;
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      const at = Date.parse(entry.at);
      if (Number.isFinite(at) && at < cutoff) break;
      const text = String(entry.text ?? "");
      if (total + text.length > maxChars && out.length > 0) break;
      out.unshift(entry);
      total += text.length;
    }
    return out;
  }

  function recentTranscriptContext(maxChars = TRANSCRIPT_CONTEXT_CHARS) {
    const label = { caller: "Caller", assistant: "Voice", braid: "Braid" };
    return recentEntries(maxChars)
      .map((entry) => {
        let prefix = label[entry.role] || entry.role;
        const s = entry.speaker;
        if (
          entry.role === "caller" &&
          s &&
          s.personId &&
          s.personId !== "unknown"
        ) {
          prefix = `${prefix} (${s.name || s.personId})`;
        }
        return `${prefix}: ${entry.text}`;
      })
      .join("\n");
  }

  function priorTranscriptTurn() {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (
        entry.role !== "caller" &&
        entry.role !== "assistant" &&
        entry.role !== "braid"
      ) {
        continue;
      }
      const text = String(entry.text ?? "");
      return {
        role: entry.role,
        text: text.slice(0, 400),
        endsQuestion: /[?？]\s*$/.test(text.trim()),
      };
    }
    return null;
  }

  function addresseeMeta(decision) {
    return {
      mode: addressee?.mode ?? "off",
      arm: decision.arm,
      action: decision.action,
      addressed: decision.addressed,
      ...(typeof decision.p === "number" && Number.isFinite(decision.p)
        ? { p: Number(decision.p.toFixed(3)) }
        : {}),
      ...(decision.reason ? { reason: decision.reason } : {}),
      ...(decision.error ? { error: decision.error } : {}),
      ...(decision.latencyMs !== undefined && decision.latencyMs !== null
        ? { latency_ms: decision.latencyMs }
        : {}),
    };
  }

  async function computeAddresseeDecision({
    callerText,
    priorTurn,
    speaker: sp,
  }) {
    if (typeof decideAddressee === "function") {
      return decideAddressee({
        callerText,
        priorTurn,
        speaker: sp,
        config: addressee,
      });
    }
    try {
      if (addressee?.arm === "rule") {
        const outcome = decideRule({
          callerText,
          priorTurn,
          cues: addressee.cues,
        });
        return {
          arm: "rule",
          addressed: outcome.addressed,
          action: outcome.addressed ? "address" : "suppress",
          reason: outcome.reason,
          p: null,
          latencyMs: null,
        };
      }
      const result = await decideJev(
        { callerText, priorTurn, speaker: sp },
        {
          url: addressee.url,
          model: addressee.model,
          key: addressee.key,
          timeoutMs: addressee.timeoutMs,
          addressedAt: addressee.addressedAt,
          suppressBelow: addressee.suppressBelow,
        },
      );
      return {
        arm: "jev",
        addressed: result.addressed,
        action: result.action,
        reason: result.action,
        p: result.p,
        latencyMs: result.latencyMs,
        usage: result.usage ?? null,
      };
    } catch (err) {
      const message = clipError(err);
      log("addressee_fallback", { arm: addressee?.arm, error: message });
      return failOpenDecision(addressee?.arm ?? "rule", message);
    }
  }

  function currentMicListening() {
    if (shuttingDown || !ready || lastMicChunkAt === null) return false;
    return now() - lastMicChunkAt <= Math.max(1500, config.micStallMs + 500);
  }

  function emitListening({ force = false, reason = null } = {}) {
    const listening = currentMicListening();
    const effectiveReason = listening
      ? null
      : (reason ??
        (!ready
          ? "model_loading"
          : lastMicChunkAt === null
            ? "mic_starting"
            : "mic_stale"));
    const nowMs = now();
    const micAecActive =
      typeof getMicAecActive === "function"
        ? Boolean(getMicAecActive())
        : config.aec !== false;
    const key = `${listening}|local|${effectiveReason ?? ""}|${micAecActive}`;
    if (
      !force &&
      key === lastListeningKey &&
      nowMs - lastListeningAt < config.heartbeatMs
    ) {
      return null;
    }
    lastListeningKey = key;
    lastListeningAt = nowMs;
    const message = {
      type: "listening",
      listening,
      connection: "local",
      reason: effectiveReason,
      micBackend,
      micAgeMs: lastMicChunkAt === null ? null : nowMs - lastMicChunkAt,
      micAecActive,
      at: new Date(nowMs).toISOString(),
    };
    ipc(message);
    return message;
  }

  function setReady(value = true, { micBackend: backend = null } = {}) {
    ready = value === true;
    if (backend !== null) micBackend = backend;
    return emitListening({ force: true });
  }

  function speakerPayloadFrom(result) {
    const matched = result.personId && result.personId !== "unknown";
    return {
      bestPerson: result.bestPerson ?? null,
      personId: matched ? result.personId : "unknown",
      name: matched
        ? speakerNames.get(result.personId) || result.personId
        : null,
      confidence: result.confidence ?? null,
      margin: result.margin ?? null,
      bestScore: result.bestScore ?? null,
      secondScore: result.secondScore ?? null,
      quality: result.quality ?? null,
    };
  }

  function resolveTurnSpeaker(pcm) {
    if (!speaker) return null;
    try {
      return speakerPayloadFrom(
        speaker.resolve({ samples: pcm24kTo16k(pcm), sampleRate: ASR_RATE }),
      );
    } catch (err) {
      log("speaker_error", { error: clipError(err) });
      return {
        bestPerson: null,
        personId: "unknown",
        name: null,
        confidence: null,
        margin: null,
        bestScore: null,
        secondScore: null,
        quality: { gateOk: false, reason: "speaker_error" },
      };
    }
  }

  const commitGate =
    canCommit ??
    ((personId) =>
      voiceMemory
        ? voiceMemory.can(personId, "read_status")
        : personId === "owner");

  const tracker = createTurnTracker({
    vad: config.vad,
    resolveSpeaker: resolveTurnSpeaker,
    canCommit: commitGate,
    now,
  });

  function stopChimePlayback() {
    try {
      chime?.stop?.();
    } catch {
      // chime teardown must never interrupt audio or barge-in
    }
  }

  const bargeTracker = createBargeTracker({
    bargeIn: config.bargeIn === true,
    bargeInOwnerOnly: config.bargeInOwnerOnly !== false,
    isOwnerSpeaker,
    flushTts: () => {
      stopChimePlayback();
      tts?.flush?.();
    },
    notifyParent: (message) => {
      ipc(message);
    },
    log,
    now,
  });

  function isOwnerSpeaker(sp) {
    if (!sp) return false;
    if (sp.personId === "owner") return true;
    return (
      sp.bestPerson === "owner" && sp.quality?.reason === "owner_continuity"
    );
  }

  function wireSpeaker(sp) {
    return {
      personId: sp?.personId ?? "unknown",
      name: sp?.name ?? null,
      confidence: sp?.confidence ?? null,
      margin: sp?.margin ?? null,
      quality: sp?.quality ?? null,
    };
  }

  async function processTurn(turn) {
    if (shuttingDown) return;
    refreshConfig();
    const started = now();
    let result;
    try {
      result = asr ? await asr.transcribe(pcm24kTo16k(turn.pcm)) : null;
    } catch (err) {
      log("asr_error", { error: clipError(err) });
      return;
    }
    if (shuttingDown) return;
    const text = String(result?.text ?? "")
      .trim()
      .slice(0, 4000);
    const sp = turn.speaker;
    log("caller_transcript", {
      chars: text.length,
      text: text.slice(0, 500),
      speaker_person_id: sp?.personId ?? null,
      asr_lang: result?.lang ?? null,
      decode_ms: result?.decodeMs ?? null,
      vad_segments: result?.segments ?? null,
      total_ms: now() - started,
    });
    if (!text) {
      log("transcript_empty", { speech_ms: turn.speechMs });
      return;
    }
    const priorTurn = priorTranscriptTurn();
    const context = recentTranscriptContext();
    const mode = addressee?.mode ?? "off";
    let decision = null;
    if (mode === "shadow") {
      void computeAddresseeDecision({
        callerText: text,
        priorTurn,
        speaker: sp,
      }).then((d) =>
        log("addressee_decision", { chars: text.length, ...addresseeMeta(d) }),
      );
    } else if (mode === "on") {
      decision = await computeAddresseeDecision({
        callerText: text,
        priorTurn,
        speaker: sp,
      });
      log("addressee_decision", {
        chars: text.length,
        ...addresseeMeta(decision),
      });
      if (!decision.addressed) {
        recordTranscript("caller", text, {
          speaker: sp,
          addressee: addresseeMeta(decision),
        });
        log("addressee_suppressed", {
          chars: text.length,
          arm: decision.arm,
          reason: decision.reason ?? null,
        });
        return;
      }
    }
    const askId = `local_${++askSequence}`;
    recordTranscript("caller", text, {
      speaker: sp,
      ...(mode === "on" && decision
        ? { addressee: addresseeMeta(decision) }
        : {}),
    });
    pendingAskIds.add(askId);
    askSentAt.set(askId, now());
    ipc({
      type: "ask",
      id: askId,
      request: text,
      context,
      speaker: wireSpeaker(sp),
    });
    log("ask_sent", {
      id: askId,
      chars: text.length,
      speaker_person_id: sp?.personId ?? null,
      asr_lang: result?.lang ?? null,
      language: languageForText(text, language),
      context_chars: context.length,
    });
  }

  function handleTurnEvent(event) {
    if (event.type === "turn_start") {
      bargeTracker.onTurnStart({
        playbackActive: Boolean(tts?.isActive?.()),
      });
      log("turn_start", {});
      return;
    }
    const sp = event.speaker ?? {
      personId: "unknown",
      name: null,
      confidence: null,
      margin: null,
      quality: {
        durSec: +(event.pcm.length / 2 / RATE).toFixed(2),
        rmsDb: null,
        gateOk: true,
        reason: "gate_open",
      },
    };
    if (event.decision !== "commit") {
      bargeTracker.onTurnDrop();
      log("turn_cleared", {
        reason: event.reason,
        speech_ms: event.speechMs,
        person_id: sp?.personId ?? null,
        confidence: sp?.confidence ?? null,
      });
      return;
    }
    const commitDecision = bargeTracker.onTurnCommit({
      speakerResolution: event.speaker ?? sp,
    });
    if (commitDecision.action === "ignore_non_owner") {
      return;
    }
    if (tts?.isActive?.()) {
      if (
        !commitDecision.wasBargeTurn &&
        !(config.bargeIn && isOwnerSpeaker(sp))
      ) {
        log("turn_ignored_playback", { person_id: sp?.personId ?? null });
        return;
      }
      log("barge_in", { person_id: sp?.personId ?? null });
      stopChimePlayback();
      try {
        tts.flush();
      } catch (err) {
        log("barge_in_flush_error", { error: clipError(err) });
      }
    }
    log("turn_commit", {
      speech_ms: event.speechMs,
      reason: event.reason,
      person_id: sp?.personId ?? null,
      confidence: sp?.confidence ?? null,
    });
    const turn = {
      pcm: event.pcm,
      speechMs: event.speechMs,
      speaker: sp,
      at: now(),
    };
    processing = processing
      .then(() => processTurn(turn))
      .catch((err) => log("turn_processing_error", { error: clipError(err) }));
  }

  function trackMicLevel(chunk) {
    micWindow.bytes += chunk.length;
    if (chunk.length % 2 === 0) {
      let acc = 0;
      for (let i = 0; i + 1 < chunk.length; i += 2) {
        const v = chunk.readInt16LE(i);
        acc += v * v;
      }
      micWindow.sumSq += acc;
      micWindow.samples += chunk.length / 2;
    }
    const elapsed = now() - micWindow.start;
    if (elapsed >= 5000) {
      const seconds = elapsed / 1000;
      const rms = micWindow.samples
        ? Math.sqrt(micWindow.sumSq / micWindow.samples)
        : 0;
      log("mic_level", {
        bytes_per_s: Math.round(micWindow.bytes / seconds),
        rms: Math.round(rms),
        dbfs: Math.round(20 * Math.log10(Math.max(1, rms) / 32768)),
      });
      micWindow = { start: now(), bytes: 0, sumSq: 0, samples: 0 };
    }
  }

  function feedChunk(chunk) {
    if (shuttingDown || !chunk || chunk.length === 0) return;
    lastMicChunkAt = now();
    micBytesTotal += chunk.length;
    trackMicLevel(chunk);
    emitListening();
    const playback = Boolean(tts?.isActive?.());
    const feedAction = bargeTracker.shouldFeedChunkDuringPlayback({
      playbackActive: playback,
      speakerHandleReady: speaker !== null,
    });
    if (feedAction === "drop") {
      // Own TTS audio on the mic with barge-in off: drop turns while playback
      // and the echo tail last instead of transcribing our own voice.
      tracker.drop();
      return;
    }
    for (const event of tracker.push(chunk)) handleTurnEvent(event);
  }

  function speakReply(text, { kind, id }) {
    stopChimePlayback();
    const lang = languageForText(text, language);
    log("tts_request", { kind, id, lang, chars: text.length });
    if (!tts || typeof tts.speak !== "function") {
      log("tts_unavailable", { kind, id });
      return;
    }
    let pending;
    try {
      pending = tts.speak(text, { lang });
    } catch (err) {
      log("tts_error", { kind, id, error: clipError(err) });
      return;
    }
    Promise.resolve(pending)
      .then((result) => log("tts_done", { kind, id, lang, ...(result ?? {}) }))
      .catch((err) => log("tts_error", { kind, id, error: clipError(err) }));
  }

  function handleAnswer(message) {
    if (shuttingDown) return;
    const id = typeof message?.id === "string" ? message.id : "";
    const askedAt = askSentAt.get(id) ?? null;
    pendingAskIds.delete(id);
    askSentAt.delete(id);
    const text =
      String(message?.text ?? "")
        .trim()
        .slice(0, 12000) || "(Braid returned no text.)";
    recordTranscript("braid", text);
    log("answer_received", {
      id: id || null,
      chars: text.length,
      latency_ms: askedAt === null ? null : now() - askedAt,
    });
    speakReply(text, { kind: "answer", id: id || null });
  }

  function handleSay(message) {
    if (shuttingDown) return;
    const text =
      typeof message?.text === "string"
        ? message.text.trim().slice(0, 12000)
        : "";
    if (!text) {
      log("say_ignored", { reason: "empty_text" });
      return;
    }
    log("say", { chars: text.length });
    speakReply(text, { kind: "say", id: null });
  }

  function handleLine(line) {
    const trimmed = String(line ?? "").trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      log("ipc_bad_line", { chars: trimmed.length });
      return;
    }
    if (!message || typeof message !== "object") return;
    if (message.type === "answer") handleAnswer(message);
    else if (message.type === "say") handleSay(message);
    else if (message.type === "cue") {
      if (!shuttingDown) {
        const kind =
          typeof message.cue === "string" && message.cue.trim()
            ? message.cue.trim()
            : "start";
        log("cue", { kind });
        try {
          chime?.play?.(kind);
        } catch (err) {
          log("chime_error", { error: clipError(err) });
        }
      }
    } else if (message.type === "stop") shutdown("parent_stop", 0);
    else log("ipc_ignored", { type: message.type ?? null });
  }

  let shutdownCode = 0;

  function shutdown(reason = "shutdown", code = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    shutdownCode = code;
    log("shutdown", { reason, exit_code: code });
    emitListening({ force: true, reason: "shutdown" });
    bargeTracker.onTurnDrop();
    stopChimePlayback();
    try {
      tts?.shutdown?.();
    } catch (err) {
      log("tts_shutdown_error", { error: clipError(err) });
    }
    try {
      onShutdown?.({ reason, exitCode: code });
    } catch (err) {
      log("shutdown_hook_error", { error: clipError(err) });
    }
  }

  function state() {
    return {
      ready,
      shuttingDown,
      listening: currentMicListening(),
      micBackend,
      micBytes: micBytesTotal,
      lastMicChunkAt,
      pendingAsks: pendingAskIds.size,
      playing: Boolean(tts?.isActive?.()),
      micAecActive:
        typeof getMicAecActive === "function"
          ? Boolean(getMicAecActive())
          : config.aec !== false,
      addressee: addressee?.mode ?? "off",
      language,
      exitCode: shutdownCode,
    };
  }

  return {
    emitListening,
    setReady,
    feedChunk,
    handleLine,
    heartbeat: () => emitListening(),
    idle: () => processing,
    shutdown,
    state,
    transcript: () => entries.map((entry) => ({ ...entry })),
  };
}

// ── Process entry: models, microphone, stdin IPC, heartbeat, watchdog ────────

function createLog(config) {
  try {
    if (statSync(config.logFile).size > 2_000_000) {
      renameSync(config.logFile, `${config.logFile}.1`);
    }
  } catch {
    /* best-effort */
  }
  return function log(kind, data) {
    const line = `${new Date().toISOString()} ${kind}${data === undefined ? "" : " " + JSON.stringify(data)}\n`;
    try {
      appendFileSync(config.logFile, line);
    } catch {
      /* best-effort */
    }
  };
}

function loadTranscript(file) {
  try {
    const lines = readFileSync(file, "utf8").trim().split("\n");
    const out = [];
    for (const line of lines.slice(-200)) {
      try {
        const entry = JSON.parse(line);
        if (entry && entry.role && typeof entry.text === "string") {
          out.push(entry);
        }
      } catch {
        /* best-effort */
      }
    }
    return out;
  } catch {
    return [];
  }
}

function loadSherpa(voiceDir) {
  const bases = [voiceDir, join(homedir(), ".pi", "agent", "braid", "voice")];
  for (const base of bases) {
    try {
      return createRequire(join(base, "package.json"))("sherpa-onnx-node");
    } catch {
      /* best-effort */
    }
  }
  try {
    return require("sherpa-onnx-node");
  } catch {
    return null;
  }
}

function initSpeaker({ config, sherpa, log, voiceMemory }) {
  const names = new Map();
  if (!config.speakerEnabled) {
    log("speaker_id_unavailable", { reason: "disabled" });
    return { speaker: null, names };
  }
  if (!existsSync(config.speakerModel)) {
    log("speaker_id_unavailable", {
      reason: "model_missing",
      model: config.speakerModel,
    });
    return { speaker: null, names };
  }
  if (!sherpa) {
    log("speaker_id_unavailable", { reason: "sherpa_missing" });
    return { speaker: null, names };
  }
  try {
    const active = createSpeakerId({
      sherpa,
      model: config.speakerModel,
      threads: config.speakerThreads,
      cosineThreshold: config.speakerCosineThreshold,
      marginThreshold: config.speakerMarginThreshold,
      minDurationSec: config.speakerMinDurationSec,
    });
    const people = voiceMemory ? voiceMemory.people() : {};
    const loaded = active.loadCentroids(people);
    for (const [id, person] of Object.entries(people)) {
      names.set(id, person.name || id);
    }
    log("speaker_id_ready", {
      load_ms: active.loadMs,
      dim: active.dim,
      people: loaded,
      model: config.speakerModel,
      thresholds: active.thresholds,
    });
    return { speaker: active, names };
  } catch (err) {
    log("speaker_id_unavailable", {
      reason: "init_failed",
      error: clipError(err),
    });
    return { speaker: null, names };
  }
}

function micPlanFor(config) {
  if (config.inputFile) return { backend: "input_file", binary: null };
  if (config.micBinary) return { backend: "custom", binary: config.micBinary };
  try {
    const { binary } = ensureMicCaptureBinary({
      cacheDir: join(config.voiceDir, "cache"),
    });
    return { backend: "coreaudio", binary };
  } catch (err) {
    return { backend: "error", error: clipError(err) };
  }
}

function spawnMic(plan, config, { aec = false } = {}) {
  if (plan.backend === "custom") {
    return spawn(process.execPath, [plan.binary], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  return spawn(
    plan.binary,
    micCaptureArgs({
      device: config.micDevice,
      stallMs: 0,
      aec: aec === true,
    }),
    { stdio: ["ignore", "pipe", "pipe"] },
  );
}

/** One retry without AEC after an early mic failure; never loops on stall restarts. */
export function shouldRetryMicWithoutAec({
  aecRequested = false,
  startedSeen = false,
  lifetimeMs = Infinity,
  aecRetriedForRun = false,
  shuttingDown = false,
} = {}) {
  if (shuttingDown || !aecRequested || aecRetriedForRun) return false;
  return !startedSeen || lifetimeMs < 2500;
}

/** Parse mic-capture stderr readiness and optional aec=on|off suffix. */
export function parseMicStartedLine(text) {
  const line = String(text ?? "");
  if (!/mic-capture: started\b[^\n]*\bout=24000Hz\b/.test(line)) {
    return { started: false, aec: null };
  }
  const match = /\baec=(on|off)\b/.exec(line);
  return {
    started: true,
    aec: match ? match[1] === "on" : null,
  };
}

function startInputFile({ file, log, onChunk }) {
  const pcm = readFileSync(file);
  const launched = Date.now();
  let offset = 0;
  const timer = setInterval(() => {
    const due = Math.floor(((Date.now() - launched) / 1000) * RATE * 2);
    while (offset < due && offset < pcm.length) {
      const piece = pcm.subarray(offset, Math.min(pcm.length, offset + 960));
      offset += piece.length;
      onChunk(piece);
    }
    if (offset >= pcm.length) {
      clearInterval(timer);
      log("input_file_done", { bytes: pcm.length });
    }
  }, 10);
  log("input_file_started", { bytes: pcm.length });
  return {
    stop: () => clearInterval(timer),
    kill: () => clearInterval(timer),
    pid: null,
    exitCode: null,
    signalCode: null,
  };
}

function exitWhenFlushed(code) {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    process.exit(code);
  };
  try {
    if (process.stdout.writableLength === 0) setImmediate(finish);
    else process.stdout.write("", finish);
  } catch {
    finish();
  }
  setTimeout(finish, 1000).unref?.();
}

function argValue(argv, name) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === name) return argv[i + 1] ?? "";
    if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
  }
  return "";
}

async function runSelfTest(argv, { env = process.env } = {}) {
  const config = resolveLocalVoiceConfig({ env });
  const missing = missingModelFiles(config);
  if (missing.length > 0) {
    writeFatal({
      code: "models_missing",
      message: `local voice models missing: ${missing.join(", ")}`,
      extra: { modelsDir: config.modelsDir, missing },
    });
    return 2;
  }
  const wavArg = argValue(argv, "--wav");
  const sayArg = argValue(argv, "--say");
  if (!wavArg && !sayArg) {
    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        mode: "self-test",
        modelsDir: config.modelsDir,
        asrEngine: config.asrEngine,
        asrModel: config.asrModel,
        vadModel: config.vadModel,
        ttsProvider: config.ttsProvider,
        voiceMode: config.voiceMode,
        supertonicDir: config.supertonicDir,
        ruVoice: config.ruVoice,
        enVoice: config.enVoice,
        speakerModel: config.speakerModel,
        missing: [],
      })}\n`,
    );
    return 0;
  }
  const out = { ok: true, mode: "self-test" };
  if (wavArg) {
    const sherpa = loadSherpa(config.voiceDir);
    if (!sherpa) {
      writeFatal({
        code: "sherpa_missing",
        message: "sherpa-onnx-node is not installed for the voice directory",
      });
      return 2;
    }
    const clip = sherpa.readWave(wavArg);
    if (clip.sampleRate !== ASR_RATE) {
      out.ok = false;
      out.error = `clip sample rate ${clip.sampleRate} is not ${ASR_RATE}`;
    } else {
      const asr = createSherpaAsr({ sherpa, config, log: () => {} });
      const t0 = performance.now();
      const result = await asr.transcribe(clip.samples);
      out.asr = {
        wav: wavArg,
        sample_rate: clip.sampleRate,
        text: result.text,
        lang: result.lang,
        decode_ms: result.decodeMs,
        vad_ms: result.vadMs,
        segments: result.segments,
        wall_ms: +(performance.now() - t0).toFixed(1),
      };
    }
  }
  if (sayArg) {
    const sherpa =
      config.ttsProvider === "piper" ? null : loadSherpa(config.voiceDir);
    const tts = createLocalVoiceTts({
      config,
      sherpa,
      player: null,
      env,
      log: () => {},
    });
    const lang = languageForText(sayArg, config.language);
    const result = await tts.speak(sayArg, { lang });
    tts.shutdown();
    out.tts = { say: sayArg, lang, provider: config.ttsProvider, ...result };
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
  return out.ok ? 0 : 1;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (argv.includes("--self-test")) return runSelfTest(argv, { env });

  const config = resolveLocalVoiceConfig({ env });
  const missing = missingModelFiles(config);
  if (missing.length > 0) {
    writeFatal({
      code: "models_missing",
      message: `local voice models missing: ${missing.join(", ")}`,
      extra: { modelsDir: config.modelsDir, missing },
    });
    return 2;
  }
  if (isAbsolute(config.piperBin) && !existsSync(config.piperBin)) {
    writeFatal({
      code: "piper_missing",
      message: `piper binary not found: ${config.piperBin}`,
    });
    return 2;
  }
  try {
    mkdirSync(config.localDir, { recursive: true });
  } catch {
    /* best-effort */
  }
  const log = createLog(config);
  const ipc = (message) => {
    try {
      process.stdout.write(`${JSON.stringify(message)}\n`);
    } catch {
      /* best-effort */
    }
  };
  // Tell the parent the child is alive before the blocking model load.
  ipc({
    type: "listening",
    listening: false,
    connection: "local",
    reason: "model_loading",
    micBackend: null,
    micAgeMs: null,
    at: new Date().toISOString(),
  });

  const sherpa = loadSherpa(config.voiceDir);
  if (!sherpa) {
    writeFatal({
      code: "sherpa_missing",
      message: "sherpa-onnx-node is not installed for the voice directory",
    });
    return 2;
  }
  let asr;
  try {
    asr = createSherpaAsr({ sherpa, config, log });
  } catch (err) {
    writeFatal({
      code: "asr_init_failed",
      message: clipError(err),
      extra: { asrModel: config.asrModel },
    });
    return 2;
  }

  const player = config.noAudio
    ? null
    : createPcmPlayer({
        bin: fileURLToPath(new URL("./pcmplay", import.meta.url)),
        log,
      });
  const tts = createLocalVoiceTts({
    config,
    sherpa,
    player,
    env,
    log,
  });

  let voiceMemory = null;
  try {
    voiceMemory = createVoiceMemory(config.voiceDir);
  } catch (err) {
    log("voice_memory_unavailable", { error: clipError(err) });
  }
  const { speaker, names } = initSpeaker({ config, sherpa, log, voiceMemory });
  const transcript = loadTranscript(config.transcriptFile);

  const chime = config.noAudio ? null : createChimePlayer({ log });
  let currentAecRequested = config.aec !== false;
  let micAecActive = currentAecRequested;
  let micStartedSeen = false;
  let aecRetriedForRun = false;
  let mic = null;
  let micStartedAt = null;
  let micRestartCount = 0;
  let micFailurePending = false;
  let rl = null;
  let watchdog = null;
  let heartbeat = null;
  let heartbeatLog = null;

  const plan = micPlanFor(config);
  if (plan.backend === "error") {
    writeFatal({ code: "mic_unavailable", message: plan.error });
    return 3;
  }

  const client = createLocalVoiceClient({
    config,
    ipc,
    log,
    asr,
    tts,
    speaker,
    speakerNames: names,
    voiceMemory,
    transcript,
    recordTranscriptEntry: (entry) => {
      try {
        appendFileSync(config.transcriptFile, `${JSON.stringify(entry)}\n`);
      } catch {
        /* best-effort */
      }
    },
    reloadVoiceConfig: () => {
      const next = loadVoiceConfig({ dir: config.voiceDir, env });
      return {
        addressee: loadAddresseeConfig({ env: next.env }),
        language: next.values.language,
        speakerCosineThreshold: next.values.speakerCosineThreshold,
        speakerMarginThreshold: next.values.speakerMarginThreshold,
      };
    },
    getMicAecActive: () => micAecActive,
    chime,
    onShutdown: ({ exitCode }) => {
      if (watchdog) clearInterval(watchdog);
      if (heartbeat) clearInterval(heartbeat);
      if (heartbeatLog) clearInterval(heartbeatLog);
      try {
        rl?.close?.();
      } catch {
        /* best-effort */
      }
      try {
        process.stdin.destroy();
      } catch {
        /* best-effort */
      }
      try {
        mic?.kill?.("SIGTERM");
      } catch {
        /* best-effort */
      }
      exitWhenFlushed(exitCode);
    },
  });

  function handleMicFailure(kind, detail = null) {
    if (client.state().shuttingDown || micFailurePending) return;
    const lifetimeMs =
      micStartedAt !== null ? Date.now() - micStartedAt : Infinity;
    if (
      plan.backend === "coreaudio" &&
      shouldRetryMicWithoutAec({
        aecRequested: currentAecRequested,
        startedSeen: micStartedSeen,
        lifetimeMs,
        aecRetriedForRun,
        shuttingDown: client.state().shuttingDown,
      })
    ) {
      aecRetriedForRun = true;
      currentAecRequested = false;
      micAecActive = false;
      log("mic_aec_retry_without", {
        kind,
        lifetime_ms: Math.round(lifetimeMs),
      });
      try {
        mic?.kill?.("SIGKILL");
      } catch {
        /* mic process already exited */
      }
      mic = null;
      startMic();
      return;
    }
    micFailurePending = true;
    const attempt = micRestartCount + 1;
    micRestartCount = attempt;
    log("mic_failure", {
      kind,
      detail,
      attempt,
      max_restarts: config.micMaxRestarts,
    });
    client.emitListening({ force: true, reason: kind });
    if (attempt > config.micMaxRestarts) {
      writeFatal({
        code: "mic_failed",
        message: `microphone capture failed repeatedly (${kind}); restart budget exhausted`,
      });
      client.shutdown("mic_stalled", 4);
      return;
    }
    try {
      mic?.kill?.("SIGKILL");
    } catch {
      /* best-effort */
    }
    mic = null;
    startMic();
  }

  function startMic() {
    if (client.state().shuttingDown) return;
    micFailurePending = false;
    micStartedAt = Date.now();
    if (config.inputFile) {
      mic = startInputFile({
        file: config.inputFile,
        log,
        onChunk: (chunk) => client.feedChunk(chunk),
      });
      client.setReady(true, { micBackend: "input_file" });
      return;
    }
    micStartedSeen = false;
    const useAec = plan.backend === "coreaudio" && currentAecRequested;
    const proc = spawnMic(plan, config, { aec: useAec });
    mic = proc;
    log("mic_started", {
      backend: plan.backend,
      pid: proc.pid ?? null,
      device: plan.backend === "custom" ? "custom" : config.micDevice,
      aec: useAec,
    });
    proc.stderr?.on?.("data", (data) => {
      const text = data.toString().trim();
      const parsed = parseMicStartedLine(text);
      if (parsed.started) {
        micStartedSeen = true;
        micAecActive = parsed.aec ?? useAec;
      }
      if (text && !/AVCaptureDeviceType|NSCamera/.test(text)) {
        log("mic_stderr", { text: text.slice(0, 300) });
      }
    });
    proc.stdout.on("data", (chunk) => client.feedChunk(chunk));
    proc.on("error", (err) => {
      log("mic_error", { error: clipError(err) });
      if (mic !== proc) return;
      handleMicFailure("mic_spawn_error", clipError(err));
    });
    proc.on("exit", (code, signal) => {
      log("mic_exit", { code, signal });
      if (mic !== proc) return;
      mic = null;
      if (client.state().shuttingDown) return;
      handleMicFailure("mic_exit", String(code ?? signal ?? "unknown"));
    });
    client.setReady(true, { micBackend: plan.backend });
  }

  startMic();
  watchdog = setInterval(() => {
    if (client.state().shuttingDown || config.inputFile || !mic) return;
    if (mic.exitCode !== null || mic.signalCode !== null) return;
    if (
      micRestartCount > 0 &&
      micStartedAt !== null &&
      Date.now() - micStartedAt > 30_000 &&
      client.state().listening
    ) {
      micRestartCount = 0;
    }
    const state = client.state();
    const base =
      Math.max(state.lastMicChunkAt ?? 0, micStartedAt ?? 0) || Date.now();
    const silentMs = Date.now() - base;
    if (silentMs > config.micStallMs) {
      handleMicFailure("mic_stall", `no pcm bytes for ${silentMs}ms`);
    }
  }, 1000);
  watchdog.unref?.();
  heartbeat = setInterval(() => {
    if (!client.state().shuttingDown) client.heartbeat();
  }, config.heartbeatMs);
  heartbeat.unref?.();
  heartbeatLog = setInterval(() => {
    const state = client.state();
    log("heartbeat", {
      listening: state.listening,
      mic_bytes: state.micBytes,
      pending_asks: state.pendingAsks,
      playing: state.playing,
      addressee: state.addressee,
      language: state.language,
    });
  }, 15000);
  heartbeatLog.unref?.();

  rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => client.handleLine(line));
  rl.on("close", () => client.shutdown("parent_eof", 0));
  process.on("SIGTERM", () => client.shutdown("sigterm", 0));
  process.on("SIGINT", () => client.shutdown("sigint", 0));
  process.on("SIGHUP", () => client.shutdown("sighup", 0));

  log("started", {
    client: "local",
    voice_dir: config.voiceDir,
    models_dir: config.modelsDir,
    asr_engine: config.asrEngine,
    asr_model: config.asrModel,
    vad_model: config.vadModel,
    tts_provider: config.ttsProvider,
    voice_mode: config.voiceMode,
    supertonic_dir: config.supertonicDir,
    ru_voice: config.ruVoice,
    en_voice: config.enVoice,
    speaker: speaker ? "ready" : "unavailable",
    language: config.language,
    addressee: client.state().addressee,
    barge_in: config.bargeIn,
    barge_in_owner_only: config.bargeInOwnerOnly !== false,
    mic_aec: currentAecRequested,
    no_audio: config.noAudio,
  });
  return undefined;
}

const isMain = (() => {
  try {
    return (
      Boolean(process.argv[1]) &&
      fileURLToPath(import.meta.url) === resolve(process.argv[1])
    );
  } catch {
    return false;
  }
})();

if (isMain) {
  void main()
    .then((code) => {
      if (typeof code === "number") process.exitCode = code;
    })
    .catch((err) => {
      writeFatal({ code: "uncaught", message: String(err?.stack ?? err) });
      process.exitCode = 1;
    });
}
