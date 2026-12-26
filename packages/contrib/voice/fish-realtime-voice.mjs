#!/usr/bin/env node
// Full-duplex voice front end for a Braid seat. Mic -> Fish Realtime WebSocket,
// agent audio -> local AudioQueue player, ask_braid tool calls -> parent extension.
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  renameSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { decide as systemOneDecide, loadSystemOneConfig } from "./jev.mjs";
import {
  decideJev,
  decideRule,
  failOpenDecision,
  loadAddresseeConfig,
} from "./addressee.mjs";
import { loadVoiceConfig } from "./config.mjs";
import { createCreditGuard, parseCreditGuardConfig } from "./credit-guard.mjs";
import { claimSingleInstance } from "./instance-guard.mjs";
import { ensureMicCaptureBinary, micCaptureArgs } from "./mic-capture.mjs";
import { createObserver } from "./observe.mjs";
import { createSpeakerId, pcm24kTo16k } from "./speaker-id.mjs";
import { createToolOutputQueue } from "./tool-output-queue.mjs";
import { createTraceRecorder } from "./traces.mjs";
import { createTurnTracker, DEFAULT_VAD, frameDbfs } from "./turn-gate.mjs";
import { createUnknownSpeakers } from "./unknown-speakers.mjs";
import { CAPABILITIES, createVoiceMemory } from "./voice-memory.mjs";

const require = createRequire(import.meta.url);
const WebSocket = require("ws");

const HOME = homedir();
const VOICE_DIR =
  process.env.FISH_VOICE_DIR || join(HOME, ".pi/agent/braid/voice");
const LOG_FILE =
  process.env.FISH_VOICE_LOG || join(VOICE_DIR, "fish-voice.log");
const TRANSCRIPT_FILE =
  process.env.FISH_VOICE_TRANSCRIPT || join(VOICE_DIR, "transcript.jsonl");
const FISH_URL =
  process.env.FISH_VOICE_URL ||
  "wss://api.fish.audio/v1/realtime?model=realtime-1-mini";
const NO_AUDIO = process.env.FISH_VOICE_NO_AUDIO === "1";
const RATE = 24000;
const CHUNK_BYTES = 960; // 20 ms of 24 kHz mono s16le
const MIC_DEVICE = process.env.FISH_VOICE_INPUT || ":0";
const MIC_BACKEND_ENV = String(process.env.FISH_VOICE_MIC_BACKEND ?? "")
  .trim()
  .toLowerCase();
const MIC_BINARY_OVERRIDE = process.env.FISH_VOICE_MIC_BINARY || null;
const MIC_STALL_MS = Math.max(500, envNumber("FISH_VOICE_MIC_STALL_MS", 5000));
const MIC_MAX_RESTARTS = Math.max(
  0,
  Math.round(envNumber("FISH_VOICE_MIC_MAX_RESTARTS", 3)),
);
const IDLE_DISCONNECT_MS = Math.max(
  0,
  envNumber("FISH_VOICE_IDLE_DISCONNECT_MS", 0),
);
const WAKE_CONNECT_TIMEOUT_MS = 60_000;
const WAKE_PREROLL_MAX_BYTES = Math.round(RATE * 2 * 0.6);
const WAKE_AUDIO_MAX_BYTES = RATE * 2 * 3;
const TRANSCRIPT_REPLAY_MS = 6 * 60 * 60 * 1000;
const PID_FILE = join(VOICE_DIR, "fish-realtime-voice.pid");
const PLAYER_BIN = fileURLToPath(new URL("./pcmplay", import.meta.url));
const SPK_MODEL =
  process.env.FISH_VOICE_SPK_MODEL ||
  join(
    VOICE_DIR,
    "models",
    "3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx",
  );
const SPK_ENABLED = process.env.FISH_VOICE_SPK !== "0";
const REPLY_PRIORITY = process.env.FISH_VOICE_REPLY_PRIORITY !== "0";
const TURN_MODE =
  process.env.FISH_VOICE_TURN_MODE === "auto" ? "auto" : "manual";
const MANUAL_TURNS = TURN_MODE === "manual";
const EAGERNESS = process.env.FISH_VOICE_EAGERNESS || "auto";
const INPUT_FILE = process.env.FISH_VOICE_INPUT_FILE || null;
const INPUT_SPEED = envNumber("FISH_VOICE_INPUT_SPEED", 1);
const EXIT_AFTER_TURN = process.env.FISH_VOICE_EXIT_AFTER_TURN === "1";
const THINKING = process.env.FISH_VOICE_THINKING !== "0";
// Controller mode: the parent controller is the only brain. Caller turns
// become one ask IPC each with no Fish persona response, parent replies are
// spoken verbatim, and tools stay off. Non-controller callers leave the env
// unset and keep the original persona, tools and relay phrasing.
const CONTROLLER_MODE = process.env.FISH_VOICE_CONTROLLER_MODE === "1";
const SPK_OVERRIDE = process.env.FISH_VOICE_SPK_OVERRIDE || null;
const VOICE_CONFIG = loadVoiceConfig({ dir: VOICE_DIR });
const CALIBRATION = VOICE_CONFIG.values.calibration === true;
let LANGUAGE = VOICE_CONFIG.values.language;
const VAD = {
  dbfs: envNumber("FISH_VOICE_VAD_DBFS", DEFAULT_VAD.dbfs),
  silenceMs: envNumber("FISH_VOICE_VAD_SILENCE_MS", DEFAULT_VAD.silenceMs),
  minSpeechMs: envNumber(
    "FISH_VOICE_VAD_MIN_SPEECH_MS",
    DEFAULT_VAD.minSpeechMs,
  ),
};

function envNumber(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? value : fallback;
}

const CLIENT_VERSION = (() => {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    return `pi-braid-contrib@${pkg.version ?? "unknown"}`;
  } catch {
    return "pi-braid-contrib@unknown";
  }
})();
const SYSTEMONE = loadSystemOneConfig();
const ADDRESSEE = loadAddresseeConfig({ env: VOICE_CONFIG.env });
// config.json is re-read when its mtime changes, so the addressee switch, arm
// and cue list change on the next turn; the language applies at the next
// connection because it rides on session.update.
let configMtimeMs = null;
function currentAddresseeConfig() {
  try {
    const mtimeMs = statSync(VOICE_CONFIG.path).mtimeMs;
    if (mtimeMs !== configMtimeMs) {
      configMtimeMs = mtimeMs;
      const next = loadVoiceConfig({ dir: VOICE_DIR });
      Object.assign(ADDRESSEE, loadAddresseeConfig({ env: next.env }));
      LANGUAGE = next.values.language;
      if (speakerId) {
        speakerId.setThresholds({
          cosineThreshold: next.values.speakerCosineThreshold,
          marginThreshold: next.values.speakerMarginThreshold,
        });
      }
      log("voice_config_reloaded", {
        addressee: ADDRESSEE.mode,
        arm: ADDRESSEE.arm,
        cues: ADDRESSEE.cues.length,
        language: LANGUAGE,
        speakerCosineThreshold: next.values.speakerCosineThreshold,
        speakerMarginThreshold: next.values.speakerMarginThreshold,
      });
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      log("voice_config_reload_error", {
        error: String(err?.message ?? err).slice(0, 200),
      });
    }
  }
  return ADDRESSEE;
}
const traces = createTraceRecorder({
  dir: join(VOICE_DIR, "traces"),
  enabled: process.env.FISH_VOICE_TRACE !== "off",
});
const observe = createObserver({
  enabled: process.env.FISH_VOICE_UI !== "off",
  port: Number(process.env.FISH_VOICE_UI_PORT || 8791),
  tracesDir: traces.dir,
});
const OBSERVE_STARTED_AT = Date.now();
let connectionState = "connecting";
let lastStateKey = "";

function stateSnapshot() {
  return {
    mode: TURN_MODE,
    connection: connectionState,
    replyHold,
    systemOne: SYSTEMONE.mode,
    version: CLIENT_VERSION,
  };
}

function emitState(force = false) {
  const snapshot = stateSnapshot();
  const key = JSON.stringify(snapshot);
  if (!force && key === lastStateKey) return;
  lastStateKey = key;
  observe.emit("state", snapshot);
}

function logLevel(kind) {
  const k = String(kind);
  if (/error|fatal|fail|refused|unavailable|(^|\s)exit/.test(k)) return "error";
  if (
    /stall|timeout|stale|suppress|ignored|unacknowledged|skipped|reconnect|cleared|dropped|cancelled/.test(
      k,
    )
  )
    return "warn";
  return "info";
}

const SPK_PREROLL_BYTES = RATE * 2 * 0.75; // 750 ms before speech_started
const SPK_MAX_TURN_BYTES = RATE * 2 * 30; // cap one speaker turn sample at 30 s

claimSingleInstance({ pidFile: PID_FILE, log });

try {
  if (statSync(LOG_FILE).size > 2_000_000)
    renameSync(LOG_FILE, `${LOG_FILE}.1`);
} catch {}

function log(kind, data) {
  const line = `${new Date().toISOString()} ${kind}${data === undefined ? "" : " " + JSON.stringify(data)}\n`;
  try {
    appendFileSync(LOG_FILE, line);
  } catch {}
  observe.emit("log", {
    level: logLevel(kind),
    event: kind,
    data:
      data && typeof data === "object"
        ? data
        : data === undefined
          ? {}
          : { value: data },
  });
}

function loadKey() {
  if (process.env.FISH_API_KEY) return process.env.FISH_API_KEY;
  try {
    const z = readFileSync(join(HOME, ".zshenv"), "utf8");
    const m = /^\s*export\s+FISH_API_KEY=(.*)$/m.exec(z);
    if (!m) return null;
    return m[1].trim().replace(/^(['"])(.*)\1$/, "$2");
  } catch {
    return null;
  }
}

const key = loadKey();
if (!key) {
  log("fatal", { message: "FISH_API_KEY not found" });
  process.stderr.write("FISH_API_KEY not found\n");
  process.exit(2);
}

function ipc(message) {
  try {
    process.stdout.write(JSON.stringify(message) + "\n");
  } catch {}
}

const CREDIT_CONFIG = parseCreditGuardConfig(process.env, { wsUrl: FISH_URL });
const creditGuard = createCreditGuard({
  ...CREDIT_CONFIG,
  apiKey: key,
  stateFile: CREDIT_CONFIG.stateFile || join(VOICE_DIR, "credit-guard.json"),
  log,
});
log("credit_guard_config", {
  enabled: creditGuard.enabled,
  bypassed: CREDIT_CONFIG.bypassed,
  min_credit_usd: creditGuard.minCreditUsd,
  max_session_sec: creditGuard.maxSessionSec,
  session_cooldown_sec: creditGuard.sessionCooldownSec,
  daily_max_spend_usd: creditGuard.dailyMaxSpendUsd,
  poll_ms: creditGuard.pollMs,
  recheck_ms: creditGuard.recheckMs,
  fail_limit: creditGuard.failLimit,
  state_file: creditGuard.stateFile ?? null,
});

// ---------------------------------------------------------------------------
// Transcript: the shared memory of the voice link. Every caller turn, every
// spoken reply and every Braid answer is recorded so a reconnect can replay
// the conversation and each ask_braid request carries the recent context.
// ---------------------------------------------------------------------------

function loadTranscript() {
  try {
    const lines = readFileSync(TRANSCRIPT_FILE, "utf8").trim().split("\n");
    const out = [];
    for (const line of lines.slice(-200)) {
      try {
        const entry = JSON.parse(line);
        if (entry && entry.role && typeof entry.text === "string")
          out.push(entry);
      } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

const transcript = loadTranscript();

function recordTranscript(role, text, extra = {}) {
  const entry = {
    at: new Date().toISOString(),
    role,
    text: String(text).slice(0, 4000),
    ...(extra.speaker ? { speaker: extra.speaker } : {}),
    ...(extra.addressee ? { addressee: extra.addressee } : {}),
  };
  transcript.push(entry);
  while (transcript.length > 200) transcript.shift();
  try {
    appendFileSync(TRANSCRIPT_FILE, JSON.stringify(entry) + "\n");
  } catch {}
}

function recentEntries(maxChars, maxAgeMs = TRANSCRIPT_REPLAY_MS) {
  const cutoff = Date.now() - maxAgeMs;
  const out = [];
  let total = 0;
  for (let i = transcript.length - 1; i >= 0; i--) {
    const entry = transcript[i];
    const at = Date.parse(entry.at);
    if (Number.isFinite(at) && at < cutoff) break;
    if (total + entry.text.length > maxChars && out.length > 0) break;
    out.unshift(entry);
    total += entry.text.length;
  }
  return out;
}

function recentTranscriptContext(maxChars = 1200) {
  const label = { caller: "Caller", assistant: "Voice", braid: "Braid" };
  return recentEntries(maxChars)
    .map((entry) => {
      let prefix = label[entry.role] || entry.role;
      const speaker = entry.speaker;
      if (
        entry.role === "caller" &&
        speaker &&
        speaker.personId &&
        speaker.personId !== "unknown"
      ) {
        prefix = `${prefix} (${speaker.name || speaker.personId})`;
      }
      return `${prefix}: ${entry.text}`;
    })
    .join("\n");
}

// ---------------------------------------------------------------------------
// Addressee gate: does the caller's turn speak to the assistant, or to
// someone else in the room? Only `on` changes behaviour; `shadow` logs the
// decision and leaves the ask paths and the audio exactly as they are.
// ---------------------------------------------------------------------------

function priorTranscriptTurn() {
  for (let i = transcript.length - 1; i >= 0; i--) {
    const entry = transcript[i];
    if (
      entry.role !== "caller" &&
      entry.role !== "assistant" &&
      entry.role !== "braid"
    )
      continue;
    const text = String(entry.text ?? "");
    return {
      role: entry.role,
      text: text.slice(0, 400),
      endsQuestion: /[?？]\s*$/.test(text.trim()),
    };
  }
  return null;
}

function addresseeSettled(itemId) {
  return itemId ? (addresseeByItem.get(itemId) ?? null) : null;
}

/** Run an ask-path action now when no gate is on, or once the turn's
 *  addressee decision settles: addressed runs it, not-addressed skips it. */
function whenAddresseeSettled(itemId, onAddressed, onSuppressed) {
  if (ADDRESSEE.mode !== "on" || !itemId) {
    onAddressed?.();
    return;
  }
  const decision = addresseeSettled(itemId);
  if (decision) {
    (decision.addressed ? onAddressed : onSuppressed)?.();
    return;
  }
  const waiting = addresseeWaiting.get(itemId) ?? [];
  waiting.push({ onAddressed, onSuppressed });
  addresseeWaiting.set(itemId, waiting);
}

function settleAddressee(itemId, decision) {
  addresseeByItem.set(itemId, decision);
  const waiting = addresseeWaiting.get(itemId);
  if (!waiting) return;
  addresseeWaiting.delete(itemId);
  for (const pending of waiting) {
    try {
      (decision.addressed ? pending.onAddressed : pending.onSuppressed)?.();
    } catch (err) {
      log("addressee_callback_error", {
        error: String(err?.message ?? err).slice(0, 200),
      });
    }
  }
}

function addresseeDecisionMeta(decision) {
  return {
    mode: ADDRESSEE.mode,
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

/** One decision for the turn. Any failure or timeout fails open: addressed,
 *  so the turn behaves as today. */
async function computeAddresseeDecision({ callerText, priorTurn, speaker }) {
  try {
    currentAddresseeConfig();
    if (ADDRESSEE.arm === "rule") {
      const outcome = decideRule({
        callerText,
        priorTurn,
        cues: ADDRESSEE.cues,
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
      { callerText, priorTurn, speaker },
      {
        url: ADDRESSEE.url,
        model: ADDRESSEE.model,
        key: ADDRESSEE.key,
        timeoutMs: ADDRESSEE.timeoutMs,
        addressedAt: ADDRESSEE.addressedAt,
        suppressBelow: ADDRESSEE.suppressBelow,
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
    const message = String(err?.message ?? err).slice(0, 200);
    log("addressee_fallback", { arm: ADDRESSEE.arm, error: message });
    return failOpenDecision(ADDRESSEE.arm, message);
  }
}

/** Mute the response the same way a barge-in does: suppress its remaining
 *  audio deltas and flush the player. */
function muteResponseForTurn(rid, itemId) {
  if (!rid) return false;
  suppressed.add(rid);
  addresseeSuppressed.add(rid);
  if (activeAudioRid === rid) activeAudioRid = null;
  if (playbackRid === rid) flushPlayer();
  log("addressee_response_suppressed", {
    response_id: rid,
    item_id: itemId ?? null,
  });
  return true;
}

function suppressTurnResponse(itemId) {
  const rid = turnResponseByItem.get(itemId) ?? null;
  if (rid) return muteResponseForTurn(rid, itemId);
  log("addressee_suppress_pending", { item_id: itemId });
  return false;
}

function responseTurnItem(responseId) {
  return responseId ? (turnItemByResponse.get(responseId) ?? null) : null;
}

const voiceMemory = (() => {
  try {
    return createVoiceMemory(VOICE_DIR);
  } catch (err) {
    log("voice_memory_unavailable", { error: String(err?.message ?? err) });
    return null;
  }
})();
const unknownSpeakers = createUnknownSpeakers({ dir: VOICE_DIR });

let speakerId = null;
const speakerNames = new Map();
let speakerStatus = { available: false, reason: "not_initialized" };

function initSpeakerId() {
  if (!SPK_ENABLED) {
    speakerStatus = { available: false, reason: "disabled" };
    log("speaker_id_unavailable", { reason: "disabled" });
    return null;
  }
  if (!existsSync(SPK_MODEL)) {
    speakerStatus = { available: false, reason: "model_missing" };
    log("speaker_id_unavailable", {
      reason: "model_missing",
      model: SPK_MODEL,
    });
    return null;
  }
  let sherpa = null;
  try {
    const voiceRequire = createRequire(join(VOICE_DIR, "package.json"));
    sherpa = voiceRequire("sherpa-onnx-node");
  } catch {
    try {
      sherpa = require("sherpa-onnx-node");
    } catch (err) {
      speakerStatus = { available: false, reason: "sherpa_missing" };
      log("speaker_id_unavailable", {
        reason: "sherpa_missing",
        error: String(err?.message ?? err),
      });
      return null;
    }
  }
  try {
    const active = createSpeakerId({
      sherpa,
      model: SPK_MODEL,
      threads: Number(process.env.FISH_VOICE_SPK_THREADS) || 2,
      cosineThreshold: VOICE_CONFIG.values.speakerCosineThreshold,
      marginThreshold: VOICE_CONFIG.values.speakerMarginThreshold,
      minDurationSec: Math.max(
        0.3,
        envNumber("FISH_VOICE_SPK_MIN_DURATION_SEC", 1.5),
      ),
    });
    const people = voiceMemory ? voiceMemory.people() : {};
    const loaded = active.loadCentroids(people);
    for (const [id, person] of Object.entries(people)) {
      speakerNames.set(id, person.name || id);
    }
    speakerId = active;
    speakerStatus = { available: true, reason: null };
    log("speaker_id_ready", {
      load_ms: active.loadMs,
      dim: active.dim,
      people: loaded,
      model: SPK_MODEL,
      thresholds: active.thresholds,
    });
    return active;
  } catch (err) {
    speakerStatus = { available: false, reason: "init_failed" };
    log("speaker_id_unavailable", {
      reason: "init_failed",
      error: String(err?.message ?? err),
    });
    return null;
  }
}

function refreshSpeakerCentroids() {
  const people = voiceMemory ? voiceMemory.people() : {};
  for (const [id, person] of Object.entries(people)) {
    speakerNames.set(id, person.name || id);
  }
  if (speakerId) speakerId.loadCentroids(people);
}

let preRoll = Buffer.alloc(0);
let turnPcm = null;
let capturingTurn = false;
let currentSpeaker = null;
let pendingCommitSpeaker = null;
const speakerByItem = new Map();
let replyHold = false;
let replyHoldTimer = null;
let followupResponsePending = false;
let lastFollowupSpoken = false;
let uncommittedBytes = 0;
let appendedBytes = 0;
let heartbeatAppendedBytes = 0;
let awaitingCommitResponse = false;
let turnCommitted = false;
let lastTurnEventAt = Date.now();
let stallLogged = false;
const pendingSystemItems = [];
const relayItemIds = [];
const seenSystemItems = new Set();
const addresseeByItem = new Map();
const addresseeWaiting = new Map();
const turnResponseByItem = new Map();
const turnItemByResponse = new Map();
const addresseeSuppressed = new Set();
let pendingTurnItemId = null;
let currentTraceId = null;
let currentTurnSpanId = null;
let currentTurnT0 = 0;
let currentTurnOpen = false;
const rootSpanByTrace = new Map();
const traceByItem = new Map();
const traceByResponse = new Map();
const responseT0 = new Map();
const responseFirstTokenAt = new Map();
const askSpanById = new Map();
const noticeCountByAsk = new Map();
let playbackSpan = null;

function setBounded(map, key, value, cap = 500) {
  if (!key) return;
  map.set(key, value);
  if (map.size > cap) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

function beginTurnTrace(at = Date.now()) {
  currentTraceId = traces.newTraceId(at);
  currentTurnSpanId = traces.newSpanId();
  currentTurnT0 = at;
  currentTurnOpen = true;
  setBounded(rootSpanByTrace, currentTraceId, currentTurnSpanId, 1000);
}

function closeTurnTrace({ speechMs = 0, now = Date.now() } = {}) {
  if (!currentTurnSpanId) return;
  traces.write({
    traceId: currentTraceId,
    spanId: currentTurnSpanId,
    parent: null,
    name: "turn",
    t0: currentTurnT0,
    t1: now,
    attrs: {
      vad_open: currentTurnT0,
      vad_close: now,
      speech_ms: speechMs,
    },
  });
  currentTurnSpanId = null;
  currentTurnOpen = false;
}

function recordTraceSpan(traceId, name, options = {}) {
  if (!traceId) return null;
  const root = rootSpanByTrace.get(traceId) ?? null;
  const start = options.t0 ?? Date.now();
  const end = options.t1 ?? start;
  return traces.write({
    traceId,
    spanId: options.spanId ?? traces.newSpanId(),
    parent: options.parent !== undefined ? options.parent : (root ?? null),
    name,
    t0: start,
    t1: end,
    attrs: options.attrs ?? {},
  });
}

function traceForItem(itemId) {
  if (itemId && traceByItem.has(itemId)) return traceByItem.get(itemId);
  return currentTraceId;
}

function markFirstTokenTrace(rid, at = Date.now()) {
  if (!rid) return;
  if (responseT0.has(rid) && !responseFirstTokenAt.has(rid)) {
    responseFirstTokenAt.set(rid, at);
  }
}

function startPlaybackTrace(rid, at = Date.now()) {
  const traceId = (rid && traceByResponse.get(rid)) || currentTraceId;
  if (!traceId) return;
  if (playbackSpan) endPlaybackTrace(playbackSpan.responseId, at);
  playbackSpan = {
    traceId,
    responseId: rid ?? null,
    t0: at,
  };
}

function endPlaybackTrace(rid = null, at = Date.now()) {
  if (!playbackSpan) return;
  const span = playbackSpan;
  playbackSpan = null;
  recordTraceSpan(span.traceId, "playback", {
    t0: span.t0,
    t1: at,
    attrs: {
      start: span.t0,
      stop: at,
      response_id: span.responseId ?? rid ?? null,
    },
  });
}

function recordAskTrace({
  traceId,
  id,
  path,
  requestChars,
  contextChars,
  at = Date.now(),
}) {
  const spanId = traces.newSpanId();
  if (traceId) {
    recordTraceSpan(traceId, "ask", {
      spanId,
      parent: rootSpanByTrace.get(traceId) ?? null,
      t0: at,
      t1: at,
      attrs: {
        path,
        id,
        request_chars: requestChars,
        context_chars: contextChars,
      },
    });
  }
  setBounded(askSpanById, id, {
    traceId: traceId ?? null,
    spanId: traceId ? spanId : null,
    at,
  });
  return spanId;
}

function recordAddresseeTrace(traceId, decision, t0, t1) {
  if (!traceId || !decision) return null;
  const attrs = {
    mode: ADDRESSEE.mode,
    arm: decision.arm ?? ADDRESSEE.arm,
    decision: decision.action ?? (decision.addressed ? "address" : "suppress"),
    latency_ms: decision.latencyMs ?? Math.max(0, t1 - t0),
  };
  if (typeof decision.p === "number" && Number.isFinite(decision.p))
    attrs.p = Number(decision.p.toFixed(3));
  if (decision.action === "fail_open") {
    attrs.fail_open_reason = decision.error ?? decision.reason ?? "error";
  }
  return recordTraceSpan(traceId, "addressee", {
    t0,
    t1,
    attrs,
  });
}

function noteUnknownSpeaker(speaker, speechMs, reason) {
  if (!speaker || speaker.personId !== "unknown") return;
  const embedding = speaker.embedding;
  const quality = speaker.quality ?? {};
  if (!embedding || quality.reason === "too_quiet") return;
  if (!(typeof quality.durSec === "number" && quality.durSec >= 0.5)) return;
  let result = null;
  try {
    result = unknownSpeakers.observe({
      embedding,
      at: new Date().toISOString(),
      speechMs,
      bestScore: speaker.bestScore ?? speaker.confidence ?? null,
      durSec: quality.durSec,
      rmsDb: quality.rmsDb ?? null,
    });
  } catch (err) {
    log("unknown_speaker_error", {
      error: String(err?.message ?? err).slice(0, 200),
    });
    return;
  }
  if (!result || !result.candidate) {
    log("unknown_voice_observed", {
      speech_ms: speechMs ?? null,
      dur_sec: quality.durSec,
      best_score: speaker.bestScore ?? null,
      reason: reason ?? null,
    });
    return;
  }
  if (!result.becameCandidate && !result.grew) return;
  observe.emit("speaker_candidate", result.candidate);
  log("speaker_candidate", result.candidate);
  publishSpeakerCandidates();
}

function publishSpeakerCandidates() {
  ipc({
    type: "speaker_candidates",
    candidates: unknownSpeakers.candidates(),
  });
}

function captureTurnChunk(chunk) {
  if (!speakerId) return;
  if ((ECHO_GATE && Date.now() < playbackMuteUntil) || replyHold) return;
  preRoll = preRoll.length ? Buffer.concat([preRoll, chunk]) : chunk;
  if (preRoll.length > SPK_PREROLL_BYTES) {
    preRoll = preRoll.subarray(preRoll.length - SPK_PREROLL_BYTES);
  }
  if (capturingTurn && turnPcm) {
    if (turnPcm.length < SPK_MAX_TURN_BYTES) {
      turnPcm = Buffer.concat([turnPcm, chunk]);
    }
  }
}

function startTurnCapture() {
  if (!speakerId) return;
  capturingTurn = true;
  turnPcm = Buffer.from(preRoll);
  preRoll = Buffer.alloc(0);
}

function finishTurnCapture() {
  if (!capturingTurn) return;
  capturingTurn = false;
  const pcm = turnPcm;
  turnPcm = null;
  if (!speakerId || !pcm || pcm.length < 2) return;
  let result;
  try {
    const samples = pcm24kTo16k(pcm);
    result = speakerId.resolve({ samples, sampleRate: 16000 });
  } catch (err) {
    result = {
      personId: "unknown",
      confidence: null,
      margin: null,
      quality: {
        durSec: 0,
        rmsDb: null,
        gateOk: false,
        reason: "speaker_error",
      },
    };
    log("speaker_error", { error: String(err?.message ?? err) });
  }
  const matched = result.personId && result.personId !== "unknown";
  currentSpeaker = attachEmbedding(
    {
      personId: matched ? result.personId : "unknown",
      name: matched
        ? speakerNames.get(result.personId) || result.personId
        : null,
      confidence: result.confidence ?? null,
      margin: result.margin ?? null,
      bestScore: result.bestScore ?? null,
      secondScore: result.secondScore ?? null,
      quality: result.quality ?? null,
    },
    result.embedding,
  );
  pendingCommitSpeaker = currentSpeaker;
  log("speaker_decision", {
    personId: currentSpeaker.personId,
    name: currentSpeaker.name,
    confidence: currentSpeaker.confidence,
    margin: currentSpeaker.margin,
    quality: currentSpeaker.quality,
  });
  logCalibration({
    speechMs: null,
    speaker: currentSpeaker,
    decision: null,
    reason: currentSpeaker.quality?.reason ?? null,
    personId: currentSpeaker.personId,
  });
  observe.emit("speaker", {
    personId: currentSpeaker.personId ?? null,
    name: currentSpeaker.name ?? null,
    confidence: currentSpeaker.confidence ?? null,
    margin: currentSpeaker.margin ?? null,
    gateOk: currentSpeaker.quality?.gateOk ?? false,
    reason: currentSpeaker.quality?.reason ?? "unknown",
  });
}

function beginReplyHold(id) {
  if (!REPLY_PRIORITY) return;
  if (replyHoldTimer) clearTimeout(replyHoldTimer);
  replyHold = true;
  followupResponsePending = false;
  const preempted = callerSpeaking;
  if (callerSpeaking) callerSpeaking = false;
  capturingTurn = false;
  turnPcm = null;
  preRoll = Buffer.alloc(0);
  currentSpeaker = null;
  log("reply_priority_hold", { id, caller_speech_preempted: preempted });
  emitState();
  replyHoldTimer = setTimeout(() => {
    replyHoldTimer = null;
    if (!replyHold) return;
    replyHold = false;
    log("reply_priority_timeout", { id });
    emitState();
  }, 30000);
  replyHoldTimer.unref?.();
}

function scheduleReplyRelease() {
  if (!REPLY_PRIORITY || !replyHold) return;
  if (replyHoldTimer) clearTimeout(replyHoldTimer);
  const waitMs = Math.max(0, playbackMuteUntil - Date.now()) + ECHO_TAIL_MS;
  replyHoldTimer = setTimeout(() => {
    replyHoldTimer = null;
    if (!replyHold) return;
    replyHold = false;
    preRoll = Buffer.alloc(0);
    log("reply_priority_release", { waited_ms: waitMs });
    emitState();
    flushFollowups();
  }, waitMs);
  replyHoldTimer.unref?.();
}

let ws = null;
let mic = null;
let micBackend = null;
let micStartedAt = null;
let lastMicChunkAt = null;
let micBytesTotal = 0;
let heartbeatMicBytes = 0;
let micFailurePending = false;
let micRestartCount = 0;
let micWatchdogTimer = null;
let idleGuardTimer = null;
let listeningReportTimer = null;
let lastListeningReportKey = null;
let lastListeningReportAt = 0;
let idleDisconnected = false;
let blockedReason = null;
let blockedUntil = 0;
let blockedTimer = null;
let resumeInFlight = false;
let lastResumeAttemptAt = 0;
let creditPollTimer = null;
let creditPollInFlight = false;
let maxSessionTimer = null;
let maxSessionGraceTimer = null;
let sessionCapReached = false;
let connectPending = false;
const MAX_SESSION_GRACE_MS = 5000;
let wakeConnecting = false;
let wakeStartedAt = null;
let wakeAudioChunks = [];
let wakeAudioBytes = 0;
let lastSessionActivityAt = Date.now();
let player = null;
let sessionReady = false;
let shuttingDown = false;
let responseActive = false;
let awaitingFollowup = false;
let callerSpeaking = false;
let activeAudioRid = null;
let reconnectAttempt = 0;
let reconnectTimer = null;
let replayedForConnection = false;
let followupRetryTimer = null;
let lastPongAt = 0;
let pingTimer = null;
const suppressed = new Set();
const assistantTranscripts = new Map();
const followups = [];
// Items handed out of `followups` (in `pendingSystemItems` or
// `pendingFollowup`) and not yet confirmed spoken by a completed follow-up
// response. Kept as {id, kind, text} so a socket close, reconnect, block or
// idle wake can put them back into `followups` instead of dropping them.
const inflightFollowupItems = [];
const controllerAskedItems = new Set();
// Proactive parent messages (`say`) wait in the same followup queue as
// answers; the count per queue is bounded so a burst cannot grow unbounded.
const MAX_SAY_QUEUE = envNumber("FISH_VOICE_SAY_QUEUE", 8);
let saySequence = 0;
const pendingAskIds = new Set();
const askSentAt = new Map();
const relayItemMeta = new Map();
let lastCaller = null;
let askedForItemId = null;
let pendingPromiseCheck = null;
// The ask_braid tool result is held until Braid's answer arrives, so the
// answer rides the continuation of the model's own tool call instead of a
// second checking line. A status notice or the hold timeout releases it.
const heldAskCalls = new Map();
// Longer than the plugin's first progress notice (12 s), so the notice
// releases the held tool result with a clean notice reason before the bare
// timeout can fire; the timeout is the fallback when no notice arrives.
const ASK_TOOL_HOLD_MS = envNumber("FISH_VOICE_ASK_HOLD_MS", 15000);
// A released tool result's continuation answers well within this window; a
// response created later is not that continuation.
const HELD_RELAY_WINDOW_MS = 30000;
// A caller turn committed while an ask_braid tool result is still held: Fish
// does not start a reply while that tool result is pending, so the turn's
// response.create waits until the release continuation has finished.
let deferredTurnItemId = null;
let deferredTurnTimer = null;
const ASK_TOOL_STILL_WORKING =
  "Braid is still working on the answer; the final answer will arrive in a follow-up message. Tell the caller briefly, in their language, that the answer is not ready yet and will follow shortly. Do not promise to check again, do not call any tool, and do not invent details.";
let pendingFollowup = null;
let relayItemsAwaitingAdd = 0;
let relayItemTimer = null;
const RELAY_ITEM_GRACE_MS = 1500;
// A held ask_braid tool result was released with Braid's answer: the response
// the server starts for that tool result (the continuation) is the one that
// relays the answer. The mark is the release time rather than a slot for the
// next response.created, because a server filler response can be delivered
// after the release; the continuation is recognized at its response.done as a
// response created at or after the release whose usage is not all zero.
let heldRelayReleasedAt = 0;
// The caller turn an answer belongs to: while it is the latest turn, a
// promise spoken afterwards is a relay, not a promise without a call.
const askItemById = new Map();
let answeredItemId = null;
let playbackRid = null;
let lastSpeechAt = 0;
let lastTurnSpeechMs = 0;
const PROMISE_RE =
  /(спрош|спрос|спрашив|уточн|провер|отправл|сделаю запрос|сделать запрос|запрос отправлен|жду ответ|узнаю|попрош|ask_braid|ask braid)/i;
let micBuffer = Buffer.alloc(0);
let playbackMuteUntil = 0;
const ECHO_TAIL_MS = 350;
const ECHO_GATE = process.env.FISH_VOICE_ECHO_GATE !== "0";
let micWindow = { start: Date.now(), bytes: 0, sumSq: 0, samples: 0 };

function sendJson(obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(obj));
    return true;
  } catch {
    return false;
  }
}

function startPlayer() {
  if (NO_AUDIO || INPUT_FILE) return null;
  if (player && player.exitCode === null && !player.killed) return player;
  player = spawn(PLAYER_BIN, ["1.0"], { stdio: ["pipe", "ignore", "pipe"] });
  player.stderr.on("data", (d) =>
    log("player stderr", d.toString().trim().slice(0, 200)),
  );
  player.stdin.on("error", () => {});
  player.on("exit", (code, signal) => {
    log("player exit", { code, signal, shuttingDown });
    player = null;
    if (shuttingDown) {
      maybeExitAfterShutdown();
      return;
    }
    setTimeout(() => {
      if (!shuttingDown) startPlayer();
    }, 100);
  });
  return player;
}

function flushPlayer() {
  playbackMuteUntil = 0;
  if (playbackRid) {
    observe.emit("playback", { state: "end", id: playbackRid });
    endPlaybackTrace(playbackRid);
    playbackRid = null;
  }
  if (player && player.exitCode === null) {
    try {
      process.kill(player.pid, "SIGUSR1");
    } catch (err) {
      log("flush failed", { message: String(err) });
    }
  }
}

function trackMic(chunk) {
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
  const elapsed = Date.now() - micWindow.start;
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
    micWindow = { start: Date.now(), bytes: 0, sumSq: 0, samples: 0 };
  }
}

function sendInput(chunk) {
  micBuffer = micBuffer.length ? Buffer.concat([micBuffer, chunk]) : chunk;
  while (micBuffer.length >= CHUNK_BYTES) {
    const piece = micBuffer.subarray(0, CHUNK_BYTES);
    micBuffer = micBuffer.subarray(CHUNK_BYTES);
    const sent = sendJson({
      type: "input_audio_buffer.append",
      audio: piece.toString("base64"),
    });
    if (sent) {
      appendedBytes += piece.length;
      uncommittedBytes += piece.length;
    }
  }
}

/** In automatic mode the model alone ends a turn; record when speech-level
 *  audio keeps flowing with no turn event, which is the stall the owner hears. */
function noteSpeechLevel(chunk) {
  if (MANUAL_TURNS) return;
  if (frameDbfs(chunk) < -35) {
    stallLogged = false;
    return;
  }
  const since = Date.now() - lastTurnEventAt;
  if (since < 8000 || stallLogged) return;
  stallLogged = true;
  log("vad_stall", {
    since_turn_event_ms: since,
    appended_bytes: appendedBytes,
  });
}

function emitAudio(chunk) {
  let rms = 0;
  const n = Math.floor(chunk.length / 2);
  if (n > 0) {
    let acc = 0;
    for (let i = 0; i < n; i++) {
      const v = chunk.readInt16LE(i * 2);
      acc += v * v;
    }
    rms = Math.sqrt(acc / n);
  }
  const speech = frameDbfs(chunk) >= VAD.dbfs;
  const now = Date.now();
  if (speech) lastSpeechAt = now;
  observe.emit("audio", {
    level: Math.round(Math.min(1, Math.max(0, rms / 32768)) * 1000) / 1000,
    speech,
    silenceMs: speech
      ? 0
      : lastSpeechAt
        ? now - lastSpeechAt
        : now - OBSERVE_STARTED_AT,
  });
}

/** Input audio is accepted only once the handshake has completed. The input-file
 *  feeder paces on the same condition: pacing from process start spends the
 *  file's leading silence and first phrase on the handshake and the caller's
 *  first words are skipped. */
function sessionAcceptsInput() {
  return Boolean(
    sessionReady && !shuttingDown && ws && ws.readyState === WebSocket.OPEN,
  );
}

function noteSessionActivity() {
  lastSessionActivityAt = Date.now();
}

function currentMicListening() {
  if (shuttingDown || NO_AUDIO || lastMicChunkAt === null) return false;
  return Date.now() - lastMicChunkAt <= Math.max(1500, MIC_STALL_MS + 500);
}

function emitListeningState({ force = false, reason = null } = {}) {
  const listening = currentMicListening();
  const connection =
    idleDisconnected || blockedReason ? "idle" : connectionState;
  const effectiveReason = listening
    ? (blockedReason ?? null)
    : (reason ??
      (micFailurePending
        ? "mic_restart"
        : blockedReason
          ? blockedReason
          : idleDisconnected
            ? "idle_sleep"
            : lastMicChunkAt === null
              ? "mic_starting"
              : "mic_stale"));
  const nowMs = Date.now();
  const key = `${listening}|${connection}|${effectiveReason ?? ""}`;
  if (
    !force &&
    key === lastListeningReportKey &&
    nowMs - lastListeningReportAt < 5000
  ) {
    return;
  }
  lastListeningReportKey = key;
  lastListeningReportAt = nowMs;
  ipc({
    type: "listening",
    listening,
    connection,
    reason: effectiveReason,
    micBackend: micBackend ?? null,
    micAgeMs: lastMicChunkAt === null ? null : nowMs - lastMicChunkAt,
    at: new Date(nowMs).toISOString(),
  });
}

function onMicChunk(chunk) {
  lastMicChunkAt = Date.now();
  micBytesTotal += chunk.length;
  trackMic(chunk);
  emitAudio(chunk);
  emitListeningState();

  if (blockedReason) {
    bufferWakeAudio(chunk);
    for (const event of wakeTracker.push(chunk)) {
      if (event.type === "turn_start") {
        onSpeechWhileBlocked();
        break;
      }
    }
    return;
  }
  if (idleDisconnected || (wakeConnecting && !sessionReady)) {
    bufferWakeAudio(chunk);
    if (idleDisconnected) {
      for (const event of wakeTracker.push(chunk)) {
        if (event.type === "turn_start") {
          wakeFromIdle("local_speech");
          break;
        }
      }
    }
    return;
  }
  feedSessionAudio(chunk);
}

function bufferWakeAudio(chunk) {
  const cap = idleDisconnected ? WAKE_PREROLL_MAX_BYTES : WAKE_AUDIO_MAX_BYTES;
  wakeAudioChunks.push(Buffer.from(chunk));
  wakeAudioBytes += chunk.length;
  while (wakeAudioBytes > cap && wakeAudioChunks.length > 0) {
    const dropped = wakeAudioChunks.shift();
    wakeAudioBytes -= dropped.length;
  }
}

function feedSessionAudio(chunk) {
  if (sessionCapReached) return;
  const ready = sessionAcceptsInput();
  const gated = (ECHO_GATE && Date.now() < playbackMuteUntil) || replyHold;
  if (MANUAL_TURNS) {
    if (!ready || replyHold) turnTracker.drop();
    else for (const event of turnTracker.push(chunk)) handleTurnEvent(event);
  } else {
    captureTurnChunk(chunk);
  }
  if (!ready) {
    if (micBuffer.length) micBuffer = Buffer.alloc(0);
    return;
  }
  if (gated) {
    // Silence, not a gap: the model listens continuously, and dropping the
    // stream while the agent's own audio plays is not the same as silence.
    sendInput(Buffer.alloc(chunk.length));
    return;
  }
  sendInput(chunk);
  noteSpeechLevel(chunk);
}

function startInputFile() {
  const pcm = readFileSync(INPUT_FILE);
  const launched = Date.now();
  let started = null;
  let pausedAt = null;
  let offset = 0;
  const tick = () => {
    if (shuttingDown) return;
    if (!sessionAcceptsInput()) {
      // Hold the clock, not the bytes: a not-ready gap must not spend the file.
      if (started !== null && pausedAt === null) pausedAt = Date.now();
      return;
    }
    const now = Date.now();
    if (started === null) {
      started = now;
      log("input_file_pacing", { waited_ms: now - launched });
    } else if (pausedAt !== null) {
      // Resume from the same byte at 1x with no burst across the gap.
      started += now - pausedAt;
      pausedAt = null;
    }
    const due = Math.floor(((now - started) / 1000) * RATE * 2 * INPUT_SPEED);
    while (offset < due) {
      const piece =
        offset < pcm.length
          ? pcm.subarray(offset, Math.min(pcm.length, offset + CHUNK_BYTES))
          : Buffer.alloc(CHUNK_BYTES);
      offset += piece.length;
      onMicChunk(piece);
      if (shuttingDown) return;
    }
  };
  setInterval(tick, 10);
  log("input_file_started", { bytes: pcm.length, speed: INPUT_SPEED });
}

let cachedMicPlan = null;
function micCapturePlan() {
  if (cachedMicPlan) return cachedMicPlan;
  if (MIC_BINARY_OVERRIDE) {
    cachedMicPlan = { backend: "custom", binary: MIC_BINARY_OVERRIDE };
    return cachedMicPlan;
  }
  if (
    MIC_BACKEND_ENV !== "ffmpeg" &&
    process.platform === "darwin" &&
    (MIC_BACKEND_ENV === "" || MIC_BACKEND_ENV === "coreaudio")
  ) {
    try {
      const { binary } = ensureMicCaptureBinary({
        cacheDir: join(VOICE_DIR, "cache"),
      });
      cachedMicPlan = { backend: "coreaudio", binary };
      return cachedMicPlan;
    } catch (err) {
      log("mic_backend_fallback", {
        from: "coreaudio",
        to: "ffmpeg",
        error: String(err?.message ?? err).slice(0, 200),
      });
    }
  }
  cachedMicPlan = { backend: "ffmpeg", binary: null };
  return cachedMicPlan;
}

function handleMicFailure(kind, detail = null) {
  if (shuttingDown || micFailurePending) return;
  micFailurePending = true;
  const attempt = micRestartCount + 1;
  micRestartCount = attempt;
  log("mic_failure", {
    kind,
    detail,
    attempt,
    maxRestarts: MIC_MAX_RESTARTS,
  });
  emitListeningState({ force: true, reason: kind });
  if (attempt > MIC_MAX_RESTARTS) {
    const message = `microphone capture failed repeatedly (${kind}); restart budget exhausted`;
    ipc({ type: "fatal", message: message.slice(0, 200) });
    shutdown("mic_stalled", 4);
    return;
  }
  try {
    const old = mic;
    mic = null;
    if (old && old.exitCode === null && old.signalCode === null) {
      old.kill("SIGKILL");
    }
  } catch {}
  startMic();
}

function checkMicWatchdog() {
  if (shuttingDown || NO_AUDIO || INPUT_FILE || micFailurePending) return;
  if (!mic || mic.exitCode !== null || mic.signalCode !== null) return;
  if (
    micRestartCount > 0 &&
    micStartedAt !== null &&
    Date.now() - micStartedAt > 30_000 &&
    currentMicListening()
  ) {
    micRestartCount = 0;
  }
  const base = lastMicChunkAt ?? micStartedAt ?? Date.now();
  const silentMs = Date.now() - base;
  if (silentMs > MIC_STALL_MS) {
    handleMicFailure("mic_stall", `no pcm bytes for ${silentMs}ms`);
  }
}

function startMic() {
  if (NO_AUDIO || INPUT_FILE || shuttingDown) return;
  if (mic && mic.exitCode === null && mic.signalCode === null) return;
  const plan = micCapturePlan();
  const backend = plan.backend;
  const args =
    backend === "custom"
      ? []
      : backend === "coreaudio"
        ? micCaptureArgs({ device: MIC_DEVICE })
        : [
            "-hide_banner",
            "-nostdin",
            "-loglevel",
            "error",
            "-f",
            "avfoundation",
            "-i",
            MIC_DEVICE,
            "-ar",
            String(RATE),
            "-ac",
            "1",
            "-f",
            "s16le",
            "-acodec",
            "pcm_s16le",
            "pipe:1",
          ];
  const spawnTarget =
    backend === "custom"
      ? process.execPath
      : backend === "ffmpeg"
        ? "ffmpeg"
        : plan.binary;
  const spawnArgs = backend === "custom" ? [plan.binary] : args;
  const proc = spawn(spawnTarget, spawnArgs, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  mic = proc;
  micBackend = backend;
  micStartedAt = Date.now();
  lastMicChunkAt = null;
  micFailurePending = false;
  log("mic_started", {
    backend,
    pid: proc.pid ?? null,
    device: backend === "custom" ? "custom" : MIC_DEVICE,
  });
  emitListeningState({ force: true });
  proc.stderr.on("data", (d) => {
    const text = d.toString().trim();
    if (text && !/AVCaptureDeviceType|NSCamera/.test(text))
      log("mic stderr", text.slice(0, 300));
  });
  proc.stdout.on("data", onMicChunk);
  proc.on("error", (err) => {
    log("mic error", { message: String(err) });
    if (mic !== null && mic !== proc) return;
    handleMicFailure(
      "mic_spawn_error",
      String(err?.message ?? err).slice(0, 160),
    );
  });
  proc.on("exit", (code, signal) => {
    log("mic exit", { code, signal, shuttingDown });
    if (mic !== null && mic !== proc) return;
    if (mic === proc) mic = null;
    if (shuttingDown) {
      maybeExitAfterShutdown();
      return;
    }
    handleMicFailure("mic_exit", `${code ?? signal ?? "unknown"}`);
  });
}

const toolOutputs = createToolOutputQueue({ send: sendJson, log });

function sendToolOutput(callId, output) {
  const reason =
    ws && ws.readyState === WebSocket.OPEN ? "send_failed" : "socket_not_open";
  return toolOutputs.enqueue(callId, output, reason);
}

function replayTranscript() {
  const entries = recentEntries(2500).filter(
    (entry) => entry.role === "caller" || entry.role === "assistant",
  );
  for (const entry of entries) {
    sendJson({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: entry.role === "caller" ? "user" : "assistant",
        content: [{ type: "text", text: entry.text }],
      },
    });
  }
  if (entries.length) log("transcript_replayed", { count: entries.length });
}

function speakerPayload(itemId = null) {
  if (itemId) {
    const bound = speakerByItem.get(itemId);
    if (bound) return bound;
  }
  if (speakerId) {
    if (!itemId && currentSpeaker) return currentSpeaker;
    return {
      personId: "unknown",
      name: null,
      confidence: null,
      margin: null,
      quality: {
        durSec: 0,
        rmsDb: null,
        gateOk: false,
        reason: itemId ? "unbound_turn" : "no_turn_audio",
      },
    };
  }
  return {
    personId: "unknown",
    name: null,
    confidence: null,
    margin: null,
    quality: {
      durSec: 0,
      rmsDb: null,
      gateOk: false,
      reason: `speaker_unavailable_${speakerStatus.reason ?? "unknown"}`,
    },
  };
}

function bindSpeakerToItem(itemId, speaker) {
  if (!itemId || !speaker) return;
  speakerByItem.set(itemId, speaker);
  while (speakerByItem.size > 200) {
    const oldest = speakerByItem.keys().next().value;
    speakerByItem.delete(oldest);
  }
}

function logCalibration({ speechMs, speaker, decision, reason, personId }) {
  if (!CALIBRATION) return;
  log("speaker_calibration", {
    ...(speechMs === null || speechMs === undefined
      ? { speechMs: null }
      : { speechMs }),
    bestScore: speaker?.bestScore ?? speaker?.confidence ?? null,
    secondScore: speaker?.secondScore ?? null,
    margin: speaker?.margin ?? null,
    durSec: speaker?.quality?.durSec ?? null,
    rmsDb: speaker?.quality?.rmsDb ?? null,
    decision: decision ?? null,
    reason: reason ?? null,
    personId: personId ?? speaker?.personId ?? "unknown",
  });
}

function attachEmbedding(target, embedding) {
  if (embedding && typeof embedding.length === "number") {
    Object.defineProperty(target, "embedding", {
      value: embedding,
      enumerable: false,
      configurable: true,
    });
  }
  return target;
}

function speakerFromResult(result) {
  const matched = result.personId && result.personId !== "unknown";
  return attachEmbedding(
    {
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
    },
    result.embedding,
  );
}

function resolveTurnSpeaker(pcm) {
  if (SPK_OVERRIDE) {
    const owner = SPK_OVERRIDE === "owner";
    return {
      bestPerson: owner ? "owner" : null,
      personId: owner ? "owner" : "unknown",
      name: owner ? speakerNames.get("owner") || "owner" : null,
      confidence: owner ? 0.99 : 0.1,
      margin: owner ? 0.98 : 0.02,
      bestScore: owner ? 0.99 : 0.1,
      secondScore: null,
      quality: {
        durSec: +(pcm.length / 2 / RATE).toFixed(2),
        rmsDb: null,
        gateOk: true,
        reason: null,
      },
    };
  }
  if (!speakerId) return null;
  try {
    return speakerFromResult(
      speakerId.resolve({ samples: pcm24kTo16k(pcm), sampleRate: 16000 }),
    );
  } catch (err) {
    log("speaker_error", { error: String(err?.message ?? err) });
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

const turnTracker = createTurnTracker({
  vad: VAD,
  resolveSpeaker: resolveTurnSpeaker,
  canCommit: (personId) =>
    voiceMemory
      ? voiceMemory.can(personId, "read_status")
      : personId === "owner",
});

const wakeTracker = createTurnTracker({
  vad: { ...VAD, startFrames: 5 },
});

function handleTurnEvent(event) {
  if (event.type === "turn_start") {
    callerSpeaking = true;
    currentSpeaker = null;
    lastTurnEventAt = Date.now();
    beginTurnTrace(lastTurnEventAt);
    log("turn_start", { mode: TURN_MODE });
    observe.emit("turn", { phase: "open", speechMs: 0 });
    return;
  }
  callerSpeaking = false;
  const eventAt = Date.now();
  lastTurnEventAt = eventAt;
  const speaker = event.speaker ?? null;
  lastTurnSpeechMs = event.speechMs ?? 0;
  if (speaker) {
    log("speaker_decision", {
      personId: speaker.personId ?? "unknown",
      name: speaker.name ?? null,
      confidence: speaker.confidence ?? null,
      margin: speaker.margin ?? null,
      quality: speaker.quality ?? null,
    });
    recordTraceSpan(currentTraceId, "speaker", {
      t0: eventAt,
      t1: eventAt,
      attrs: {
        bestScore: speaker.bestScore ?? null,
        secondScore: speaker.secondScore ?? null,
        margin: speaker.margin ?? null,
        durSec: speaker.quality?.durSec ?? null,
        rmsDb: speaker.quality?.rmsDb ?? null,
        decision: event.decision ?? null,
        reason: event.reason ?? null,
        personId: speaker.personId ?? "unknown",
      },
    });
  }
  closeTurnTrace({ speechMs: lastTurnSpeechMs, now: eventAt });
  logCalibration({
    speechMs: event.speechMs,
    speaker,
    decision: event.decision,
    reason: event.reason,
    personId: speaker?.personId ?? "unknown",
  });
  if (event.decision === "commit") {
    currentSpeaker = speaker ?? {
      personId: "unknown",
      name: null,
      confidence: null,
      margin: null,
      quality: { gateOk: true, reason: "gate_open" },
    };
    pendingCommitSpeaker = currentSpeaker;
    if (activeAudioRid) {
      log("barge_in", { response_id: activeAudioRid });
      suppressed.add(activeAudioRid);
      activeAudioRid = null;
      flushPlayer();
    }
    awaitingCommitResponse = true;
    if (!sendJson({ type: "input_audio_buffer.commit" })) {
      awaitingCommitResponse = false;
      pendingCommitSpeaker = null;
      log("turn_commit_skipped", { reason: "socket_not_ready" });
      observe.emit("turn", {
        phase: "skipped",
        speechMs: lastTurnSpeechMs,
        reason: "socket_not_ready",
      });
      return;
    }
    noteSessionActivity();
    log("turn_commit", {
      speech_ms: event.speechMs,
      reason: event.reason,
      person_id: currentSpeaker.personId,
      confidence: currentSpeaker.confidence,
      margin: currentSpeaker.margin ?? null,
    });
    observe.emit("turn", {
      phase: "commit",
      speechMs: lastTurnSpeechMs,
      reason: event.reason,
    });
    observe.emit("speaker", {
      personId: currentSpeaker.personId ?? null,
      name: currentSpeaker.name ?? null,
      confidence: currentSpeaker.confidence ?? null,
      margin: currentSpeaker.margin ?? null,
      gateOk: currentSpeaker.quality?.gateOk ?? true,
      reason: currentSpeaker.quality?.reason ?? event.reason ?? "unknown",
    });
    return;
  }
  currentSpeaker = null;
  if (uncommittedBytes > 0) {
    sendJson({ type: "input_audio_buffer.clear" });
    uncommittedBytes = 0;
  }
  log("turn_cleared", {
    speech_ms: event.speechMs,
    reason: event.reason,
    person_id: speaker?.personId ?? null,
    confidence: speaker?.confidence ?? null,
    margin: speaker?.margin ?? null,
  });
  observe.emit("turn", {
    phase: "cleared",
    speechMs: lastTurnSpeechMs,
    reason: event.reason,
  });
  observe.emit(
    "speaker",
    speaker
      ? {
          personId: speaker.personId ?? null,
          name: speaker.name ?? null,
          confidence: speaker.confidence ?? null,
          margin: speaker.margin ?? null,
          gateOk: speaker.quality?.gateOk ?? false,
          reason: speaker.quality?.reason ?? event.reason ?? "unknown",
        }
      : {
          personId: null,
          name: null,
          confidence: null,
          margin: null,
          gateOk: false,
          reason: event.reason ?? "cleared",
        },
  );
  noteUnknownSpeaker(speaker, event.speechMs, event.reason);
  // The caller stopped speaking without a reply: a follow-up that waited for
  // the caller to be quiet may start now.
  flushFollowups();
}

function deleteRelayItems() {
  while (relayItemIds.length > 0) {
    const itemId = relayItemIds.shift();
    const meta = relayItemMeta.get(itemId);
    relayItemMeta.delete(itemId);
    if (meta) {
      observe.emit("followup", {
        id: meta.id,
        text: meta.text,
        state: "deleted",
      });
    }
    sendJson({ type: "conversation.item.delete", item_id: itemId });
    log("relay_item_deleted", { item_id: itemId });
  }
  pendingSystemItems.length = 0;
}

/** Move every handed-out but unconfirmed follow-up item back into the queue,
 *  deduped by id and ahead of newer items, then clear the per-connection relay
 *  bookkeeping. Called on socket close, reconnect and incomplete follow-up
 *  responses so no answer or say is lost. `keepRelayItems` leaves an unspoken
 *  relay item in the conversation so the server can pick it up again. */
function requeueUnconfirmedFollowups(reason, { keepRelayItems = false } = {}) {
  const queuedIds = new Set(
    followups
      .map((item) => item.id)
      .filter((id) => typeof id === "string" && id),
  );
  const recovered = [];
  const collect = (item) => {
    if (!item || typeof item !== "object") return;
    const id = typeof item.id === "string" && item.id ? item.id : null;
    if (!id || queuedIds.has(id)) return;
    queuedIds.add(id);
    const kind =
      item.kind === "notice"
        ? "notice"
        : item.kind === "say"
          ? "say"
          : "answer";
    recovered.push({
      id,
      kind,
      text: kind === "notice" ? "" : String(item.text ?? ""),
    });
  };
  for (const item of inflightFollowupItems) collect(item);
  for (const item of pendingFollowup?.items ?? []) collect(item);
  for (const entry of pendingSystemItems) {
    collect({
      id: entry?.id,
      kind: entry?.kind,
      text:
        typeof entry?.originalText === "string"
          ? entry.originalText
          : entry?.kind === "notice"
            ? ""
            : entry?.text,
    });
  }
  if (recovered.length > 0) {
    followups.unshift(...recovered);
    log("followup_requeued", {
      reason,
      count: recovered.length,
      ids: recovered.map((item) => item.id),
    });
  }
  inflightFollowupItems.length = 0;
  if (keepRelayItems) {
    pendingSystemItems.length = 0;
  } else if (relayItemIds.length > 0) {
    deleteRelayItems();
  } else {
    pendingSystemItems.length = 0;
    relayItemMeta.clear();
  }
  seenSystemItems.clear();
  pendingFollowup = null;
  relayItemsAwaitingAdd = 0;
  if (relayItemTimer) {
    clearTimeout(relayItemTimer);
    relayItemTimer = null;
  }
}

function handleAnswer(message) {
  if (idleDisconnected) wakeFromIdle("parent_answer");
  noteSessionActivity();
  pendingAskIds.delete(message.id);
  const askedItemId = askItemById.get(message.id) ?? null;
  askItemById.delete(message.id);
  if (askedItemId) answeredItemId = askedItemId;
  const answeredAt = askSentAt.get(message.id);
  askSentAt.delete(message.id);
  const answerAt = Date.now();
  const askEntry = askSpanById.get(message.id) ?? null;
  askSpanById.delete(message.id);
  const text =
    String(message.text ?? "")
      .trim()
      .slice(0, 12000) || "(Braid returned no text.)";
  recordTranscript("braid", text);
  const latencyMs = answeredAt ? answerAt - answeredAt : 0;
  const answerTraceId = askEntry?.traceId ?? currentTraceId;
  if (answerTraceId) {
    recordTraceSpan(answerTraceId, "answer", {
      parent: askEntry?.spanId ?? rootSpanByTrace.get(answerTraceId) ?? null,
      t0: answeredAt ?? answerAt,
      t1: answerAt,
      attrs: {
        id: message.id,
        chars: text.length,
        latency_ms: latencyMs,
      },
    });
  }
  log("answer_received", {
    call_id: message.id,
    chars: text.length,
    item_id: askedItemId,
  });
  observe.emit("answer", { id: message.id, text, latencyMs });
  if (REPLY_PRIORITY) beginReplyHold(message.id);
  // An ask_braid tool call kept its result open for this answer: the tool
  // result carries the answer and the model's continuation speaks it.
  if (releaseHeldAskCall(message.id, "answer", text)) return;
  followups.push({ id: message.id, kind: "answer", text });
  flushFollowups();
}

/** One ask per addressed caller utterance in controller mode: the parent is
 *  the only brain, so no model response is requested for the turn. */
function emitControllerAsk(itemId, text, speaker) {
  const key = itemId || `t_${Date.now()}`;
  if (controllerAskedItems.has(key)) {
    log("controller_ask_duplicate", { item_id: key });
    return "duplicate";
  }
  controllerAskedItems.add(key);
  while (controllerAskedItems.size > 200) {
    const oldest = controllerAskedItems.values().next().value;
    controllerAskedItems.delete(oldest);
  }
  askedForItemId = key;
  const id = `controller_${key}`;
  pendingAskIds.add(id);
  askItemById.set(id, key);
  const askAt = Date.now();
  const context = recentTranscriptContext(1200);
  askSentAt.set(id, askAt);
  recordAskTrace({
    traceId: traceForItem(key),
    id,
    path: "controller",
    requestChars: text.length,
    contextChars: context.length,
    at: askAt,
  });
  log("controller_ask", {
    id,
    item_id: key,
    chars: text.length,
  });
  observe.emit("ask", {
    id,
    text,
    speaker: speaker?.personId ?? null,
    source: "controller",
  });
  ipc({ type: "ask", id, request: text, context, speaker });
  log("controller_ask_speaker", {
    id,
    personId: speaker?.personId ?? null,
    name: speaker?.name ?? null,
    confidence: speaker?.confidence ?? null,
  });
  return "asked";
}

function emitFallbackAsk(responseId) {
  if (CONTROLLER_MODE) return "controller_mode";
  if (pendingAskIds.size > 0) return "asked";
  if (ADDRESSEE.mode === "on" && lastCaller?.itemId) {
    const decision = addresseeSettled(lastCaller.itemId);
    if (decision && !decision.addressed) {
      log("addressee_fallback_blocked", {
        response_id: responseId ?? null,
        item_id: lastCaller.itemId,
      });
      return "not_addressed";
    }
  }
  if (!lastCaller || !lastCaller.text) return "wait";
  if (lastCaller.itemId === askedForItemId) return "noop";
  const id = `fallback_${responseId ?? Date.now()}`;
  askedForItemId = lastCaller.itemId;
  pendingAskIds.add(id);
  askItemById.set(id, lastCaller.itemId);
  const speaker = speakerPayload(
    responseTurnItem(responseId) ?? lastCaller.itemId ?? null,
  );
  const askAt = Date.now();
  const context = recentTranscriptContext(1200);
  askSentAt.set(id, askAt);
  recordAskTrace({
    traceId: traceForItem(lastCaller.itemId),
    id,
    path: "fallback",
    requestChars: lastCaller.text.length,
    contextChars: context.length,
    at: askAt,
  });
  log("fallback_ask", {
    id,
    response_id: responseId ?? null,
    chars: lastCaller.text.length,
  });
  observe.emit("ask", {
    id,
    text: lastCaller.text,
    speaker: speaker.personId ?? null,
    source: "fallback",
  });
  ipc({
    type: "ask",
    id,
    request: lastCaller.text,
    context,
    speaker,
  });
  log("fallback_ask_speaker", {
    id,
    personId: speaker.personId,
    name: speaker.name,
    confidence: speaker.confidence,
  });
  return "asked";
}

function maybeSystemOneAsk(caller, speaker) {
  if (CONTROLLER_MODE) return;
  if (SYSTEMONE.mode === "off") return;
  if (!caller || !caller.text) return;
  if (pendingAskIds.size > 0) {
    log("jev_skipped", { item_id: caller.itemId, reason: "pending_ask" });
    return;
  }
  if (caller.itemId === askedForItemId) {
    log("jev_skipped", { item_id: caller.itemId, reason: "already_asked" });
    return;
  }
  void runSystemOneDecision(caller.itemId, caller.text, speaker);
}

async function runSystemOneDecision(itemId, text, speaker) {
  const started = Date.now();
  let result;
  try {
    result = await systemOneDecide(
      { callerText: text, pendingAnswer: pendingAskIds.size > 0 },
      {
        url: SYSTEMONE.url,
        model: SYSTEMONE.model,
        key: SYSTEMONE.key,
        timeoutMs: SYSTEMONE.timeoutMs,
        askAt: SYSTEMONE.askAt,
        deferBelow: SYSTEMONE.deferBelow,
      },
    );
  } catch (err) {
    const latencyMs = Date.now() - started;
    const message = String(err?.message ?? err).slice(0, 200);
    log("jev_error", { item_id: itemId, message, latency_ms: latencyMs });
    observe.emit("jev", { action: "error", p: null, latencyMs, itemId });
    return;
  }
  const { action, p, latencyMs, kind } = result;
  const rounded = Number(Number(p).toFixed(3));
  log("jev_decision", {
    item_id: itemId,
    mode: SYSTEMONE.mode,
    action,
    p: rounded,
    kind: kind ?? null,
    latency_ms: latencyMs,
    chars: text.length,
    ask_at: SYSTEMONE.askAt,
    defer_below: SYSTEMONE.deferBelow,
  });
  observe.emit("jev", {
    action,
    p: rounded,
    ...(kind ? { kind } : {}),
    latencyMs,
    itemId,
  });
  if (action !== "ask" || SYSTEMONE.mode !== "on") return;
  // The HTTP answer lands after the transcript handler returned, so the
  // emitFallbackAsk guards are re-read here: whichever path asked first wins,
  // and a stale item never asks for older text.
  if (pendingAskIds.size > 0) {
    log("jev_ask_dropped", { item_id: itemId, reason: "pending_ask" });
    return;
  }
  if (askedForItemId === itemId) {
    log("jev_ask_dropped", { item_id: itemId, reason: "already_asked" });
    return;
  }
  if (!lastCaller || lastCaller.itemId !== itemId) {
    log("jev_ask_dropped", { item_id: itemId, reason: "stale_item" });
    return;
  }
  const id = `jev_${itemId}`;
  askedForItemId = itemId;
  pendingAskIds.add(id);
  askItemById.set(id, itemId);
  const askAt = Date.now();
  const context = recentTranscriptContext(1200);
  askSentAt.set(id, askAt);
  recordAskTrace({
    traceId: traceForItem(itemId),
    id,
    path: "jev",
    requestChars: text.length,
    contextChars: context.length,
    at: askAt,
  });
  log("jev_ask", {
    id,
    item_id: itemId,
    p: rounded,
    chars: text.length,
  });
  observe.emit("ask", {
    id,
    text,
    speaker: speaker?.personId ?? null,
    source: "jev",
  });
  ipc({
    type: "ask",
    id,
    request: text,
    context,
    speaker,
  });
  log("jev_ask_speaker", {
    id,
    personId: speaker?.personId ?? null,
    name: speaker?.name ?? null,
    confidence: speaker?.confidence ?? null,
  });
}

function handleSay(message) {
  if (idleDisconnected) wakeFromIdle("parent_say");
  noteSessionActivity();
  const text =
    typeof message?.text === "string"
      ? message.text.trim().slice(0, 12000)
      : "";
  if (!text) {
    log("say_ignored", { reason: "empty_text" });
    return;
  }
  const id =
    typeof message.id === "string" && message.id.trim()
      ? message.id.trim()
      : `say_${++saySequence}`;
  let queued = 0;
  for (const item of followups) if (item.kind === "say") queued += 1;
  if (queued >= MAX_SAY_QUEUE) {
    const oldest = followups.findIndex((item) => item.kind === "say");
    if (oldest >= 0) {
      const [dropped] = followups.splice(oldest, 1);
      log("say_dropped", {
        id: dropped.id,
        reason: "queue_full",
        limit: MAX_SAY_QUEUE,
      });
      queued -= 1;
    }
  }
  followups.push({ id, kind: "say", text });
  log("say", { id, chars: text.length, queued: queued + 1 });
  flushFollowups();
}

function handleNotice(message) {
  if (idleDisconnected) wakeFromIdle("parent_notice");
  noteSessionActivity();
  const at = Date.now();
  const askEntry = askSpanById.get(message.id) ?? null;
  const traceId = askEntry?.traceId ?? currentTraceId;
  const count = (noticeCountByAsk.get(message.id) ?? 0) + 1;
  noticeCountByAsk.set(message.id, count);
  if (traceId) {
    recordTraceSpan(traceId, "notice", {
      t0: at,
      t1: at,
      attrs: { count },
    });
  }
  log("notice_received", { call_id: message.id });
  if (releaseHeldAskCall(message.id, "notice")) return;
  followups.push({ id: message.id, kind: "notice", text: "" });
  flushFollowups();
}

function askAnswerOutput(text) {
  return (
    `Braid's answer to the caller's request: «${text}».\n` +
    `Say this sentence to the caller now, word for word and nothing else: «${text}»`
  );
}

function holdAskToolCall(callId) {
  const timer = setTimeout(() => {
    releaseHeldAskCall(callId, "timeout");
  }, ASK_TOOL_HOLD_MS);
  timer.unref?.();
  heldAskCalls.set(callId, { timer });
  log("ask_tool_output_held", { call_id: callId, hold_ms: ASK_TOOL_HOLD_MS });
}

function releaseHeldAskCall(callId, reason, text = null) {
  const held = heldAskCalls.get(callId);
  if (!held) return false;
  heldAskCalls.delete(callId);
  clearTimeout(held.timer);
  const sent = sendToolOutput(
    callId,
    text === null ? ASK_TOOL_STILL_WORKING : askAnswerOutput(text),
  );
  log("ask_tool_output_released", {
    call_id: callId,
    reason,
    with_answer: text !== null,
    sent,
  });
  if (!sent) return false;
  // The response the server starts next relays this tool result to the caller.
  if (text !== null) heldRelayReleasedAt = Date.now();
  if (deferredTurnItemId) scheduleDeferredTurnFlush();
  return true;
}

/** A server holding response (the filler it runs while a tool result is
 *  pending) ends with every token count zero; an absent usage is not a
 *  filler. */
function usageIsZero(usage) {
  if (!usage || typeof usage !== "object") return false;
  const counts = Object.values(usage).filter(
    (value) => typeof value === "number" && Number.isFinite(value),
  );
  return counts.length > 0 && counts.every((value) => value === 0);
}

function clearDeferredTurnTimer() {
  if (!deferredTurnTimer) return;
  clearTimeout(deferredTurnTimer);
  deferredTurnTimer = null;
}

function scheduleDeferredTurnFlush() {
  if (!deferredTurnItemId || deferredTurnTimer) return;
  deferredTurnTimer = setTimeout(() => {
    deferredTurnTimer = null;
    flushDeferredTurnResponse();
  }, RELAY_ITEM_GRACE_MS);
  deferredTurnTimer.unref?.();
}

function flushDeferredTurnResponse() {
  if (CONTROLLER_MODE) return;
  if (!deferredTurnItemId) return;
  if (heldAskCalls.size > 0) return;
  if (!sessionReady || !ws || ws.readyState !== WebSocket.OPEN) return;
  if (responseActive || awaitingFollowup || pendingFollowup || callerSpeaking)
    return;
  const itemId = deferredTurnItemId;
  deferredTurnItemId = null;
  clearDeferredTurnTimer();
  pendingTurnItemId = itemId;
  sendJson({ type: "response.create" });
  log("turn_response_requested", { item_id: itemId, deferred: true });
}

/** Verbatim instruction for controller-mode replies: every quoted sentence is
 *  spoken exactly as written, in its original language, with no paraphrase. */
function controllerVerbatimInstruction(batch) {
  const texts = batch
    .filter((item) => item.kind === "answer" || item.kind === "say")
    .map((item) => item.text);
  const quoted = texts.map((text) => `«${text}»`).join("\n");
  return (
    "Speak the quoted text below to the caller now, word for word and nothing else: \n" +
    `${quoted}\n` +
    "Say only the exact text inside the quotes, in its original language; do not translate, summarize, shorten, rephrase, or add any words of your own."
  );
}

function flushFollowups() {
  if (!sessionReady || !ws || ws.readyState !== WebSocket.OPEN) return;
  if (pendingFollowup) {
    maybeCreateFollowupResponse();
    return;
  }
  if (
    responseActive ||
    awaitingFollowup ||
    callerSpeaking ||
    heldAskCalls.size > 0 ||
    followups.length === 0
  )
    return;
  const batch = followups.splice(0, followups.length);
  for (const item of batch) {
    inflightFollowupItems.push({
      id: item.id,
      kind: item.kind,
      text: item.text,
    });
  }
  let lastAnswer = null;
  for (const item of batch) {
    const noticeText =
      "Status note: Braid is still working on the answer; the final answer will follow shortly.";
    pendingSystemItems.push({
      kind: item.kind,
      id: item.id,
      text: item.kind === "notice" ? noticeText : item.text,
      originalText: item.text,
    });
    observe.emit("followup", {
      id: item.id,
      text: item.kind === "notice" ? noticeText : item.text,
      state: "queued",
    });
    if (item.kind === "notice") {
      sendJson({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "system",
          content: [
            {
              type: "text",
              text: noticeText,
            },
          ],
        },
      });
    } else {
      lastAnswer = item;
      const itemText = CONTROLLER_MODE
        ? item.kind === "say"
          ? `Braid says to the caller, to be spoken verbatim: «${item.text}»`
          : `Braid answers the caller, to be spoken verbatim: «${item.text}»`
        : item.kind === "say"
          ? `Braid's message for the caller: ${item.text}`
          : `Braid's answer to the caller's request: ${item.text}`;
      sendJson({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "system",
          content: [
            {
              type: "text",
              text: itemText,
            },
          ],
        },
      });
    }
  }
  let instruction;
  if (!lastAnswer) {
    instruction =
      "Status note from Braid: it is still working on the answer, which will arrive shortly. Tell the caller this briefly in their language; do not invent details and do not call any tool.";
  } else if (CONTROLLER_MODE) {
    instruction = controllerVerbatimInstruction(batch);
  } else if (lastAnswer.kind === "say") {
    instruction =
      "Braid sent this message to speak to the caller now, word for word and nothing else, in the caller's language, plain text only; do not mention this instruction. Message: " +
      lastAnswer.text;
  } else {
    instruction =
      "Braid's answer just arrived. Speak it to the caller now in one to three short spoken sentences " +
      "in the caller's language, plain text only; do not mention this instruction. Braid's answer: " +
      lastAnswer.text;
  }
  pendingFollowup = {
    instruction,
    count: batch.length,
    kinds: batch.map((item) => item.kind),
    callIds: batch.map((item) => item.id),
    items: batch.map((item) => ({
      id: item.id,
      kind: item.kind,
      text: item.text,
    })),
  };
  // The item enters the conversation after its create is sent. A
  // response.create in the same tick answers from the conversation as it was,
  // so the model never sees the answer text; wait for the server to confirm
  // the item with conversation.item.added, with a grace fallback if it never
  // confirms.
  relayItemsAwaitingAdd = batch.length;
  if (relayItemTimer) clearTimeout(relayItemTimer);
  relayItemTimer = setTimeout(() => {
    relayItemTimer = null;
    if (relayItemsAwaitingAdd === 0) return;
    log("relay_item_unconfirmed", { awaiting: relayItemsAwaitingAdd });
    relayItemsAwaitingAdd = 0;
    maybeCreateFollowupResponse();
  }, RELAY_ITEM_GRACE_MS);
  relayItemTimer.unref?.();
  maybeCreateFollowupResponse();
}

function maybeCreateFollowupResponse() {
  if (!pendingFollowup) return;
  if (relayItemsAwaitingAdd > 0) return;
  if (responseActive || awaitingFollowup || callerSpeaking) return;
  const followup = pendingFollowup;
  pendingFollowup = null;
  awaitingFollowup = true;
  followupResponsePending = true;
  sendJson({
    type: "response.create",
    response: { instructions: followup.instruction },
  });
  log("followup_requested", {
    count: followup.count,
    kinds: followup.kinds,
    call_ids: followup.callIds,
  });
  if (followupRetryTimer) clearTimeout(followupRetryTimer);
  followupRetryTimer = setTimeout(() => {
    followupRetryTimer = null;
    if (awaitingFollowup && !responseActive) {
      log("followup_unacknowledged");
      awaitingFollowup = false;
      followupResponsePending = false;
      requeueUnconfirmedFollowups("followup_unacknowledged", {
        keepRelayItems: true,
      });
      flushFollowups();
    }
  }, 5000);
  followupRetryTimer.unref?.();
}

function tools() {
  return [
    {
      type: "function",
      name: "ask_braid",
      description:
        "Send the caller's spoken request to Braid's agent session. Call it in the same response whenever a question needs Braid's context, files, projects, memory, workers, journal, local facts, status or actions, or when unsure. Returns immediately; Braid's answer arrives later in a follow-up message, which you then relay to the caller.",
      parameters: {
        type: "object",
        properties: {
          request: {
            type: "string",
            description:
              "The caller's request in their own words, preserving their wording and all relevant conversational context.",
          },
        },
        required: ["request"],
        additionalProperties: false,
      },
    },
    {
      type: "function",
      name: "get_time",
      description: "Get the current local date and time on the owner's Mac.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
    {
      type: "function",
      name: "stop_voice",
      description:
        "End the voice session when the caller says goodbye, stop listening, or asks to turn voice off.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  ];
}

const instructions = [
  "You are Bridget (Бриджет, short Бри), the owner's voice assistant, a woman with a female voice, speaking with him in real time on this Mac. You are a separate voice helper, not Braid himself: Braid is the agent you call ask_braid to reach.",
  "You hear the caller directly and answer with speech in the caller's language. Speak naturally and briefly; never read markdown, code fences, or URLs aloud.",
  "Your voice is female and you are a woman: in Russian refer to yourself with feminine forms (я сказала, я рада, я проверила) and never call yourself a man or a boy. If asked about your voice or gender, say your voice is female and you speak Russian and English.",
  "If the caller interrupts, stop and answer the newest request.",
  "When the caller asks about anything that needs Braid's current context (files, projects, memory, workers, journal, schedule, local state, status or actions), you MUST call the ask_braid function in that same response. Never answer such a question from guesswork, and never reply with only a promise to check: saying you will ask Braid without emitting the ask_braid call is a failure. Put the caller's request in ask_braid's request field in their own words. The call returns immediately; you may speak one short phrase such as 'Checking with Braid.' Braid's answer then arrives as a follow-up message; relay it accurately in one to three short spoken sentences.",
  "Example: the caller says 'How is Braid doing?'. Your response contains the spoken line 'Checking with Braid.' AND a function_call to ask_braid with request 'How is Braid doing?'. A message-only promise is wrong.",
  "Answer only simple small talk, greetings, jokes and general knowledge directly. Use get_time for the current time. If the caller says goodbye or asks to stop, call stop_voice.",
  "Earlier conversation may be replayed at the start of a connection; treat it as your own conversation context.",
].join(" ");

const CONTROLLER_INSTRUCTIONS =
  "You are a voice relay. Speak only the exact text quoted in each instruction, word for word, in its original language. Never add, rewrite, translate, shorten, comment, or call tools.";

function sendSessionUpdate() {
  const turnDetection = MANUAL_TURNS
    ? null
    : {
        type: "semantic_vad",
        eagerness: EAGERNESS,
        // Controller mode turns off server-generated replies so Fish never
        // answers a caller turn as its own persona.
        create_response: !CONTROLLER_MODE,
        interrupt_response: true,
      };
  sendJson({
    type: "session.update",
    session: {
      type: "realtime",
      instructions: CONTROLLER_MODE ? CONTROLLER_INSTRUCTIONS : instructions,
      tools: CONTROLLER_MODE ? [] : tools(),
      audio: {
        input: {
          format: { type: "audio/pcm", rate: RATE },
          turn_detection: turnDetection,
          transcription: LANGUAGE === "auto" ? {} : { language: LANGUAGE },
        },
        output: { format: { type: "audio/pcm", rate: RATE } },
      },
      fish: {
        language: LANGUAGE,
        clock: "wall",
        thinking: THINKING,
        include_reasoning: false,
        audio_lead_ms: 100,
        no_backchannel: false,
      },
    },
  });
  log("session_update_sent", {
    thinking: THINKING,
    ...(CONTROLLER_MODE ? { controller_mode: true } : {}),
  });
}

function handleFunctionCall(event) {
  const name = event.name;
  const callId = event.call_id;
  let args = {};
  try {
    args = JSON.parse(event.arguments || "{}");
  } catch {
    args = {};
  }
  log("function_call", { name, call_id: callId, args });
  if (name === "ask_braid") {
    if (CONTROLLER_MODE) {
      // Tools are not offered in controller mode; a stray ask_braid from the
      // model never becomes an ask IPC or a self-invocation loop.
      log("function_call_ignored", {
        name,
        call_id: callId,
        reason: "controller_mode",
      });
      sendToolOutput(callId, "Tools are disabled in controller mode.");
      return;
    }
    const request = String(args.request ?? "").trim();
    if (!request) {
      sendToolOutput(callId, "No request was provided.");
      return;
    }
    // The turn this call belongs to is the one the emitting response was
    // started for: in automatic VAD the caller transcript can land after the
    // function call, so lastCaller is then null or the previous turn.
    const itemId =
      responseTurnItem(event.response_id) ?? lastCaller?.itemId ?? null;
    const forward = () => {
      if (
        lastCaller &&
        askedForItemId === lastCaller.itemId &&
        pendingAskIds.size > 0
      ) {
        log("duplicate_ask_suppressed", { call_id: callId });
        sendToolOutput(
          callId,
          "This question is already sent to Braid; the answer will arrive in a follow-up message. Just tell the caller you are checking.",
        );
        return;
      }
      pendingAskIds.add(callId);
      if (itemId) askItemById.set(callId, itemId);
      const speaker = speakerPayload(itemId);
      const askAt = Date.now();
      const context = recentTranscriptContext(1200);
      askSentAt.set(callId, askAt);
      recordAskTrace({
        traceId: traceForItem(itemId),
        id: callId,
        path: "tool",
        requestChars: request.length,
        contextChars: context.length,
        at: askAt,
      });
      log("ask_sent", {
        call_id: callId,
        chars: request.length,
        speaker: {
          personId: speaker.personId,
          name: speaker.name,
          confidence: speaker.confidence,
          margin: speaker.margin,
          quality: speaker.quality,
        },
      });
      observe.emit("ask", {
        id: callId,
        text: request,
        speaker: speaker.personId ?? null,
        source: "model",
      });
      holdAskToolCall(callId);
      ipc({
        type: "ask",
        id: callId,
        request,
        context,
        speaker,
      });
    };
    if (ADDRESSEE.mode === "on" && itemId) {
      const decision = addresseeByItem.get(itemId);
      const block = () => {
        const outputSent = sendToolOutput(
          callId,
          "That turn was not addressed to the assistant; do not answer it.",
        );
        log("addressee_ask_blocked", {
          call_id: callId,
          item_id: itemId,
          source: "model",
          output_sent: outputSent,
        });
      };
      if (decision && !decision.addressed) {
        block();
        return;
      }
      if (!decision) {
        whenAddresseeSettled(itemId, forward, block);
        return;
      }
    }
    forward();
  } else if (name === "get_time") {
    const now = new Date();
    const local = now.toLocaleString("en-US", {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
    sendToolOutput(
      callId,
      JSON.stringify({
        local_time: local,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        iso: now.toISOString(),
      }),
    );
  } else if (name === "stop_voice") {
    sendToolOutput(callId, "Stopping the voice session.");
    ipc({ type: "stop_requested" });
    setTimeout(() => shutdown("stop_voice"), 150);
  } else {
    sendToolOutput(callId, `Unknown tool: ${name}`);
  }
}

function handleEvent(raw) {
  if (shuttingDown) return;
  let event;
  try {
    event = JSON.parse(raw.toString());
  } catch {
    return;
  }
  const type = event.type;
  if (type === "session.created") {
    log("session_created", { session_id: event.session?.id });
  } else if (type === "session.updated") {
    sessionReady = true;
    reconnectAttempt = 0;
    log("session_updated", {
      tools: (event.session?.tools ?? []).map((t) => t.name),
      fish: event.session?.fish,
      turn_detection: event.session?.audio?.input?.turn_detection,
      transcription: event.session?.audio?.input?.transcription,
    });
    if (!replayedForConnection) {
      replayedForConnection = true;
      replayTranscript();
    }
    toolOutputs.flush();
    flushFollowups();
    lastSessionActivityAt = Date.now();
    if (wakeAudioChunks.length > 0 || wakeConnecting) {
      const pendingAudio = wakeAudioChunks;
      wakeAudioChunks = [];
      wakeAudioBytes = 0;
      wakeTracker.drop();
      wakeConnecting = false;
      wakeStartedAt = null;
      turnTracker.drop();
      for (const piece of pendingAudio) feedSessionAudio(piece);
    }
    emitListeningState({ force: true });
  } else if (type === "input_audio_buffer.speech_started") {
    if (MANUAL_TURNS) {
      log("server_speech_event_ignored", { type });
      return;
    }
    if (replyHold) {
      log("speech_ignored_during_reply", {
        audio_start_ms: event.audio_start_ms ?? null,
      });
      return;
    }
    callerSpeaking = true;
    currentSpeaker = null;
    lastTurnEventAt = Date.now();
    beginTurnTrace(lastTurnEventAt);
    startTurnCapture();
    observe.emit("turn", { phase: "open", speechMs: 0 });
    if (activeAudioRid) {
      log("barge_in", { response_id: activeAudioRid });
      suppressed.add(activeAudioRid);
      activeAudioRid = null;
    }
    log("speech_started", { audio_start_ms: event.audio_start_ms ?? null });
    flushPlayer();
  } else if (type === "input_audio_buffer.speech_stopped") {
    if (MANUAL_TURNS) {
      log("server_speech_event_ignored", { type });
      return;
    }
    callerSpeaking = false;
    lastTurnEventAt = Date.now();
    finishTurnCapture();
    closeTurnTrace({ speechMs: lastTurnSpeechMs, now: lastTurnEventAt });
    log("speech_stopped", {
      audio_end_ms: event.audio_end_ms ?? null,
      speaker_person_id: currentSpeaker?.personId ?? null,
    });
    flushFollowups();
  } else if (type === "input_audio_buffer.committed") {
    uncommittedBytes = 0;
    lastTurnEventAt = Date.now();
    const committedSpeaker = pendingCommitSpeaker ?? currentSpeaker;
    if (event.item_id && committedSpeaker) {
      bindSpeakerToItem(event.item_id, committedSpeaker);
    }
    pendingCommitSpeaker = null;
    log("turn_committed", {
      item_id: event.item_id ?? null,
      manual: MANUAL_TURNS,
    });
    observe.emit("turn", {
      phase: "committed",
      speechMs: lastTurnSpeechMs,
    });
    if (MANUAL_TURNS) {
      const itemId = event.item_id ?? `t_${Date.now()}`;
      const previousItem = lastCaller?.itemId ?? null;
      lastCaller = { itemId, text: "" };
      setBounded(traceByItem, itemId, currentTraceId);
      if (committedSpeaker && !speakerByItem.has(itemId)) {
        bindSpeakerToItem(itemId, committedSpeaker);
      }
      if (pendingAskIds.size > 0 && itemId !== previousItem) {
        askedForItemId = itemId;
      }
      turnCommitted = true;
      if (awaitingCommitResponse) {
        awaitingCommitResponse = false;
        if (CONTROLLER_MODE) {
          // The parent controller answers every turn; the Fish model is never
          // asked to generate a persona response to caller speech.
          log("turn_response_suppressed", {
            item_id: itemId,
            reason: "controller_mode",
          });
        } else if (heldAskCalls.size > 0) {
          deferredTurnItemId = itemId;
          log("turn_response_deferred", { item_id: itemId });
        } else {
          pendingTurnItemId = itemId;
          sendJson({ type: "response.create" });
          log("turn_response_requested", { item_id: itemId });
        }
      }
    } else if (event.item_id) {
      if (!CONTROLLER_MODE) pendingTurnItemId = event.item_id;
      setBounded(traceByItem, event.item_id, currentTraceId);
    }
  } else if (type === "input_audio_buffer.cleared") {
    uncommittedBytes = 0;
    log("turn_buffer_cleared");
  } else if (
    type === "conversation.item.added" ||
    type === "conversation.item.done"
  ) {
    const item = event.item ?? {};
    if (
      item.role === "system" &&
      typeof item.id === "string" &&
      pendingSystemItems.length > 0 &&
      !seenSystemItems.has(item.id)
    ) {
      seenSystemItems.add(item.id);
      relayItemIds.push(item.id);
      const meta = pendingSystemItems.shift();
      if (meta && typeof meta === "object") relayItemMeta.set(item.id, meta);
      if (relayItemsAwaitingAdd > 0) {
        relayItemsAwaitingAdd -= 1;
        if (relayItemsAwaitingAdd === 0) maybeCreateFollowupResponse();
      }
      if (
        !followupResponsePending &&
        !pendingFollowup &&
        !responseActive &&
        lastFollowupSpoken
      ) {
        deleteRelayItems();
      }
    }
  } else if (type === "conversation.item.input_audio_transcription.completed") {
    // A switch or cue change in config.json takes effect on this turn, even
    // when the gate was off for the previous one.
    currentAddresseeConfig();
    const text = String(event.transcript ?? "").trim();
    if (text) {
      const previousItem = lastCaller?.itemId ?? null;
      const itemId = event.item_id ?? `t_${Date.now()}`;
      if (!traceByItem.has(itemId) && currentTraceId) {
        setBounded(traceByItem, itemId, currentTraceId);
      }
      const speaker = speakerPayload(itemId);
      log("caller_transcript", {
        chars: text.length,
        text: text.slice(0, 500),
        speaker_person_id: speaker.personId ?? null,
      });
      lastCaller = { itemId, text };
      if (pendingAskIds.size > 0 && itemId !== previousItem)
        askedForItemId = itemId;
      const priorTurn = priorTranscriptTurn();
      const promiseCheck =
        pendingPromiseCheck && Date.now() - pendingPromiseCheck.at < 5000
          ? pendingPromiseCheck
          : null;
      if (promiseCheck) pendingPromiseCheck = null;
      const recordRow = (decision) =>
        recordTranscript("caller", text, {
          speaker,
          ...(ADDRESSEE.mode === "on" && decision
            ? { addressee: addresseeDecisionMeta(decision) }
            : {}),
        });
      const continueTurn = (decision) => {
        recordRow(decision);
        if (CONTROLLER_MODE) {
          emitControllerAsk(itemId, text, speaker);
          return;
        }
        maybeSystemOneAsk(lastCaller, speaker);
        if (promiseCheck) {
          const verdict = emitFallbackAsk(promiseCheck.responseId);
          log("promise_check_after_transcript", {
            response_id: promiseCheck.responseId,
            verdict,
          });
        }
      };
      if (ADDRESSEE.mode === "off") {
        continueTurn(null);
      } else if (ADDRESSEE.mode === "shadow") {
        const decisionStarted = Date.now();
        void computeAddresseeDecision({
          callerText: text,
          priorTurn,
          speaker,
        }).then((decision) => {
          const decisionEnded = Date.now();
          log("addressee_decision", {
            item_id: itemId,
            chars: text.length,
            ...addresseeDecisionMeta(decision),
          });
          recordAddresseeTrace(
            traceForItem(itemId),
            decision,
            decisionStarted,
            decisionEnded,
          );
        });
        continueTurn(null);
      } else {
        const decisionStarted = Date.now();
        void computeAddresseeDecision({
          callerText: text,
          priorTurn,
          speaker,
        }).then((decision) => {
          const decisionEnded = Date.now();
          log("addressee_decision", {
            item_id: itemId,
            chars: text.length,
            ...addresseeDecisionMeta(decision),
          });
          recordAddresseeTrace(
            traceForItem(itemId),
            decision,
            decisionStarted,
            decisionEnded,
          );
          if (decision.addressed) {
            continueTurn(decision);
          } else {
            suppressTurnResponse(itemId);
            recordRow(decision);
          }
          settleAddressee(itemId, decision);
        });
      }
    }
  } else if (type === "conversation.item.input_audio_transcription.failed") {
    log("caller_transcript_failed", { error: event.error ?? null });
  } else if (type === "response.created") {
    noteSessionActivity();
    const rid = event.response?.id ?? null;
    const createdAt = Date.now();
    const wasAwaitingFollowup = awaitingFollowup;
    responseActive = true;
    awaitingFollowup = false;
    if (rid) {
      responseT0.set(rid, createdAt);
      responseFirstTokenAt.delete(rid);
    }
    if (!wasAwaitingFollowup && pendingTurnItemId && rid) {
      const itemId = pendingTurnItemId;
      pendingTurnItemId = null;
      turnResponseByItem.set(itemId, rid);
      turnItemByResponse.set(rid, itemId);
      setBounded(traceByResponse, rid, traceForItem(itemId), 500);
      const decision = addresseeSettled(itemId);
      if (ADDRESSEE.mode === "on" && decision && !decision.addressed) {
        muteResponseForTurn(rid, itemId);
      }
    } else if (rid && currentTraceId) {
      setBounded(traceByResponse, rid, currentTraceId, 500);
    }
    if (followupRetryTimer) {
      clearTimeout(followupRetryTimer);
      followupRetryTimer = null;
    }
    log("response_created", { response_id: event.response?.id ?? null });
  } else if (type === "response.output_audio.delta") {
    const rid = event.response_id;
    if (rid && !suppressed.has(rid)) {
      activeAudioRid = rid;
      markFirstTokenTrace(rid);
      if (playbackRid !== rid) {
        playbackRid = rid;
        observe.emit("playback", { state: "start", id: rid });
        startPlaybackTrace(rid);
      }
      const p = startPlayer();
      const audio = Buffer.from(event.delta, "base64");
      if (p?.stdin?.writable) p.stdin.write(audio);
      if (ECHO_GATE) {
        const wasOpen = playbackMuteUntil <= Date.now();
        const durationMs =
          Math.ceil((audio.length / (RATE * 2)) * 1000) + ECHO_TAIL_MS;
        playbackMuteUntil = Math.max(
          playbackMuteUntil,
          Date.now() + durationMs,
        );
        if (wasOpen) log("mic_gated", { response_id: rid, ms: durationMs });
      }
    }
  } else if (type === "response.output_audio_transcript.delta") {
    const rid = event.response_id || "?";
    markFirstTokenTrace(event.response_id);
    assistantTranscripts.set(
      rid,
      (assistantTranscripts.get(rid) || "") + (event.delta ?? ""),
    );
  } else if (type === "response.output_audio_transcript.done") {
    const rid = event.response_id || "?";
    if (typeof event.transcript === "string" && event.transcript.trim()) {
      assistantTranscripts.set(rid, event.transcript);
    }
  } else if (type === "response.function_call_arguments.done") {
    markFirstTokenTrace(event.response_id);
    handleFunctionCall(event);
  } else if (type === "response.done") {
    noteSessionActivity();
    const response = event.response ?? {};
    const doneAt = Date.now();
    const id = response.id ?? event.response_id ?? null;
    const created = id ? (responseT0.get(id) ?? null) : null;
    if (id) {
      const firstToken = responseFirstTokenAt.get(id) ?? null;
      const modelTraceId = traceByResponse.get(id) ?? currentTraceId;
      recordTraceSpan(modelTraceId, "model", {
        t0: created ?? doneAt,
        t1: doneAt,
        attrs: {
          response_id: id,
          ttft_ms:
            created !== null && firstToken !== null
              ? firstToken - created
              : null,
          status: response.status ?? null,
          usage: response.usage ?? null,
        },
      });
      traceByResponse.delete(id);
      responseT0.delete(id);
      responseFirstTokenAt.delete(id);
    }
    const turnItemId = responseTurnItem(id);
    const turnDecision =
      ADDRESSEE.mode === "on" ? addresseeSettled(turnItemId) : null;
    const wasSuppressed = Boolean(
      (id && addresseeSuppressed.has(id)) ||
      (turnDecision && !turnDecision.addressed),
    );
    if (id && activeAudioRid === id) activeAudioRid = null;
    if (id && playbackRid === id) {
      observe.emit("playback", { state: "end", id });
      endPlaybackTrace(id, doneAt);
      playbackRid = null;
    }
    if (id) {
      suppressed.delete(id);
      addresseeSuppressed.delete(id);
    }
    const spoken = id ? assistantTranscripts.get(id) || "" : "";
    if (id) assistantTranscripts.delete(id);
    const recordSpoken = () => {
      if (!spoken.trim()) return;
      recordTranscript("assistant", spoken.trim());
      log("assistant_transcript", {
        chars: spoken.length,
        text: spoken.trim().slice(0, 500),
      });
    };
    if (spoken.trim() && !wasSuppressed) {
      if (ADDRESSEE.mode === "on" && turnItemId && !turnDecision) {
        whenAddresseeSettled(turnItemId, recordSpoken, () => {});
      } else {
        recordSpoken();
      }
    }
    // The continuation of a released tool result is the response created at
    // or after the release whose usage is not all zero: a filler response the
    // server ran while the tool result was pending ends with zero tokens and
    // does not take the mark. One response claims one release.
    const filler = usageIsZero(response.usage);
    const heldRelay =
      id !== null &&
      heldRelayReleasedAt !== 0 &&
      !filler &&
      (created === null ||
        (created >= heldRelayReleasedAt &&
          created - heldRelayReleasedAt <= HELD_RELAY_WINDOW_MS));
    if (heldRelay) {
      heldRelayReleasedAt = 0;
      log("held_relay_matched", { response_id: id });
    } else if (id !== null && heldRelayReleasedAt !== 0 && filler) {
      log("held_relay_filler", { response_id: id });
    }
    const wasFollowup = followupResponsePending;
    const releaseAfterReply = followupResponsePending || heldRelay;
    followupResponsePending = false;
    lastFollowupSpoken = Boolean(spoken.trim());
    responseActive = false;
    awaitingFollowup = false;
    let deferFollowupFlush = false;
    if (wasFollowup) {
      if (response.status === "completed" && !wasSuppressed) {
        // A completed follow-up response confirms every item it carried as
        // spoken; a cancelled, failed or suppressed one returns them to the
        // queue so nothing goes missing.
        inflightFollowupItems.length = 0;
      } else {
        requeueUnconfirmedFollowups("followup_incomplete", {
          keepRelayItems: true,
        });
        // Do not flush here: retrying in the same tick would fight a barge-in
        // or playback hold and can loop against a server that keeps cancelling.
        // The requeued items flush on the next quiet moment, reply release or
        // session ready event.
        deferFollowupFlush = true;
      }
    }
    if (releaseAfterReply) {
      // A relayed item stays in the conversation only while it has not been
      // spoken: a cancelled relay is picked up by the next response, a spoken
      // one must not be relayed a second time.
      if (lastFollowupSpoken) {
        for (const meta of relayItemMeta.values()) {
          observe.emit("followup", {
            id: meta.id,
            text: meta.text,
            state: "spoken",
          });
        }
        deleteRelayItems();
      }
      if (replyHold) scheduleReplyRelease();
    }
    if (
      MANUAL_TURNS &&
      EXIT_AFTER_TURN &&
      turnCommitted &&
      response.status === "completed"
    ) {
      shutdown("probe_done");
    }
    if (followupRetryTimer) {
      clearTimeout(followupRetryTimer);
      followupRetryTimer = null;
    }
    log("response_done", {
      response_id: id,
      status: response.status ?? null,
      reason: response.status_details?.reason ?? null,
      output: Array.isArray(response.output)
        ? response.output.map(
            (item) => (item?.type ?? "?") + (item?.name ? `:${item.name}` : ""),
          )
        : [],
      usage: response.usage ?? null,
    });
    const outputItems = Array.isArray(response.output) ? response.output : [];
    const hasCall = outputItems.some(
      (item) => item && item.type === "function_call",
    );
    const answeredTurn = Boolean(
      lastCaller && lastCaller.itemId === answeredItemId,
    );
    if (
      !CONTROLLER_MODE &&
      response.status === "completed" &&
      spoken.trim() &&
      !hasCall &&
      pendingAskIds.size === 0 &&
      !releaseAfterReply &&
      !answeredTurn &&
      PROMISE_RE.test(spoken)
    ) {
      const runPromiseFallback = () => {
        const verdict = emitFallbackAsk(id);
        log("promise_without_call", { response_id: id, verdict });
        if (verdict === "wait")
          pendingPromiseCheck = { responseId: id, at: Date.now() };
      };
      if (ADDRESSEE.mode === "on" && turnItemId) {
        whenAddresseeSettled(turnItemId, runPromiseFallback, () => {
          log("promise_without_call", {
            response_id: id,
            verdict: "not_addressed",
          });
        });
      } else {
        runPromiseFallback();
      }
    }
    if (!deferFollowupFlush) flushFollowups();
    flushDeferredTurnResponse();
  } else if (type === "error") {
    log("fish_error", {
      code: event.error?.code ?? null,
      message: event.error?.message ?? null,
    });
  }
  if (sessionCapReached) maybeCloseCappedSession();
}

function scheduleReconnect(reason) {
  if (shuttingDown || idleDisconnected || blockedReason || reconnectTimer)
    return;
  reconnectAttempt += 1;
  const delay =
    Math.min(15000, 500 * 2 ** Math.min(6, reconnectAttempt - 1)) +
    Math.floor(Math.random() * 200);
  log("reconnect_scheduled", {
    attempt: reconnectAttempt,
    delay_ms: delay,
    reason,
  });
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

function enterIdleDisconnect() {
  if (shuttingDown || idleDisconnected || IDLE_DISCONNECT_MS <= 0) return;
  if (!sessionReady || !ws || ws.readyState !== WebSocket.OPEN) return;
  stopCreditPoll();
  clearMaxSessionTimers();
  sessionCapReached = false;
  idleDisconnected = true;
  sessionReady = false;
  wakeConnecting = false;
  wakeStartedAt = null;
  wakeAudioChunks = [];
  wakeAudioBytes = 0;
  wakeTracker.drop();
  turnTracker.drop();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const openSocket = ws;
  ws = null;
  const idleMs = Date.now() - lastSessionActivityAt;
  connectionState = "closed";
  try {
    if (openSocket) openSocket.close(1000, "idle_timeout");
  } catch {}
  log("idle_disconnect", {
    idle_ms: Math.round(idleMs),
    limit_ms: IDLE_DISCONNECT_MS,
  });
  emitState();
  emitListeningState({ force: true, reason: "idle_sleep" });
}

function wakeFromIdle(reason) {
  if (shuttingDown || blockedReason) return false;
  noteSessionActivity();
  if (
    !idleDisconnected &&
    sessionReady &&
    ws &&
    ws.readyState === WebSocket.OPEN
  ) {
    return true;
  }
  if (!idleDisconnected && ws && ws.readyState === WebSocket.CONNECTING) {
    return true;
  }
  idleDisconnected = false;
  wakeConnecting = true;
  wakeStartedAt = Date.now();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  log("idle_wake", { reason });
  emitListeningState({ force: true });
  connect();
  return true;
}

function checkIdleGuard() {
  if (shuttingDown || blockedReason || IDLE_DISCONNECT_MS <= 0) return;
  if (
    wakeConnecting &&
    wakeStartedAt !== null &&
    Date.now() - wakeStartedAt > WAKE_CONNECT_TIMEOUT_MS
  ) {
    idleDisconnected = true;
    wakeConnecting = false;
    wakeStartedAt = null;
    wakeAudioChunks = [];
    wakeAudioBytes = 0;
    wakeTracker.drop();
    turnTracker.drop();
    connectionState = "closed";
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    try {
      if (ws) ws.close(1000, "wake_timeout");
    } catch {}
    ws = null;
    sessionReady = false;
    log("wake_connect_timeout", { timeout_ms: WAKE_CONNECT_TIMEOUT_MS });
    emitState();
    emitListeningState({ force: true });
    return;
  }
  if (
    idleDisconnected ||
    !sessionReady ||
    !ws ||
    ws.readyState !== WebSocket.OPEN
  ) {
    return;
  }
  if (
    responseActive ||
    callerSpeaking ||
    replyHold ||
    followupResponsePending ||
    followups.length > 0 ||
    inflightFollowupItems.length > 0 ||
    pendingFollowup ||
    heldAskCalls.size > 0 ||
    pendingAskIds.size > 0 ||
    awaitingCommitResponse ||
    pendingTurnItemId !== null ||
    deferredTurnItemId !== null ||
    activeAudioRid !== null ||
    Date.now() < playbackMuteUntil ||
    turnTracker.state().speaking
  ) {
    return;
  }
  if (Date.now() - lastSessionActivityAt >= IDLE_DISCONNECT_MS) {
    enterIdleDisconnect();
  }
}

// ---------------------------------------------------------------------------
// Credit guard: local listening stays live while the paid WebSocket is paused
// by a credit floor, daily spend ceiling, session cap cooldown, or a failed
// credit check. Every pause closes the socket with code 1000 and rejoins the
// existing wake path so buffered speech replays on reconnect.
// ---------------------------------------------------------------------------

function guardMessage(phase, reason, detail = {}) {
  if (phase === "resumed") {
    if (reason === "max_session") {
      return "Voice resumed: session cooldown finished";
    }
    return "Voice resumed: Fish credit check passed";
  }
  if (reason === "credit_floor") {
    const minCredit = Number(
      detail.minCreditUsd ?? creditGuard.minCreditUsd,
    ).toFixed(2);
    const remaining = Number.isFinite(detail.credit)
      ? ` (available $${Number(detail.credit).toFixed(2)})`
      : "";
    return `Voice paused: Fish credit below $${minCredit} floor${remaining}`;
  }
  if (reason === "daily_budget") {
    const maxSpend = Number(
      detail.dailyMaxSpendUsd ?? creditGuard.dailyMaxSpendUsd,
    ).toFixed(2);
    return `Voice paused: daily Fish spend cap $${maxSpend} reached`;
  }
  if (reason === "max_session") {
    return `Voice paused: session cap ${Math.round(creditGuard.maxSessionSec)}s reached, cooldown ${Math.round(creditGuard.sessionCooldownSec)}s`;
  }
  return "Voice paused: Fish credit check unavailable";
}

function emitGuardEvent(phase, reason, detail = {}) {
  ipc({
    type: "guard",
    phase,
    reason,
    message: guardMessage(phase, reason, detail),
    at: new Date().toISOString(),
  });
}

function logBlockEntry(reason, detail = {}) {
  if (reason === "credit_floor") {
    log("credit_floor", {
      ...detail,
      min_credit_usd: creditGuard.minCreditUsd,
    });
  } else if (reason === "daily_budget") {
    log("daily_budget", {
      ...detail,
      daily_max_spend_usd: creditGuard.dailyMaxSpendUsd,
    });
  } else if (reason === "credit_check_unavailable") {
    log("credit_check_unavailable", { ...detail });
  }
}

function scheduleBlockedTimer(delayMs) {
  if (blockedTimer) clearTimeout(blockedTimer);
  blockedTimer = setTimeout(
    () => {
      blockedTimer = null;
      void onBlockedTimer();
    },
    Math.max(1, delayMs),
  );
  blockedTimer.unref?.();
}

function clearBlockedTimer() {
  if (blockedTimer) {
    clearTimeout(blockedTimer);
    blockedTimer = null;
  }
}

function stopCreditPoll() {
  if (creditPollTimer) {
    clearInterval(creditPollTimer);
    creditPollTimer = null;
  }
}

function clearMaxSessionTimers() {
  if (maxSessionTimer) {
    clearTimeout(maxSessionTimer);
    maxSessionTimer = null;
  }
  if (maxSessionGraceTimer) {
    clearTimeout(maxSessionGraceTimer);
    maxSessionGraceTimer = null;
  }
}

function enterBlocked(reason, detail = {}) {
  if (shuttingDown) return;
  const changed = blockedReason !== reason;
  blockedReason = reason;
  wakeConnecting = false;
  wakeStartedAt = null;
  sessionReady = false;
  responseActive = false;
  awaitingFollowup = false;
  callerSpeaking = false;
  activeAudioRid = null;
  suppressed.clear();
  connectionState = "closed";
  stopCreditPoll();
  clearMaxSessionTimers();
  sessionCapReached = false;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  wakeAudioChunks = [];
  wakeAudioBytes = 0;
  wakeTracker.drop();
  turnTracker.drop();
  emitState();
  if (changed) {
    logBlockEntry(reason, detail);
    emitGuardEvent("blocked", reason, detail);
  }
  clearBlockedTimer();
  if (reason === "max_session") {
    const cooldownMs = Math.max(0, creditGuard.sessionCooldownSec * 1000);
    blockedUntil = Date.now() + cooldownMs;
    log("max_session_block", { cooldown_ms: cooldownMs });
    scheduleBlockedTimer(cooldownMs);
  } else {
    blockedUntil = 0;
    scheduleBlockedTimer(Math.max(100, creditGuard.recheckMs));
  }
  emitListeningState({ force: true, reason });
}

function closeSessionForBlock(reason, detail = {}) {
  if (shuttingDown) return;
  const openSocket = ws;
  ws = null;
  enterBlocked(reason, detail);
  if (openSocket) {
    try {
      openSocket.close(1000, reason);
    } catch {}
  }
}

function onSpeechWhileBlocked() {
  if (!blockedReason) return;
  log("block_speech_queued", { reason: blockedReason });
  if (blockedReason === "max_session") {
    const remaining = blockedUntil - Date.now();
    if (remaining <= 0) {
      void attemptResumeFromBlock("local_speech");
    } else {
      scheduleBlockedTimer(remaining);
    }
    return;
  }
  void attemptResumeFromBlock("local_speech");
}

function resumeFromBlock(trigger, gate) {
  if (!blockedReason || shuttingDown) return;
  const previous = blockedReason;
  clearBlockedTimer();
  blockedReason = null;
  blockedUntil = 0;
  log("block_resume", {
    reason: previous,
    trigger,
    credit: gate.credit ?? null,
  });
  emitGuardEvent("resumed", previous, gate);
  wakeConnecting = true;
  wakeStartedAt = Date.now();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  emitListeningState({ force: true });
  void connect();
}

async function attemptResumeFromBlock(trigger) {
  if (!blockedReason || shuttingDown || resumeInFlight) return;
  if (blockedReason === "max_session" && Date.now() < blockedUntil) {
    scheduleBlockedTimer(blockedUntil - Date.now());
    return;
  }
  if (trigger === "local_speech" && Date.now() - lastResumeAttemptAt < 1000) {
    return;
  }
  lastResumeAttemptAt = Date.now();
  resumeInFlight = true;
  try {
    const forceRefresh = trigger === "recheck" || trigger === "local_speech";
    const gate = await creditGuard.beforeConnect({ forceRefresh });
    if (!blockedReason || shuttingDown) return;
    if (!gate.ok) {
      const nextReason = gate.reason ?? "credit_check_unavailable";
      if (nextReason !== blockedReason) {
        enterBlocked(nextReason, { ...gate });
      } else {
        scheduleBlockedTimer(Math.max(100, creditGuard.recheckMs));
      }
      return;
    }
    resumeFromBlock(trigger, gate);
  } finally {
    resumeInFlight = false;
  }
}

async function onBlockedTimer() {
  if (!blockedReason || shuttingDown) return;
  await attemptResumeFromBlock(
    blockedReason === "max_session" ? "cooldown_elapsed" : "recheck",
  );
}

function startCreditPoll() {
  stopCreditPoll();
  if (!creditGuard.enabled) return;
  creditPollTimer = setInterval(
    () => {
      void runCreditPoll();
    },
    Math.max(50, creditGuard.pollMs),
  );
  creditPollTimer.unref?.();
}

async function runCreditPoll() {
  if (shuttingDown || blockedReason || creditPollInFlight) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  creditPollInFlight = true;
  try {
    const result = await creditGuard.pollWhileOpen();
    if (shuttingDown || blockedReason) return;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (result.close === "credit_floor") {
      log("credit_floor_close", {
        remaining_credit: result.credit,
        min_credit_usd: creditGuard.minCreditUsd,
        spent_today_usd: result.spentTodayUsd,
      });
      closeSessionForBlock("credit_floor", result);
    } else if (result.close === "daily_budget") {
      log("daily_budget_close", {
        spent_today_usd: result.spentTodayUsd,
        daily_max_spend_usd: creditGuard.dailyMaxSpendUsd,
      });
      closeSessionForBlock("daily_budget", result);
    } else if (result.close === "credit_check_unavailable") {
      closeSessionForBlock("credit_check_unavailable", result);
    } else if (result.failures > 0) {
      log("credit_poll_failed", {
        failures: result.failures,
        error: result.error ?? null,
      });
    }
  } finally {
    creditPollInFlight = false;
  }
}

function startMaxSessionTimer() {
  if (maxSessionTimer) {
    clearTimeout(maxSessionTimer);
    maxSessionTimer = null;
  }
  if (!creditGuard.enabled || !(creditGuard.maxSessionSec > 0)) return;
  maxSessionTimer = setTimeout(
    () => {
      maxSessionTimer = null;
      onMaxSessionCap();
    },
    Math.max(10, creditGuard.maxSessionSec * 1000),
  );
  maxSessionTimer.unref?.();
}

function sessionWorkInFlight() {
  return Boolean(
    responseActive ||
    awaitingCommitResponse ||
    pendingTurnItemId !== null ||
    deferredTurnItemId !== null ||
    activeAudioRid !== null,
  );
}

function onMaxSessionCap() {
  if (shuttingDown || blockedReason || sessionCapReached) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  sessionCapReached = true;
  log("max_session_cap", { max_session_sec: creditGuard.maxSessionSec });
  maybeCloseCappedSession();
}

function maybeCloseCappedSession() {
  if (!sessionCapReached || shuttingDown || blockedReason || !ws) return;
  if (sessionWorkInFlight()) {
    if (!maxSessionGraceTimer) {
      maxSessionGraceTimer = setTimeout(() => {
        maxSessionGraceTimer = null;
        closeForMaxSession();
      }, MAX_SESSION_GRACE_MS);
      maxSessionGraceTimer.unref?.();
    }
    return;
  }
  closeForMaxSession();
}

function closeForMaxSession() {
  if (!sessionCapReached || shuttingDown || blockedReason) return;
  sessionCapReached = false;
  if (maxSessionGraceTimer) {
    clearTimeout(maxSessionGraceTimer);
    maxSessionGraceTimer = null;
  }
  log("max_session_close", {
    max_session_sec: creditGuard.maxSessionSec,
    cooldown_sec: creditGuard.sessionCooldownSec,
  });
  closeSessionForBlock("max_session", {
    max_session_sec: creditGuard.maxSessionSec,
    cooldown_sec: creditGuard.sessionCooldownSec,
  });
}

async function connect() {
  if (shuttingDown || blockedReason) return;
  if (
    ws &&
    (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
  )
    return;
  if (connectPending) return;
  connectPending = true;
  let gate;
  try {
    gate = await creditGuard.beforeConnect();
  } finally {
    connectPending = false;
  }
  if (shuttingDown || blockedReason) return;
  if (!gate.ok) {
    enterBlocked(gate.reason, { ...gate });
    return;
  }
  if (
    ws &&
    (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
  )
    return;
  replayedForConnection = false;
  responseActive = false;
  awaitingFollowup = false;
  callerSpeaking = false;
  replyHold = false;
  followupResponsePending = false;
  lastFollowupSpoken = false;
  awaitingCommitResponse = false;
  turnCommitted = false;
  uncommittedBytes = 0;
  addresseeByItem.clear();
  addresseeWaiting.clear();
  turnResponseByItem.clear();
  turnItemByResponse.clear();
  addresseeSuppressed.clear();
  speakerByItem.clear();
  pendingCommitSpeaker = null;
  pendingTurnItemId = null;
  turnTracker.drop();
  requeueUnconfirmedFollowups("reconnect");
  pendingSystemItems.length = 0;
  relayItemIds.length = 0;
  relayItemMeta.clear();
  seenSystemItems.clear();
  pendingFollowup = null;
  relayItemsAwaitingAdd = 0;
  heldRelayReleasedAt = 0;
  deferredTurnItemId = null;
  clearDeferredTurnTimer();
  askItemById.clear();
  answeredItemId = null;
  if (relayItemTimer) {
    clearTimeout(relayItemTimer);
    relayItemTimer = null;
  }
  for (const held of heldAskCalls.values()) clearTimeout(held.timer);
  heldAskCalls.clear();
  if (replyHoldTimer) {
    clearTimeout(replyHoldTimer);
    replyHoldTimer = null;
  }
  capturingTurn = false;
  turnPcm = null;
  preRoll = Buffer.alloc(0);
  sessionReady = false;
  activeAudioRid = null;
  playbackRid = null;
  playbackSpan = null;
  traceByResponse.clear();
  responseT0.clear();
  responseFirstTokenAt.clear();
  stopCreditPoll();
  clearMaxSessionTimers();
  sessionCapReached = false;
  connectionState = "connecting";
  emitState();
  const sock = new WebSocket(FISH_URL, {
    headers: { Authorization: `Bearer ${key}` },
    perMessageDeflate: false,
  });
  ws = sock;
  sock.on("open", () => {
    if (ws !== sock) return;
    if (shuttingDown) {
      try {
        sock.close(1000, "voice stop");
      } catch {}
      return;
    }
    lastPongAt = Date.now();
    log("ws_open");
    connectionState = "open";
    emitState();
    startCreditPoll();
    startMaxSessionTimer();
    // session.update carries the language, so re-read config.json before it is
    // sent: a change made while disconnected applies to this connection.
    currentAddresseeConfig();
    sendSessionUpdate();
  });
  sock.on("pong", () => {
    if (ws === sock) lastPongAt = Date.now();
  });
  sock.on("message", (raw) => {
    if (ws !== sock) return;
    handleEvent(raw);
  });
  sock.on("error", (err) => {
    log("ws_error", { message: String(err) });
  });
  sock.on("unexpected-response", (_req, res) => {
    const status = res.statusCode ?? 0;
    const errCode = String(res.headers?.["x-fish-error-code"] ?? "").slice(
      0,
      80,
    );
    let body = "";
    let finished = false;
    const finishResponse = () => {
      if (finished) return;
      finished = true;
      clearTimeout(responseFallbackTimer);
      try {
        res.destroy();
      } catch {}
      log("ws_unexpected_response", {
        status,
        errorCode: errCode || null,
      });
      if (status === 401 || status === 402 || status === 403) {
        let message;
        if (status === 402 && errCode === "api_key_spend_limit_exceeded") {
          message =
            "Fish Realtime stopped at API key spend limit (HTTP 402 api_key_spend_limit_exceeded).";
        } else if (status === 402) {
          message =
            "Fish Realtime API credit exhausted (HTTP 402 insufficient_balance); top up API credit or check billing before restarting voice.";
        } else if (status === 401) {
          message =
            "Fish Realtime rejected the API key (HTTP 401 invalid key).";
        } else {
          message = `Fish Realtime refused connection (HTTP ${status}${errCode ? ` ${errCode}` : ""}).`;
        }
        ipc({ type: "fatal", message });
        shutdown("handshake_refused", 3);
      }
    };
    const responseFallbackTimer = setTimeout(finishResponse, 800);
    responseFallbackTimer.unref?.();
    res.on("data", (chunk) => {
      if (body.length < 2048) body += chunk.toString("utf8");
    });
    res.on("end", finishResponse);
    res.on("error", finishResponse);
  });
  sock.on("close", (code, reasonBuf) => {
    const reason = reasonBuf?.toString?.() ?? "";
    log("ws_close", { code, reason, shuttingDown });
    if (ws === sock) ws = null;
    sessionReady = false;
    responseActive = false;
    awaitingFollowup = false;
    callerSpeaking = false;
    activeAudioRid = null;
    suppressed.clear();
    stopCreditPoll();
    clearMaxSessionTimers();
    sessionCapReached = false;
    if (!shuttingDown) requeueUnconfirmedFollowups("ws_close");
    if (ws === null) {
      connectionState = "closed";
      emitState();
    }
    if (shuttingDown) return;
    if (idleDisconnected) {
      connectionState = "closed";
      emitState();
      return;
    }
    if (blockedReason) {
      connectionState = "closed";
      emitState();
      return;
    }
    if (code === 4002) {
      ipc({
        type: "fatal",
        message:
          "Fish Realtime stopped at API key spend limit (close 4002 spend_limit).",
      });
      log("spend_limit_stop", { code });
      shutdown("spend_limit", 0);
      return;
    }
    if (code === 4008) {
      ipc({
        type: "fatal",
        message:
          "Fish Realtime ephemeral token reached its duration limit (4008).",
      });
      shutdown("ephemeral_expired", 3);
      return;
    }
    scheduleReconnect(String(code ?? "close"));
  });
}

function audioAlive(proc) {
  return Boolean(proc && proc.exitCode === null && proc.signalCode === null);
}

let shutdownExitTimer = null;
let shutdownExitCode = 0;

function maybeExitAfterShutdown() {
  if (!shuttingDown || shutdownExitTimer) return;
  if (audioAlive(mic) || audioAlive(player)) return;
  shutdownExitTimer = setTimeout(() => process.exit(shutdownExitCode), 20);
  shutdownExitTimer.unref?.();
}

function shutdown(reason, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  shutdownExitCode = exitCode;
  log("shutdown", { reason, exitCode });
  connectionState = "closed";
  emitState();
  emitListeningState({ force: true, reason: "shutdown" });
  observe.close();
  if (micWatchdogTimer) clearInterval(micWatchdogTimer);
  if (idleGuardTimer) clearInterval(idleGuardTimer);
  if (listeningReportTimer) clearInterval(listeningReportTimer);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (blockedTimer) clearTimeout(blockedTimer);
  stopCreditPoll();
  clearMaxSessionTimers();
  if (followupRetryTimer) clearTimeout(followupRetryTimer);
  if (replyHoldTimer) clearTimeout(replyHoldTimer);
  replyHold = false;
  followupResponsePending = false;
  capturingTurn = false;
  turnPcm = null;
  pendingAskIds.clear();
  followups.length = 0;
  inflightFollowupItems.length = 0;
  pendingFollowup = null;
  relayItemsAwaitingAdd = 0;
  deferredTurnItemId = null;
  heldRelayReleasedAt = 0;
  clearDeferredTurnTimer();
  askItemById.clear();
  answeredItemId = null;
  for (const held of heldAskCalls.values()) clearTimeout(held.timer);
  heldAskCalls.clear();
  if (relayItemTimer) clearTimeout(relayItemTimer);
  try {
    if (ws && ws.readyState === WebSocket.OPEN) ws.close(1000, "voice stop");
  } catch {}
  try {
    if (audioAlive(mic)) mic.kill("SIGTERM");
  } catch {}
  try {
    if (audioAlive(player)) player.kill("SIGTERM");
  } catch {}
  setTimeout(() => {
    try {
      if (audioAlive(mic)) mic.kill("SIGKILL");
    } catch {}
    try {
      if (audioAlive(player)) player.kill("SIGKILL");
    } catch {}
  }, 700).unref?.();
  setTimeout(() => process.exit(shutdownExitCode), 1600).unref?.();
  maybeExitAfterShutdown();
}

const OWNER_ONLY_CAPABILITIES = new Set([
  "act",
  "voice_control",
  "grant",
  "enroll",
]);

function validPersonId(value) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    !/\s/.test(value.trim()) &&
    value.trim() !== "unknown"
  );
}

function handleEnrollSpeaker(msg) {
  const personId = typeof msg.personId === "string" ? msg.personId.trim() : "";
  const name = typeof msg.name === "string" ? msg.name.trim() : "";
  const candidateId =
    typeof msg.candidateId === "string" ? msg.candidateId.trim() : "";
  const reply = {
    type: "enroll_result",
    ok: false,
    personId: personId || null,
    name: name || null,
  };
  if (!validPersonId(personId)) {
    ipc({ ...reply, error: "invalid_person_id" });
    return;
  }
  if (!name) {
    ipc({ ...reply, error: "invalid_name" });
    return;
  }
  const centroid = unknownSpeakers.centroid(candidateId);
  if (!centroid) {
    ipc({ ...reply, error: "unknown_candidate" });
    return;
  }
  if (!voiceMemory) {
    ipc({ ...reply, error: "voice_memory_unavailable" });
    return;
  }
  try {
    voiceMemory.enrollPerson(personId, name, centroid, { by: "owner" });
    if (msg.readStatus === true) {
      voiceMemory.grant(personId, "read_status", { by: "owner" });
    }
    refreshSpeakerCentroids();
    unknownSpeakers.forget(candidateId);
    log("speaker_enrolled", {
      candidate_id: candidateId,
      person_id: personId,
      read_status: msg.readStatus === true,
    });
    ipc({ type: "enroll_result", ok: true, personId, name });
    publishSpeakerCandidates();
  } catch (err) {
    ipc({
      ...reply,
      error: String(err?.message ?? err).slice(0, 200),
    });
  }
}

function handleForgetCandidate(msg) {
  const candidateId =
    typeof msg.candidateId === "string" ? msg.candidateId.trim() : "";
  const reply = {
    type: "forget_result",
    ok: false,
    candidateId: candidateId || null,
  };
  if (!candidateId || !unknownSpeakers.forget(candidateId)) {
    ipc({ ...reply, error: "unknown_candidate" });
    return;
  }
  log("speaker_candidate_forgotten", { candidate_id: candidateId });
  ipc({ ...reply, ok: true });
  publishSpeakerCandidates();
}

function handleCapabilityCommand(msg, action) {
  const personId = typeof msg.personId === "string" ? msg.personId.trim() : "";
  const capability =
    typeof msg.capability === "string" ? msg.capability.trim() : "";
  const reply = {
    type: "capability_result",
    ok: false,
    action,
    personId: personId || null,
    capability: capability || null,
  };
  if (!validPersonId(personId)) {
    ipc({ ...reply, error: "invalid_person_id" });
    return;
  }
  if (!CAPABILITIES.includes(capability)) {
    ipc({ ...reply, error: "unknown_capability" });
    return;
  }
  if (
    action === "grant" &&
    OWNER_ONLY_CAPABILITIES.has(capability) &&
    personId !== "owner"
  ) {
    ipc({ ...reply, reason: "owner_only", error: "owner_only" });
    return;
  }
  if (!voiceMemory) {
    ipc({ ...reply, error: "voice_memory_unavailable" });
    return;
  }
  try {
    if (action === "grant") {
      voiceMemory.grant(personId, capability, { by: "owner" });
    } else {
      voiceMemory.revoke(personId, capability, { by: "owner" });
    }
    log("capability_changed", {
      action,
      person_id: personId,
      capability,
    });
    ipc({ ...reply, ok: true });
  } catch (err) {
    ipc({ ...reply, error: String(err?.message ?? err).slice(0, 200) });
  }
}

readline
  .createInterface({ input: process.stdin })
  .on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.type === "answer") handleAnswer(msg);
    else if (msg.type === "say") handleSay(msg);
    else if (msg.type === "notice") handleNotice(msg);
    else if (msg.type === "stop") shutdown("parent_stop");
    else if (msg.type === "enroll_speaker") handleEnrollSpeaker(msg);
    else if (msg.type === "forget_candidate") handleForgetCandidate(msg);
    else if (msg.type === "grant_capability")
      handleCapabilityCommand(msg, "grant");
    else if (msg.type === "revoke_capability")
      handleCapabilityCommand(msg, "revoke");
  })
  .on("close", () => shutdown("parent_eof"));

process.on("SIGTERM", () => shutdown("sigterm"));
process.on("SIGINT", () => shutdown("sigint"));
process.on("SIGHUP", () => shutdown("sighup"));

initSpeakerId();
if (INPUT_FILE) {
  startInputFile();
} else if (!NO_AUDIO) {
  startPlayer();
  startMic();
}
for (const problem of VOICE_CONFIG.invalid) {
  log("voice_config_invalid", {
    path: VOICE_CONFIG.path,
    ...problem,
  });
}
log("voice_config", {
  addressee: ADDRESSEE.mode,
  addresseeArm: ADDRESSEE.arm,
  calibration: CALIBRATION,
  language: LANGUAGE,
  speakerCosineThreshold: VOICE_CONFIG.values.speakerCosineThreshold,
  speakerMarginThreshold: VOICE_CONFIG.values.speakerMarginThreshold,
  source: VOICE_CONFIG.sources,
  file: VOICE_CONFIG.present ? VOICE_CONFIG.path : null,
});
log("started", {
  url: FISH_URL,
  mic: INPUT_FILE ?? MIC_DEVICE,
  speaker_id: speakerStatus,
  reply_priority: REPLY_PRIORITY,
  turn_mode: TURN_MODE,
  vad: MANUAL_TURNS ? VAD : null,
  systemone: {
    mode: SYSTEMONE.mode,
    reason: SYSTEMONE.reason,
    url: SYSTEMONE.url,
    model: SYSTEMONE.model,
    ask_at: SYSTEMONE.askAt,
    defer_below: SYSTEMONE.deferBelow,
    timeout_ms: SYSTEMONE.timeoutMs,
    has_key: Boolean(SYSTEMONE.key),
  },
  addressee: {
    mode: ADDRESSEE.mode,
    reason: ADDRESSEE.reason,
    arm: ADDRESSEE.arm,
    url: ADDRESSEE.url,
    model: ADDRESSEE.model,
    addressed_at: ADDRESSEE.addressedAt,
    suppress_below: ADDRESSEE.suppressBelow,
    timeout_ms: ADDRESSEE.timeoutMs,
    has_key: Boolean(ADDRESSEE.key),
  },
});
emitState(true);
const existingCandidates = unknownSpeakers.candidates();
if (existingCandidates.length > 0) {
  ipc({ type: "speaker_candidates", candidates: existingCandidates });
}
void connect();
micWatchdogTimer = setInterval(checkMicWatchdog, 1000);
micWatchdogTimer.unref?.();
listeningReportTimer = setInterval(() => emitListeningState(), 5000);
listeningReportTimer.unref?.();
if (IDLE_DISCONNECT_MS > 0) {
  idleGuardTimer = setInterval(
    checkIdleGuard,
    Math.min(5000, Math.max(500, Math.floor(IDLE_DISCONNECT_MS / 4))),
  );
  idleGuardTimer.unref?.();
}
setInterval(() => {
  currentAddresseeConfig();
  log("heartbeat", {
    ws: ws ? ws.readyState : null,
    session_ready: sessionReady,
    response_active: responseActive,
    caller_speaking: callerSpeaking,
    reply_hold: replyHold,
    speaker_available: speakerStatus.available,
    turn_mode: TURN_MODE,
    listening: currentMicListening(),
    idle_sleeping: idleDisconnected,
    blocked_reason: blockedReason,
    spent_today_usd: creditGuard.enabled
      ? (creditGuard.snapshot()?.spentTodayUsd ?? null)
      : null,
    credit_remaining_usd: creditGuard.enabled
      ? (creditGuard.snapshot()?.lastCredit ?? null)
      : null,
    mic_backend: micBackend,
    mic_bytes: micBytesTotal - heartbeatMicBytes,
    appended_bytes: appendedBytes - heartbeatAppendedBytes,
    uncommitted_bytes: uncommittedBytes,
    since_turn_event_ms: Date.now() - lastTurnEventAt,
  });
  heartbeatAppendedBytes = appendedBytes;
  heartbeatMicBytes = micBytesTotal;
}, 15000).unref?.();

// A half-open socket keeps readyState OPEN while nothing reaches the server:
// ping every 15 s and reconnect when no pong has come back for 45 s.
pingTimer = setInterval(() => {
  if (shuttingDown || !ws || ws.readyState !== WebSocket.OPEN) return;
  if (lastPongAt && Date.now() - lastPongAt > 45000) {
    log("ws_stale", { since_pong_ms: Date.now() - lastPongAt });
    try {
      ws.terminate();
    } catch {}
    return;
  }
  try {
    ws.ping();
  } catch {}
}, 15000);
pingTimer.unref?.();
