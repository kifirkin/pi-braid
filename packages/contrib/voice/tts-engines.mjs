// TTS engines for the local voice child. Three engines share one contract
// (`speak`, `flush`, `isActive`, `shutdown`) so the session loop and the
// barge-in/echo gate do not know which backend produced the audio:
//
// - `createSupertonicTts` synthesizes sentences locally through sherpa-onnx
//   OfflineTts (Supertonic 3), with Piper as its fallback when the model is
//   missing or synthesis throws.
// - `createFishHttpTts` streams natural voice from Fish over HTTP with a hard
//   daily byte budget and a local fallback engine.
// - `createVoiceTtsPipeline` picks the provider's engine and fans flush,
//   isActive and shutdown out to every engine that was constructed.
//
// Every engine writes 24 kHz mono s16le PCM to the injected player (or only
// counts bytes when player is null), resolves every speak() promise, and
// discards late async audio after flush through an epoch token.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const RATE = 24000;
const CYRILLIC_RE = /[\u0400-\u04FF]/u;

function clipError(err) {
  return String(err?.message ?? err).slice(0, 200);
}

/** Linear-interpolation resample of mono s16le PCM to the 24 kHz player rate. */
export function resampleS16To24k(pcm, fromRate, toRate = RATE) {
  if (!pcm || pcm.length < 2) return Buffer.alloc(0);
  const inSamples = Math.floor(pcm.length / 2);
  if (fromRate === toRate) return Buffer.from(pcm.subarray(0, inSamples * 2));
  const outSamples = Math.max(1, Math.round((inSamples * toRate) / fromRate));
  const out = Buffer.alloc(outSamples * 2);
  const ratio = fromRate / toRate;
  for (let i = 0; i < outSamples; i++) {
    const position = i * ratio;
    const index = Math.floor(position);
    const fraction = position - index;
    const a = pcm.readInt16LE(Math.min(index, inSamples - 1) * 2);
    const b = index + 1 < inSamples ? pcm.readInt16LE((index + 1) * 2) : a;
    const value = Math.max(
      -32768,
      Math.min(32767, Math.round(a + (b - a) * fraction)),
    );
    out.writeInt16LE(value, i * 2);
  }
  return out;
}

/** Split reply text into natural sentences, keeping order. */
export function splitSentences(text) {
  return String(text ?? "")
    .split(/(?<=[.!?…])\s+|\n+/u)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

function languageForSentence(sentence, fallbackLang) {
  if (CYRILLIC_RE.test(String(sentence ?? ""))) return "ru";
  return String(fallbackLang ?? "")
    .toLowerCase()
    .startsWith("ru")
    ? "ru"
    : "en";
}

function floatSamplesToS16(samples) {
  const out = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(
      -32768,
      Math.min(32767, Math.round(Number(samples[i] || 0) * 32767)),
    );
    out.writeInt16LE(value, i * 2);
  }
  return out;
}

function emptyStats(lang, text, reason = "empty") {
  return {
    lang,
    chars: String(text ?? "").length,
    reason,
    firstByteMs: null,
    bytes: 0,
    sampleRate: RATE,
    audioMs: 0,
  };
}

// ── Shared serial utterance runtime ─────────────────────────────────────────

function createEngineCore({
  engine,
  log,
  now,
  player,
  idleMs,
  firstByteTimeoutMs,
  echoTailMs,
  maxUtteranceMs,
  statsSampleRate = RATE,
  onFirstByteTimeout = null,
  onFlush = null,
  onShutdown = null,
  isActiveExtra = null,
  run,
}) {
  const queue = [];
  let utterance = null;
  let tailUntil = 0;
  let epoch = 0;

  function clearTimer(utt, key) {
    if (!utt?.timers?.[key]) return;
    clearTimeout(utt.timers[key]);
    utt.timers[key] = null;
  }

  function clearTimers(utt) {
    if (!utt?.timers) return;
    for (const key of Object.keys(utt.timers)) clearTimer(utt, key);
  }

  function statsFor(done, reason, extra = {}) {
    return {
      lang: done.lang,
      chars: done.chars,
      reason,
      firstByteMs:
        done.firstAt === null
          ? null
          : Math.round(done.firstAt - done.startedAt),
      genMs: Math.round((done.lastAt ?? now()) - done.startedAt),
      bytes: done.bytes,
      sampleRate: done.sampleRate,
      audioMs: Math.round((done.bytes / 2 / RATE) * 1000),
      ...extra,
    };
  }

  function isCurrent(utt) {
    return (
      Boolean(utt) && utterance === utt && utt.token === epoch && !utt.settled
    );
  }

  function release(utt, reason) {
    if (utterance !== utt) return;
    utterance = null;
    tailUntil =
      reason === "flushed" || reason === "shutdown" ? 0 : now() + echoTailMs;
  }

  function settle(utt, reason, extra = {}) {
    if (!utt || utt.settled) return;
    utt.settled = true;
    clearTimers(utt);
    try {
      utt.cleanup?.();
    } catch {
      // cleanup is best-effort after the utterance has settled
    }
    release(utt, reason);
    utt.resolve(statsFor(utt, reason, extra));
    if (reason !== "shutdown") pump();
  }

  function settleWith(utt, payload) {
    if (!utt || utt.settled) return;
    utt.settled = true;
    clearTimers(utt);
    try {
      utt.cleanup?.();
    } catch {
      // cleanup is best-effort after the utterance has settled
    }
    release(utt, "idle");
    utt.resolve(payload);
    pump();
  }

  function armIdle(utt) {
    clearTimer(utt, "idle");
    utt.timers.idle = setTimeout(() => {
      utt.timers.idle = null;
      if (!isCurrent(utt) || utt.synthesizing) return;
      settle(utt, "idle");
    }, idleMs);
  }

  function settleIdleIfDone(utt) {
    if (!isCurrent(utt) || utt.synthesizing) return;
    if (utt.lastAt === null) {
      settle(utt, "idle");
      return;
    }
    const elapsed = now() - utt.lastAt;
    if (elapsed >= idleMs) {
      settle(utt, "idle");
      return;
    }
    clearTimer(utt, "idle");
    utt.timers.idle = setTimeout(() => {
      utt.timers.idle = null;
      if (isCurrent(utt) && !utt.synthesizing) settle(utt, "idle");
    }, idleMs - elapsed);
  }

  function noteWrite(utt, pcm) {
    if (!isCurrent(utt) || !pcm?.length) return;
    const at = now();
    if (utt.firstAt === null) {
      utt.firstAt = at;
      clearTimer(utt, "firstByte");
      log("tts_first_byte", {
        engine,
        lang: utt.lang,
        ms: at - utt.startedAt,
      });
    }
    utt.bytes += pcm.length;
    utt.lastAt = at;
    if (player) player.write(pcm);
    armIdle(utt);
  }

  function pump() {
    if (utterance || queue.length === 0) return;
    const item = queue.shift();
    const utt = {
      text: item.text,
      lang: item.lang,
      chars: item.text.length,
      startedAt: now(),
      firstAt: null,
      lastAt: null,
      bytes: 0,
      sampleRate: statsSampleRate,
      resolve: item.resolve,
      settled: false,
      synthesizing: true,
      token: epoch,
      controller: null,
      cleanup: null,
      timers: { firstByte: null, idle: null, ceiling: null },
    };
    utterance = utt;
    utt.timers.firstByte = setTimeout(() => {
      utt.timers.firstByte = null;
      if (!isCurrent(utt) || utt.firstAt !== null) return;
      log("tts_no_audio", { engine, lang: utt.lang });
      if (onFirstByteTimeout) onFirstByteTimeout(utt);
      else settle(utt, "first_byte", { error: "first_byte_timeout" });
    }, firstByteTimeoutMs);
    utt.timers.ceiling = setTimeout(() => {
      utt.timers.ceiling = null;
      if (!isCurrent(utt)) return;
      try {
        utt.controller?.abort?.();
      } catch {
        // aborting an already-finished request is harmless
      }
      settle(utt, "max_duration");
    }, maxUtteranceMs);
    api.run(api, utt, item).catch((err) => {
      if (!isCurrent(utt)) return;
      log("tts_error", { engine, error: clipError(err) });
      settle(utt, "error", { error: `${engine}_error` });
    });
  }

  const api = {
    run,
    clearTimers,
    isCurrent,
    statsFor,
    settle,
    settleWith,
    settleIdleIfDone,
    noteWrite,
  };

  function speak(text, { lang = "en" } = {}) {
    const clean = String(text ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 4000);
    if (!clean) return Promise.resolve(emptyStats(lang, ""));
    return new Promise((resolve) => {
      queue.push({ text: clean, lang, resolve });
      pump();
    });
  }

  function flush() {
    epoch += 1;
    const done = utterance;
    utterance = null;
    clearTimers(done);
    try {
      done?.cleanup?.();
    } catch {
      // aborting the active request is best-effort
    }
    tailUntil = 0;
    if (done && !done.settled) {
      done.settled = true;
      done.resolve(statsFor(done, "flushed"));
    }
    try {
      player?.flush?.();
    } catch {
      // player flush is best-effort; the promise is already resolved
    }
    try {
      onFlush?.();
    } catch {
      // fallback flush must not block barge-in
    }
    pump();
  }

  function shutdown() {
    epoch += 1;
    const done = utterance;
    utterance = null;
    clearTimers(done);
    try {
      done?.cleanup?.();
    } catch {
      // aborting the active request is best-effort
    }
    tailUntil = 0;
    if (done && !done.settled) {
      done.settled = true;
      done.resolve(statsFor(done, "shutdown"));
    }
    queue.length = 0;
    try {
      player?.stop?.();
    } catch {
      // player shutdown is best-effort
    }
    try {
      onShutdown?.();
    } catch {
      // fallback shutdown is best-effort
    }
  }

  return {
    speak,
    flush,
    shutdown,
    isActive: () =>
      Boolean(utterance) || now() < tailUntil || Boolean(isActiveExtra?.()),
  };
}

// ── Supertonic local TTS (sherpa-onnx OfflineTts) ───────────────────────────

export const SUPERTONIC_MODEL_FILES = Object.freeze({
  durationPredictor: "duration_predictor.int8.onnx",
  textEncoder: "text_encoder.int8.onnx",
  vectorEstimator: "vector_estimator.int8.onnx",
  vocoder: "vocoder.int8.onnx",
  ttsJson: "tts.json",
  unicodeIndexer: "unicode_indexer.bin",
  voiceStyle: "voice.bin",
});

export function resolveSupertonicFiles(modelDir) {
  if (!modelDir) return null;
  const paths = {};
  const missing = [];
  for (const [key, name] of Object.entries(SUPERTONIC_MODEL_FILES)) {
    const file = join(modelDir, name);
    paths[key] = file;
    if (!existsSync(file)) missing.push(name);
  }
  return { ...paths, missing };
}

function makeGenerationConfig(sherpa, { sid, speed, lang }) {
  const args = { sid, speed, numSteps: 8, extra: { lang } };
  if (typeof sherpa?.GenerationConfig === "function") {
    return new sherpa.GenerationConfig(args);
  }
  return args;
}

export function createSupertonicTts({
  sherpa = null,
  modelDir,
  sid = 0,
  speed = 1.0,
  threads = 4,
  player = null,
  idleMs = 700,
  firstByteTimeoutMs = 15000,
  echoTailMs = 350,
  maxUtteranceMs = 60000,
  piperFallback = null,
  synthesizeImpl = null,
  log = () => {},
  now = () => Date.now(),
} = {}) {
  let engine = null;

  function ensureEngine() {
    if (engine) return engine;
    const files = resolveSupertonicFiles(modelDir);
    if (!files || files.missing.length > 0) {
      const missing = files?.missing ?? [];
      throw new Error(
        `Supertonic model files missing in ${modelDir}: ${missing.join(", ")}`,
      );
    }
    if (typeof sherpa?.OfflineTts !== "function") {
      throw new Error("sherpa-onnx-node OfflineTts is not available");
    }
    engine = new sherpa.OfflineTts({
      model: {
        supertonic: {
          durationPredictor: files.durationPredictor,
          textEncoder: files.textEncoder,
          vectorEstimator: files.vectorEstimator,
          vocoder: files.vocoder,
          ttsJson: files.ttsJson,
          unicodeIndexer: files.unicodeIndexer,
          voiceStyle: files.voiceStyle,
        },
        numThreads: threads,
        provider: "cpu",
        debug: 0,
      },
      maxNumSentences: 1,
    });
    log("supertonic_ready", { model_dir: modelDir, provider: "cpu" });
    return engine;
  }

  async function delegatePiper(api, utt, item, reason) {
    if (!api.isCurrent(utt)) return;
    api.clearTimers(utt);
    if (!piperFallback || typeof piperFallback.speak !== "function") {
      api.settle(utt, "error", { error: reason });
      return;
    }
    log("tts_fallback", { engine: "supertonic", reason });
    let result;
    try {
      result = await piperFallback.speak(item.text, { lang: item.lang });
    } catch (err) {
      result = { reason: "error", error: clipError(err) };
    }
    if (!api.isCurrent(utt)) return;
    api.settleWith(utt, {
      lang: utt.lang,
      chars: utt.chars,
      ...(result ?? {}),
      fallback: true,
      fallbackReason: reason,
    });
  }

  async function run(api, utt, item) {
    let tts;
    try {
      tts = ensureEngine();
    } catch (err) {
      log("tts_supertonic_unavailable", {
        reason: "model_unavailable",
        error: clipError(err),
      });
      await delegatePiper(api, utt, item, "model_unavailable");
      return;
    }
    const sentences = splitSentences(item.text);
    if (sentences.length === 0) {
      api.settle(utt, "empty");
      return;
    }
    try {
      for (const sentence of sentences) {
        if (!api.isCurrent(utt)) return;
        const lang = languageForSentence(sentence, item.lang);
        const generationConfig = makeGenerationConfig(sherpa, {
          sid,
          speed,
          lang,
        });
        const audio =
          typeof synthesizeImpl === "function"
            ? await synthesizeImpl({
                text: sentence,
                lang,
                generationConfig,
                tts,
                modelDir,
              })
            : await Promise.resolve(
                tts.generate({ text: sentence, generationConfig }),
              );
        if (!api.isCurrent(utt)) return;
        const samples = audio?.samples;
        if (!samples || samples.length === 0) {
          log("tts_empty_audio", {
            engine: "supertonic",
            lang,
            sentence_chars: sentence.length,
          });
          continue;
        }
        const sourceRate =
          Number(audio?.sampleRate) > 0 ? Number(audio.sampleRate) : RATE;
        utt.sampleRate = sourceRate;
        const pcm16 = floatSamplesToS16(samples);
        api.noteWrite(utt, resampleS16To24k(pcm16, sourceRate, RATE));
      }
      if (!api.isCurrent(utt)) return;
      utt.synthesizing = false;
      api.settleIdleIfDone(utt);
    } catch (err) {
      if (!api.isCurrent(utt)) return;
      log("tts_error", { engine: "supertonic", error: clipError(err) });
      if (utt.bytes === 0) {
        await delegatePiper(api, utt, item, "supertonic_error");
        return;
      }
      log("tts_stream_cut", { engine: "supertonic", bytes: utt.bytes });
      api.settle(utt, "stream_cut", { error: "supertonic_error" });
    }
  }

  const core = createEngineCore({
    engine: "supertonic",
    log,
    now,
    player,
    idleMs,
    firstByteTimeoutMs,
    echoTailMs,
    maxUtteranceMs,
    onFlush: () => piperFallback?.flush?.(),
    onShutdown: () => piperFallback?.shutdown?.(),
    isActiveExtra: () => piperFallback?.isActive?.(),
    run,
  });
  return { ...core, voices: ["supertonic"] };
}

// ── Fish HTTP TTS with daily spend ledger and local fallback ────────────────

export const FISH_TTS_URL = "https://api.fish.audio/v1/tts";

export const FISH_TTS_DEFAULTS = Object.freeze({
  model: "s3-pro",
  referenceId: "8ff3d6856bb34a839a0aba13485b3721",
  latency: "balanced",
  speed: 1.0,
  dailyBudgetUsd: 0.25,
  priceUsdPerMBytes: 15,
  timeoutMs: 10000,
  cooldownMs: 15000,
});

export function utcDay(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function estimateUsd(bytes, priceUsdPerMBytes) {
  return ((Number(bytes) || 0) * priceUsdPerMBytes) / 1_000_000;
}

function raceAbort(promise, signal) {
  return new Promise((resolve, reject) => {
    const abortError = () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      return err;
    };
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(abortError());
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener?.("abort", onAbort);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener?.("abort", onAbort);
        reject(err);
      },
    );
  });
}

function toBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (typeof chunk === "string") return Buffer.from(chunk, "binary");
  return Buffer.from(chunk ?? []);
}

async function* readResponseBody(body, signal) {
  if (!body) return;
  if (typeof body.getReader === "function") {
    const reader = body.getReader();
    try {
      while (true) {
        const step = await raceAbort(reader.read(), signal);
        if (step?.done) break;
        if (step?.value) yield step.value;
      }
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        // lock release is best-effort after abort
      }
    }
    return;
  }
  if (typeof body[Symbol.asyncIterator] === "function") {
    const iterator = body[Symbol.asyncIterator]();
    try {
      while (true) {
        const step = await raceAbort(iterator.next(), signal);
        if (step?.done) break;
        if (step?.value) yield step.value;
      }
    } finally {
      try {
        await iterator.return?.();
      } catch {
        // iterator teardown is best-effort after abort
      }
    }
    return;
  }
  if (typeof body === "object" && typeof body.length === "number") {
    yield body;
  }
}

let tempSeq = 0;

function createLedgerStore({ ledgerPath, log, now }) {
  let memory = { day: null, bytes: 0, requests: 0 };

  function readDay(today) {
    if (!ledgerPath) {
      if (memory.day !== today) memory = { day: today, bytes: 0, requests: 0 };
      return { ...memory };
    }
    let raw;
    try {
      raw = readFileSync(ledgerPath, "utf8");
    } catch {
      return { day: today, bytes: 0, requests: 0 };
    }
    try {
      const parsed = JSON.parse(raw);
      if (
        !parsed ||
        typeof parsed !== "object" ||
        typeof parsed.day !== "string"
      ) {
        throw new Error("invalid ledger shape");
      }
      const bytes =
        Number.isFinite(parsed.bytes) && parsed.bytes >= 0
          ? Math.floor(parsed.bytes)
          : 0;
      const requests =
        Number.isFinite(parsed.requests) && parsed.requests >= 0
          ? Math.floor(parsed.requests)
          : 0;
      if (parsed.day !== today) return { day: today, bytes: 0, requests: 0 };
      return { day: today, bytes, requests };
    } catch (err) {
      const backup = `${ledgerPath}.corrupt-${now()}`;
      log("tts_ledger_corrupt", { error: clipError(err), backup });
      try {
        renameSync(ledgerPath, backup);
      } catch {
        // a corrupt ledger that cannot be moved still reads as zero bytes
      }
      return { day: today, bytes: 0, requests: 0 };
    }
  }

  function save(ledger) {
    if (!ledgerPath) {
      memory = { ...ledger };
      return;
    }
    try {
      mkdirSync(dirname(ledgerPath), { recursive: true });
      const temp = `${ledgerPath}.tmp-${process.pid}-${++tempSeq}`;
      writeFileSync(temp, `${JSON.stringify(ledger)}\n`, { mode: 0o600 });
      renameSync(temp, ledgerPath);
    } catch (err) {
      log("tts_ledger_write_error", { error: clipError(err) });
    }
  }

  return { readDay, save };
}

export function createFishHttpTts({
  apiKey = null,
  env = null,
  model = FISH_TTS_DEFAULTS.model,
  referenceId = FISH_TTS_DEFAULTS.referenceId,
  latency = FISH_TTS_DEFAULTS.latency,
  speed = FISH_TTS_DEFAULTS.speed,
  dailyBudgetUsd = FISH_TTS_DEFAULTS.dailyBudgetUsd,
  priceUsdPerMBytes = FISH_TTS_DEFAULTS.priceUsdPerMBytes,
  timeoutMs = FISH_TTS_DEFAULTS.timeoutMs,
  cooldownMs = FISH_TTS_DEFAULTS.cooldownMs,
  ledgerPath = null,
  fetchImpl = null,
  player = null,
  fallbackTts = null,
  idleMs = 700,
  firstByteTimeoutMs = 15000,
  echoTailMs = 350,
  maxUtteranceMs = 60000,
  url = FISH_TTS_URL,
  log = () => {},
  now = () => Date.now(),
} = {}) {
  const key = String(
    apiKey ?? env?.FISH_API_KEY ?? env?.FISH_AUDIO_API_KEY ?? "",
  ).trim();
  const fetchFn = fetchImpl ?? (typeof fetch === "function" ? fetch : null);
  const budget = Number.isFinite(dailyBudgetUsd)
    ? Math.max(0, Math.min(100, dailyBudgetUsd))
    : FISH_TTS_DEFAULTS.dailyBudgetUsd;
  const price = Number.isFinite(priceUsdPerMBytes)
    ? Math.max(0, priceUsdPerMBytes)
    : FISH_TTS_DEFAULTS.priceUsdPerMBytes;
  const latencyValue = latency === "low" ? "low" : "balanced";
  const ledger = createLedgerStore({ ledgerPath, log, now });
  let fishDisabledDay = null;
  let cooldownUntil = 0;

  function buildPayload(text) {
    const payload = {
      text,
      reference_id: referenceId,
      format: "pcm",
      sample_rate: RATE,
      latency: latencyValue,
      normalize: true,
    };
    const isFree = String(model).endsWith("-free");
    if (!(isFree && speed === 1)) payload.prosody = { speed, volume: 0 };
    return payload;
  }

  async function fallbackFor(api, utt, item, reason) {
    if (!api.isCurrent(utt)) return;
    api.clearTimers(utt);
    utt.cleanup?.();
    if (!fallbackTts || typeof fallbackTts.speak !== "function") {
      log("tts_fallback_unavailable", { reason });
      api.settle(utt, "error", {
        error: "no_fallback",
        fallbackReason: reason,
      });
      return;
    }
    log("tts_fallback", { reason });
    let result;
    try {
      result = await fallbackTts.speak(item.text, { lang: item.lang });
    } catch (err) {
      result = { reason: "error", error: clipError(err) };
    }
    if (!api.isCurrent(utt)) return;
    api.settleWith(utt, {
      lang: utt.lang,
      chars: utt.chars,
      ...(result ?? {}),
      fallback: true,
      fallbackReason: reason,
    });
  }

  async function run(api, utt, item) {
    const text = item.text;
    const today = utcDay(now());
    let fallbackReason = null;
    if (!key) fallbackReason = "missing_api_key";
    else if (fishDisabledDay === today) fallbackReason = "disabled_for_day";
    else if (now() < cooldownUntil) fallbackReason = "cooldown";
    else {
      const current = ledger.readDay(today);
      const costBytes = Buffer.byteLength(text, "utf8");
      const exceeded = (current.bytes + costBytes) * price > budget * 1_000_000;
      if (!(budget > 0) || exceeded) {
        const spentUsd = Number(estimateUsd(current.bytes, price).toFixed(6));
        log("tts_budget_fallback", {
          reason: "daily_budget",
          spentUsd,
          budgetUsd: budget,
        });
        fallbackReason = "daily_budget";
      }
    }
    if (fallbackReason) {
      if (fallbackReason !== "daily_budget") {
        log("tts_fish_skip", { reason: fallbackReason });
      }
      await fallbackFor(api, utt, item, fallbackReason);
      return;
    }
    if (!fetchFn) {
      await fallbackFor(api, utt, item, "fetch_unavailable");
      return;
    }

    const controller = new AbortController();
    utt.controller = controller;
    let timedOut = false;
    let timeoutHandle = null;
    const stopTimer = () => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
    };
    utt.cleanup = () => {
      stopTimer();
      try {
        controller.abort();
      } catch {
        // aborting an already-finished request is harmless
      }
    };
    const armTimeout = () => {
      stopTimer();
      timeoutHandle = setTimeout(() => {
        timeoutHandle = null;
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    };
    armTimeout();
    try {
      const response = await raceAbort(
        fetchFn(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
            model,
          },
          body: JSON.stringify(buildPayload(text)),
          signal: controller.signal,
        }),
        controller.signal,
      );
      if (!api.isCurrent(utt)) return;
      const status = Number.isFinite(Number(response?.status))
        ? Number(response.status)
        : 200;
      const ok = response?.ok === false ? false : status >= 200 && status < 300;
      if (!ok) {
        stopTimer();
        const hard =
          status === 400 ||
          status === 401 ||
          status === 402 ||
          status === 403 ||
          (status >= 400 && status < 500 && status !== 429);
        log("tts_fish_http_error", { status });
        if (hard) fishDisabledDay = today;
        else cooldownUntil = now() + cooldownMs;
        await fallbackFor(api, utt, item, `http_${status}`);
        return;
      }
      // Conservative accounting: the full utterance byte count is committed
      // once 2xx headers arrive, even if barge-in cuts the stream mid-body.
      const current = ledger.readDay(today);
      const costBytes = Buffer.byteLength(text, "utf8");
      ledger.save({
        day: today,
        bytes: current.bytes + costBytes,
        requests: current.requests + 1,
        updatedAt: new Date(now()).toISOString(),
      });
      let pendingByte = null;
      for await (const raw of readResponseBody(
        response.body,
        controller.signal,
      )) {
        if (!api.isCurrent(utt)) return;
        const chunk = toBuffer(raw);
        if (!chunk.length) continue;
        stopTimer();
        armTimeout();
        let data = chunk;
        if (pendingByte !== null) {
          data = Buffer.concat([Buffer.from([pendingByte]), chunk]);
          pendingByte = null;
        }
        if (data.length % 2 === 1) {
          pendingByte = data[data.length - 1];
          data = data.subarray(0, data.length - 1);
        }
        if (data.length > 0) api.noteWrite(utt, data);
      }
      stopTimer();
      if (!api.isCurrent(utt)) return;
      utt.synthesizing = false;
      api.settleIdleIfDone(utt);
    } catch (err) {
      stopTimer();
      if (!api.isCurrent(utt)) return;
      const timeout = timedOut || err?.name === "AbortError";
      if (timeout) log("tts_fish_http_error", { reason: "timeout" });
      else {
        log("tts_fish_http_error", {
          reason: "network",
          error: clipError(err),
        });
      }
      cooldownUntil = now() + cooldownMs;
      if (utt.bytes === 0) {
        await fallbackFor(api, utt, item, timeout ? "timeout" : "network");
      } else {
        log("tts_fish_stream_cut", {
          bytes: utt.bytes,
          reason: timeout ? "timeout" : "network",
        });
        api.settle(utt, "stream_cut", {
          error: timeout ? "timeout" : "network",
        });
      }
    }
  }

  const core = createEngineCore({
    engine: "fish-http",
    log,
    now,
    player,
    idleMs,
    firstByteTimeoutMs,
    echoTailMs,
    maxUtteranceMs,
    statsSampleRate: RATE,
    onFirstByteTimeout: (utt) => {
      try {
        utt.controller?.abort?.();
      } catch {
        // abort is best-effort if the request already finished
      }
    },
    onFlush: () => fallbackTts?.flush?.(),
    onShutdown: () => fallbackTts?.shutdown?.(),
    isActiveExtra: () => fallbackTts?.isActive?.(),
    run,
  });
  return { ...core, voices: ["fish-http"] };
}
