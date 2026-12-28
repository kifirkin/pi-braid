#!/usr/bin/env node
/* eslint-disable max-lines */
/* global setInterval, clearInterval, setImmediate */
// Speech-HTTP voice child for the controller voice seat (opt-in mode
// `voice.mode: "speech-http"`). Mic frames go through the shared turn-gate VAD
// and are sent to the parent as `ask_audio`; the parent calls Fish
// realtime-1-mini Chat Completions and streams 24 kHz reply PCM back as
// `play_pcm` frames. A local Parakeet shadow transcription runs in parallel on
// every committed turn (never blocks audio) so Desk's Heard/lastAsk stays
// truthful even though the remote model consumes audio directly.
//
// Uses the same stdin/stdout JSON-line contract as local-voice-client.mjs and
// fish-realtime-voice.mjs.
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import {
  createLocalVoiceTts,
  createPcmPlayer,
  resolveLocalVoiceConfig,
  writeFatal,
} from "./local-voice-client.mjs";
import { createChimePlayer } from "./start-chime.mjs";
import { ensureMicCaptureBinary, micCaptureArgs } from "./mic-capture.mjs";
import { createTurnTracker, DEFAULT_VAD } from "./turn-gate.mjs";
import { resolveParakeetFiles } from "./asr-engines.mjs";
import { pcm16ToWav } from "../controller/speech-turn-client.mjs";

const RATE = 24000;
const ASR_RATE = 16000;
const LOCAL_VOICE_DEFAULTS = Object.freeze({
  echoTailMs: 350,
  heartbeatMs: 15000,
  micStallMs: 4000,
  maxInputSec: 15,
  bargeIn: false,
  bargeInOwnerOnly: true,
  aec: true,
});

function envStr(env, name, fallback = "") {
  const value = env?.[name];
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : fallback;
}

function envFlag(env, name, fallback = false) {
  const raw = env?.[name];
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return fallback;
  }
  const value = String(raw).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  return fallback;
}

function envNumber(env, name, fallback) {
  const raw = env?.[name];
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return fallback;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function resolveSpeechHttpVoiceConfig(env = process.env) {
  const voiceDir = resolve(
    envStr(
      env,
      "FISH_VOICE_DIR",
      join(homedir(), ".pi", "agent", "braid", "voice"),
    ),
  );
  const modelsDir = envStr(
    env,
    "LOCAL_VOICE_MODELS_DIR",
    join(voiceDir, "models"),
  );
  return {
    voiceDir,
    modelsDir,
    logFile: join(voiceDir, "speech-http-voice.log"),
    micDevice: envStr(env, "LOCAL_VOICE_MIC_DEVICE", ""),
    micBinary: envStr(env, "LOCAL_VOICE_MIC_BINARY", ""),
    inputFile: envStr(env, "LOCAL_VOICE_INPUT_FILE", ""),
    micStallMs: envNumber(
      env,
      "LOCAL_VOICE_MIC_STALL_MS",
      LOCAL_VOICE_DEFAULTS.micStallMs,
    ),
    noAudio:
      envFlag(env, "LOCAL_VOICE_NO_AUDIO", false) ||
      envFlag(env, "FISH_VOICE_NO_AUDIO", false),
    bargeIn: envFlag(env, "LOCAL_VOICE_BARGE_IN", LOCAL_VOICE_DEFAULTS.bargeIn),
    bargeInOwnerOnly: envFlag(
      env,
      "LOCAL_VOICE_BARGE_IN_OWNER_ONLY",
      LOCAL_VOICE_DEFAULTS.bargeInOwnerOnly,
    ),
    aec: envFlag(env, "LOCAL_VOICE_AEC", LOCAL_VOICE_DEFAULTS.aec),
    maxInputSec: envNumber(
      env,
      "LOCAL_VOICE_SPEECH_MAX_INPUT_SEC",
      LOCAL_VOICE_DEFAULTS.maxInputSec,
    ),
    echoTailMs: envNumber(
      env,
      "LOCAL_VOICE_ECHO_TAIL_MS",
      LOCAL_VOICE_DEFAULTS.echoTailMs,
    ),
    heartbeatMs: envNumber(
      env,
      "LOCAL_VOICE_HEARTBEAT_MS",
      LOCAL_VOICE_DEFAULTS.heartbeatMs,
    ),
    asrModelDir: envStr(
      env,
      "LOCAL_VOICE_ASR_MODEL",
      join(modelsDir, "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8"),
    ),
    vad: {
      silenceMs: envNumber(
        env,
        "LOCAL_VOICE_VAD_SILENCE_MS",
        DEFAULT_VAD.silenceMs,
      ),
      dbfs: envNumber(env, "LOCAL_VOICE_VAD_DBFS", DEFAULT_VAD.dbfs),
    },
  };
}

// Linear 24 kHz s16le mono -> 16 kHz s16le mono. Good enough for speech
// recognition and WAV upload; avoids any external resampler dependency.
export function resample24kTo16k(pcm) {
  if (!pcm || pcm.length < 2) return Buffer.alloc(0);
  const inFrames = Math.floor(pcm.length / 2);
  const outFrames = Math.floor((inFrames * ASR_RATE) / RATE);
  const out = Buffer.alloc(outFrames * 2);
  const ratio = RATE / ASR_RATE; // 1.5
  for (let i = 0; i < outFrames; i += 1) {
    const srcPos = i * ratio;
    const i0 = Math.min(inFrames - 1, Math.floor(srcPos));
    const i1 = Math.min(inFrames - 1, i0 + 1);
    const frac = srcPos - i0;
    const s0 = pcm.readInt16LE(i0 * 2);
    const s1 = pcm.readInt16LE(i1 * 2);
    const value = Math.max(
      -32768,
      Math.min(32767, Math.round(s0 + (s1 - s0) * frac)),
    );
    out.writeInt16LE(value, i * 2);
  }
  return out;
}

export function pcm16ToFloat32(pcm) {
  const n = Math.floor((pcm?.length ?? 0) / 2);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    out[i] = pcm.readInt16LE(i * 2) / 32768;
  }
  return out;
}

function clipError(err) {
  return String(err?.message ?? err ?? "error").slice(0, 200);
}

export function createSpeechHttpVoiceClient({
  config,
  env = process.env,
  ipc = (message) => {
    try {
      process.stdout.write(`${JSON.stringify(message)}\n`);
    } catch {
      /* best-effort */
    }
  },
  log = () => {},
  player = null,
  tts = null,
  chime = null,
  asr = null,
  now = () => Date.now(),
  createTracker = createTurnTracker,
  transcribeShadowImpl = null,
} = {}) {
  let ready = false;
  let shuttingDown = false;
  let lastMicChunkAt = null;
  let micBackend = null;
  let micBytesTotal = 0;
  let lastListeningKey = null;
  let lastListeningAt = 0;
  let turnSeq = 0;
  let playbackUntil = 0;
  let localTtsActive = false;
  let localTtsEpoch = 0;
  let localTtsChain = Promise.resolve();
  let activeBargeTurn = false;
  let lastTurnWasBarge = false;
  let shadowPaused = false;

  const cfg = config ?? resolveSpeechHttpVoiceConfig(env);

  function currentMicListening() {
    if (shuttingDown || !ready || lastMicChunkAt === null) return false;
    return now() - lastMicChunkAt <= Math.max(1500, cfg.micStallMs + 500);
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
    const key = `${listening}|speech-http|${effectiveReason ?? ""}`;
    if (
      !force &&
      key === lastListeningKey &&
      nowMs - lastListeningAt < cfg.heartbeatMs
    ) {
      return null;
    }
    lastListeningKey = key;
    lastListeningAt = nowMs;
    const message = {
      type: "listening",
      listening,
      connection: "speech-http",
      reason: effectiveReason,
      micBackend,
      micAec: cfg.aec === true,
      micAgeMs: lastMicChunkAt === null ? null : nowMs - lastMicChunkAt,
      at: new Date(nowMs).toISOString(),
    };
    ipc(message);
    return message;
  }

  function playbackActiveNow() {
    return localTtsActive || now() < playbackUntil;
  }

  function flushPlayback() {
    playbackUntil = 0;
    localTtsEpoch += 1;
    localTtsActive = false;
    try {
      player?.flush?.();
    } catch (err) {
      log("player_flush_error", { error: clipError(err) });
    }
    try {
      tts?.flush?.();
    } catch (err) {
      log("tts_flush_error", { error: clipError(err) });
    }
    try {
      chime?.stop?.();
    } catch {
      /* chime stop best-effort */
    }
  }

  function speakLocalText(rawText) {
    const text = String(rawText ?? "").trim();
    if (!text || shuttingDown) return;
    if (!tts || typeof tts.speak !== "function") {
      log("local_tts_unavailable", { chars: text.length });
      return;
    }
    // Utterances queue in order. Each one starts by cutting whatever is still
    // playing (previous local speech, chime or streamed PCM) so it never
    // overlaps older audio; flushPlayback bumps the epoch so a barge-in or
    // stop_playback during tts.speak clears the active flag.
    localTtsChain = localTtsChain.then(async () => {
      if (shuttingDown) return;
      flushPlayback();
      const epoch = localTtsEpoch;
      localTtsActive = true;
      try {
        tracker.drop();
      } catch {
        /* tracker drop best-effort */
      }
      try {
        await tts.speak(text.slice(0, 1600));
      } catch (err) {
        log("local_tts_error", { error: clipError(err) });
      } finally {
        if (epoch === localTtsEpoch) {
          localTtsActive = false;
          try {
            tracker.drop();
          } catch {
            /* best-effort */
          }
        }
      }
    });
  }

  function handleCue(kind = "start") {
    if (shuttingDown || !chime || typeof chime.play !== "function") return;
    try {
      chime.play(String(kind));
      log("chime_played", { kind: String(kind) });
    } catch (err) {
      log("chime_error", { error: clipError(err) });
    }
  }

  function trackerInstance() {
    return createTracker({
      vad: cfg.vad,
      now,
    });
  }
  const tracker = trackerInstance();

  const shadowCache = {
    queued: Promise.resolve(),
    recognizer: null,
    loadError: null,
  };
  function loadShadowRecognizer() {
    if (shadowCache.recognizer || shadowCache.loadError) {
      return shadowCache.recognizer;
    }
    try {
      const sherpa =
        asr ??
        createRequire(join(cfg.voiceDir, "package.json"))("sherpa-onnx-node");
      if (!sherpa?.OfflineRecognizer) {
        throw new Error("sherpa-onnx-node unavailable");
      }
      const files = resolveParakeetFiles(cfg.asrModelDir);
      if (!files || files.missing.length > 0) {
        throw new Error(`parakeet model files missing in ${cfg.asrModelDir}`);
      }
      shadowCache.recognizer = new sherpa.OfflineRecognizer({
        featConfig: { sampleRate: ASR_RATE, featureDim: 80 },
        modelConfig: {
          transducer: {
            encoder: files.encoder,
            decoder: files.decoder,
            joiner: files.joiner,
          },
          tokens: files.tokens,
          modelType: "nemo_transducer",
          provider: files.ortConfig ? `cpu:${files.ortConfig}` : "cpu",
          numThreads: 2,
          debug: 0,
        },
      });
    } catch (err) {
      shadowCache.loadError = clipError(err);
      log("shadow_asr_unavailable", { error: shadowCache.loadError });
    }
    return shadowCache.recognizer;
  }

  function shadowTranscribe(pcm16k) {
    if (typeof transcribeShadowImpl === "function") {
      return Promise.resolve(transcribeShadowImpl(pcm16k)).catch(() => "");
    }
    const task = shadowCache.queued.then(async () => {
      if (shadowPaused || shuttingDown) return "";
      const recognizer = loadShadowRecognizer();
      if (!recognizer) return "";
      const samples = pcm16ToFloat32(pcm16k);
      if (samples.length === 0) return "";
      const stream = recognizer.createStream();
      stream.acceptWaveform({ samples, sampleRate: ASR_RATE });
      if (typeof recognizer.decodeAsync === "function") {
        await recognizer.decodeAsync(stream);
      } else {
        recognizer.decode(stream);
      }
      let result;
      try {
        result = recognizer.getResult(stream);
      } catch {
        /* result stays undefined on a decode error */
      }
      return String(result?.text ?? "").trim();
    });
    shadowCache.queued = task.catch(() => "");
    return task.catch(() => "");
  }

  function onTurnCommit(pcm24k, speechMs, decisionReason) {
    const id = `s${++turnSeq}`;
    if (pcm24k.length === 0) return;
    let pcm16k = resample24kTo16k(pcm24k);
    const maxBytes = Math.max(1, Math.round(cfg.maxInputSec * ASR_RATE * 2));
    let truncated = false;
    if (pcm16k.length > maxBytes) {
      pcm16k = pcm16k.subarray(pcm16k.length - maxBytes);
      truncated = true;
    }
    const wav = pcm16ToWav(pcm16k, ASR_RATE);
    const durationMs = Math.round((pcm16k.length / 2 / ASR_RATE) * 1000);
    log("ask_audio", {
      id,
      bytes: pcm24k.length,
      duration_ms: durationMs,
      speech_ms: speechMs,
      truncated,
      reason: decisionReason ?? null,
      barge: lastTurnWasBarge,
    });
    ipc({
      type: "ask_audio",
      id,
      wavBase64: wav.toString("base64"),
      sampleRate: ASR_RATE,
      durationMs,
      barge: lastTurnWasBarge,
    });
    void shadowTranscribe(pcm16k).then((text) => {
      if (!text) return;
      log("shadow_transcript", { id, chars: text.length });
      ipc({ type: "shadow_transcript", id, text });
    });
  }

  function handleTurnEvent(event) {
    if (event?.type === "turn_start") {
      const wasPlayback = playbackActiveNow();
      activeBargeTurn = false;
      if (wasPlayback && cfg.bargeIn) {
        flushPlayback();
        activeBargeTurn = true;
        log("barge_in_cut", { reason: "turn_start" });
        ipc({ type: "barge_in", at: now() });
      }
      log("turn_start", { barge: activeBargeTurn, playback: wasPlayback });
      return;
    }
    if (event?.type === "turn_end") {
      const wasBarge = activeBargeTurn;
      activeBargeTurn = false;
      lastTurnWasBarge = wasBarge;
      if (event.decision === "commit") {
        onTurnCommit(event.pcm, event.speechMs ?? 0, event.reason ?? null);
      } else {
        log("turn_cleared", {
          reason: event.reason ?? null,
          speech_ms: event.speechMs ?? 0,
        });
      }
    }
  }

  function feedChunk(chunk) {
    if (shuttingDown || !chunk || chunk.length === 0) return;
    lastMicChunkAt = now();
    micBytesTotal += chunk.length;
    emitListening();
    const playback = playbackActiveNow();
    const canBarge = cfg.bargeIn === true;
    if (playback && !canBarge && !activeBargeTurn) {
      // Own reply audio is on the mic and barge-in is off: ignore frames until
      // the echo tail ends instead of transcribing our own voice.
      tracker.drop();
      return;
    }
    for (const event of tracker.push(chunk)) handleTurnEvent(event);
  }

  function handlePlayPcm(message) {
    if (shuttingDown) return;
    const id = typeof message?.id === "string" ? message.id : "";
    const b64 = typeof message?.pcmBase64 === "string" ? message.pcmBase64 : "";
    if (!b64) return;
    let pcm;
    try {
      pcm = Buffer.from(b64, "base64");
    } catch {
      return;
    }
    if (pcm.length === 0) return;
    const nowMs = now();
    const base = Math.max(nowMs, playbackUntil);
    playbackUntil = base + Math.round((pcm.length / 2 / RATE) * 1000);
    try {
      player?.write?.(pcm);
    } catch (err) {
      log("player_write_error", { error: clipError(err) });
    }
    log("play_pcm", { id, bytes: pcm.length });
  }

  function handlePlayEnd(message) {
    const id = typeof message?.id === "string" ? message.id : "";
    if (playbackActiveNow()) {
      playbackUntil += Math.max(0, cfg.echoTailMs);
    }
    log("play_end", {
      id: id || null,
      transcriptChars: String(message?.transcript ?? "").length,
    });
  }

  function handleStopPlayback(reason = "parent_stop_playback") {
    flushPlayback();
    activeBargeTurn = false;
    try {
      tracker.drop();
    } catch {
      /* best-effort */
    }
    log("stop_playback", { reason });
  }

  function handleLine(line) {
    const trimmed = String(line ?? "").trim();
    if (!trimmed || shuttingDown) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      log("ipc_bad_line", { chars: trimmed.length });
      return;
    }
    if (!message || typeof message !== "object") return;
    if (message.type === "play_pcm") handlePlayPcm(message);
    else if (message.type === "play_end") handlePlayEnd(message);
    else if (message.type === "stop_playback")
      handleStopPlayback("parent_stop_playback");
    else if (message.type === "answer" || message.type === "say")
      speakLocalText(message.text);
    else if (message.type === "cue") handleCue(message.cue ?? "start");
    else if (message.type === "stop") shutdown("parent_stop", 0);
    else log("ipc_ignored", { type: message.type ?? null });
  }

  function shutdown(reason = "shutdown", code = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    shadowPaused = true;
    log("shutdown", { reason, exit_code: code });
    flushPlayback();
    emitListening({ force: true, reason: "shutdown" });
    try {
      player?.stop?.();
    } catch {
      /* best-effort */
    }
    try {
      tts?.shutdown?.();
    } catch {
      /* best-effort */
    }
    if (typeof onShutdown === "function")
      onShutdown({ reason, exitCode: code });
  }

  let onShutdown = null;

  return {
    emitListening,
    setReady(value = true, { micBackend: backend = null } = {}) {
      ready = value === true;
      if (backend !== null) micBackend = backend;
      log("ready", { micBackend });
      return emitListening({ force: true });
    },
    feedChunk,
    handleLine,
    heartbeat: () => emitListening(),
    shutdown,
    setShutdownHook(fn) {
      onShutdown = typeof fn === "function" ? fn : null;
    },
    state() {
      return {
        ready,
        shuttingDown,
        listening: currentMicListening(),
        micBackend,
        micBytes: micBytesTotal,
        lastMicChunkAt,
        playing: playbackActiveNow(),
        aec: cfg.aec === true,
        bargeIn: cfg.bargeIn === true,
        turnSeq,
        exitCode: shuttingDown ? 0 : null,
      };
    },
  };
}

function createLog(config) {
  try {
    if (statSync(config.logFile).size > 2_000_000) {
      const backup = `${config.logFile}.1`;
      try {
        appendFileSync(backup, "");
      } catch {
        /* best-effort */
      }
    }
  } catch {
    /* file may not exist yet */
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

function micPlanFor(config, log) {
  if (config.inputFile) return { backend: "input_file", binary: null };
  if (config.micBinary) return { backend: "custom", binary: config.micBinary };
  try {
    const { binary } = ensureMicCaptureBinary({
      cacheDir: join(config.voiceDir, "cache"),
    });
    return { backend: "coreaudio", binary };
  } catch (err) {
    log("mic_capture_compile_error", { error: clipError(err) });
    return { backend: "error", error: clipError(err) };
  }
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

async function main() {
  const env = process.env;
  const config = resolveSpeechHttpVoiceConfig(env);
  try {
    mkdirSync(config.voiceDir, { recursive: true });
  } catch {
    /* best-effort */
  }
  const log = createLog(config);
  const player = config.noAudio
    ? null
    : createPcmPlayer({
        bin: fileURLToPath(new URL("./pcmplay", import.meta.url)),
        log,
      });
  let localTts = null;
  try {
    const baseLocal = resolveLocalVoiceConfig({
      env,
      voiceDir: config.voiceDir,
    });
    localTts = createLocalVoiceTts({
      config: {
        ...baseLocal,
        ttsProvider: envStr(env, "LOCAL_VOICE_TTS_PROVIDER", "fish-http"),
        fishTtsModel: envStr(
          env,
          "LOCAL_VOICE_FISH_TTS_MODEL",
          baseLocal.fishTtsModel,
        ),
        fishTtsReferenceId: envStr(
          env,
          "LOCAL_VOICE_FISH_TTS_REF",
          baseLocal.fishTtsReferenceId,
        ),
        fishTtsDailyBudgetUsd: Number(
          envStr(
            env,
            "LOCAL_VOICE_TTS_DAILY_BUDGET_USD",
            String(baseLocal.fishTtsDailyBudgetUsd),
          ),
        ),
      },
      player,
      env,
      log,
    });
  } catch (err) {
    log("local_tts_init_error", { error: clipError(err) });
  }
  const chime = config.noAudio ? null : createChimePlayer({ log });

  let rl = null;
  let mic = null;
  let aecRetried = false;
  let micStartedSeen = false;
  let heartbeat = null;
  let restartTimer = null;

  const client = createSpeechHttpVoiceClient({
    config,
    env,
    log,
    player,
    tts: localTts,
    chime,
    ipc: (message) => {
      try {
        process.stdout.write(`${JSON.stringify(message)}\n`);
      } catch {
        /* best-effort */
      }
    },
  });

  function cleanupAndExit(code) {
    try {
      if (heartbeat) clearInterval(heartbeat);
      if (restartTimer) clearTimeout(restartTimer);
      rl?.close?.();
      mic?.stop?.();
      mic?.kill?.();
    } catch {
      /* best-effort */
    }
    exitWhenFlushed(code);
  }

  client.setShutdownHook(({ exitCode }) => cleanupAndExit(exitCode));

  const spawnMic = () => {
    if (mic) {
      try {
        mic.stop?.();
        mic.kill?.();
      } catch {
        /* best-effort */
      }
      mic = null;
    }
    const plan = micPlanFor(config, log);
    if (plan.backend === "error") {
      writeFatal({ code: "mic_unavailable", message: plan.error });
      cleanupAndExit(3);
      return;
    }
    micStartedSeen = false;
    const spawnedAt = Date.now();
    if (plan.backend === "input_file") {
      mic = startInputFile({
        file: config.inputFile,
        log,
        onChunk: (chunk) => client.feedChunk(chunk),
      });
      client.setReady(true, { micBackend: plan.backend });
      return;
    }
    const args = micCaptureArgs({
      device: config.micDevice,
      aec: config.aec,
      stallMs: config.micStallMs,
    });
    mic =
      plan.backend === "custom"
        ? spawn(process.execPath, [plan.binary], {
            stdio: ["ignore", "pipe", "pipe"],
          })
        : spawn(plan.binary, args, { stdio: ["ignore", "pipe", "pipe"] });
    mic.stdout?.on?.("data", (chunk) => client.feedChunk(chunk));
    let stderrBuf = "";
    mic.stderr?.on?.("data", (data) => {
      stderrBuf += data.toString();
      const lines = stderrBuf.split("\n");
      stderrBuf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        log("mic_stderr", { text: trimmed.slice(0, 200) });
        if (trimmed.startsWith("mic-capture: started")) {
          micStartedSeen = true;
          if (trimmed.includes("aec=off") && config.aec) {
            config.aec = false;
          }
          client.setReady(true, { micBackend: plan.backend });
        }
      }
    });
    mic.on?.("error", (err) => log("mic_error", { error: clipError(err) }));
    mic.on?.("exit", (code, signal) => {
      log("mic_exit", {
        code: code ?? null,
        signal: signal ?? null,
        started: micStartedSeen,
      });
      if (client.state().shuttingDown) return;
      const early = !micStartedSeen && Date.now() - spawnedAt < 2500;
      if (early && config.aec && !aecRetried) {
        aecRetried = true;
        log("mic_aec_retry_without", { exit: code ?? signal });
        config.aec = false;
        spawnMic();
        return;
      }
      if (!micStartedSeen) {
        writeFatal({
          code: "mic_unavailable",
          message: `mic-capture exited early (${code ?? signal})`,
        });
        client.shutdown("mic_exit_early", 3);
        return;
      }
      restartTimer = setTimeout(() => {
        if (!client.state().shuttingDown) spawnMic();
      }, 1000);
      restartTimer.unref?.();
    });
  };

  spawnMic();
  if (config.inputFile) {
    // input_file path sets ready immediately above
  } else {
    // ready flips when the mic-capture stderr "started" line arrives
    setTimeout(() => {
      if (!micStartedSeen && !client.state().shuttingDown)
        client.emitListening();
    }, 500).unref?.();
  }

  heartbeat = setInterval(
    () => client.heartbeat(),
    Math.max(2000, config.heartbeatMs),
  );
  heartbeat.unref?.();

  rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => client.handleLine(line));
  rl.on("close", () => client.shutdown("parent_eof", 0));
  process.on("SIGTERM", () => client.shutdown("sigterm", 0));
  process.on("SIGINT", () => client.shutdown("sigint", 0));
  process.on("SIGHUP", () => client.shutdown("sighup", 0));

  log("started", {
    client: "speech-http",
    voice_dir: config.voiceDir,
    aec: config.aec,
    barge_in: config.bargeIn,
    max_input_sec: config.maxInputSec,
  });
}

if (
  process.argv[1] &&
  isAbsolute(process.argv[1]) &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((err) => {
    writeFatal({ code: "speech_http_voice_fatal", message: clipError(err) });
    process.exit(1);
  });
}

export { resolveSpeechHttpVoiceConfig };
