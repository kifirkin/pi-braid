import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

const DEFAULT_BRIDGET_VOICE = "8ff3d6856bb34a839a0aba13485b3721";
const DEFAULT_SYSTEM_PROMPT =
  "You are Bridget, a concise Russian/English voice assistant on the user's Mac. " +
  "Reply in the caller's language in 1-2 short spoken sentences with no markdown or URLs when speaking. " +
  "Call run_desktop_task only when the user asks for a real action on their computer, copying the full verbatim request. " +
  "Call control_command only for voice control of this assistant or current run (stop, or yes/no answering a confirmation you just asked). " +
  "Answer pure conversation and general knowledge questions directly in speech with no tool.";
const ABORTED = Symbol("speech_turn_aborted");

const nonNegFloor = (value, fallback = 0) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;

export function pcm16ToWav(pcm, sampleRate = 16000) {
  if (!pcm || typeof pcm.byteLength !== "number") {
    throw new Error("pcm16ToWav: pcm bytes required");
  }
  const rate = Math.floor(Number(sampleRate));
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error("pcm16ToWav: invalid sampleRate");
  }
  const pcmBuf = Buffer.from(
    pcm.buffer ?? pcm,
    pcm.byteOffset ?? 0,
    pcm.byteLength,
  );
  const dataLength = pcmBuf.byteLength;
  const out = Buffer.alloc(44 + dataLength);
  out.write("RIFF", 0, "ascii");
  out.writeUInt32LE(36 + dataLength, 4);
  out.write("WAVE", 8, "ascii");
  out.write("fmt ", 12, "ascii");
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36, "ascii");
  out.writeUInt32LE(dataLength, 40);
  pcmBuf.copy(out, 44);
  return out;
}

export function readWavInfo(buf) {
  let b;
  try {
    b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  } catch {
    throw new Error("invalid_wav: buffer required");
  }
  if (
    b.length < 12 ||
    b.toString("ascii", 0, 4) !== "RIFF" ||
    b.toString("ascii", 8, 12) !== "WAVE"
  ) {
    throw new Error("invalid_wav: not a RIFF/WAVE buffer");
  }
  let audioFormat = null;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let sawFmt = false;
  let dataOffset = null;
  let dataLength = 0;
  let off = 12;
  while (off + 8 <= b.length) {
    const id = b.toString("ascii", off, off + 4);
    const size = b.readUInt32LE(off + 4);
    const start = off + 8;
    if (start + size > b.length) {
      throw new Error(`invalid_wav: chunk ${id} exceeds buffer`);
    }
    if (id === "fmt ") {
      if (size < 16) throw new Error("invalid_wav: short fmt chunk");
      audioFormat = b.readUInt16LE(start);
      channels = b.readUInt16LE(start + 2);
      sampleRate = b.readUInt32LE(start + 4);
      bitsPerSample = b.readUInt16LE(start + 14);
      sawFmt = true;
    } else if (id === "data" && dataOffset === null) {
      dataOffset = start;
      dataLength = size;
    }
    off = start + size + (size % 2);
  }
  if (!sawFmt || dataOffset === null) {
    throw new Error("invalid_wav: missing fmt or data chunk");
  }
  const bytesPerSec = sampleRate * channels * (bitsPerSample / 8);
  const durationSec = bytesPerSec > 0 ? dataLength / bytesPerSec : 0;
  return {
    audioFormat,
    channels,
    sampleRate,
    bitsPerSample,
    dataOffset,
    dataLength,
    durationSec,
  };
}

export function computeRealtimeCcCost(usage = {}) {
  const u = usage && typeof usage === "object" ? usage : {};
  const promptTokens = nonNegFloor(u.prompt_tokens);
  const cachedTokens = nonNegFloor(u.prompt_tokens_details?.cached_tokens);
  const audioIn = nonNegFloor(u.prompt_tokens_details?.audio_tokens);
  const cachedAudioIn = nonNegFloor(
    u.prompt_tokens_details?.cached_audio_tokens,
  );
  const completionTokens = nonNegFloor(u.completion_tokens);
  const completionAudioTokens = nonNegFloor(
    u.completion_tokens_details?.audio_tokens,
  );

  const uncachedAudioIn = Math.max(0, audioIn - cachedAudioIn);
  const uncachedTextIn = Math.max(
    0,
    promptTokens - cachedTokens - uncachedAudioIn,
  );
  const cacheIn = Math.max(0, cachedTokens);
  const audioOut = Math.max(0, completionAudioTokens);
  const textOut = Math.max(0, completionTokens - audioOut);
  const usd =
    (uncachedTextIn * 1.0 +
      cacheIn * 0.15 +
      uncachedAudioIn * 8.0 +
      textOut * 3.0 +
      audioOut * 20.0) /
    1_000_000;
  return {
    uncachedTextIn,
    cacheIn,
    uncachedAudioIn,
    textOut,
    audioOut,
    usd,
    usdMicros: Math.round(usd * 1_000_000),
  };
}

export function estimateAbortedCost({
  promptTokens = 1500,
  deliveredAudioBytes = 0,
} = {}) {
  const prompt = nonNegFloor(promptTokens, 1500);
  const bytes = nonNegFloor(deliveredAudioBytes, 0);
  const seconds = bytes / 2 / 24000;
  const audioOut = Math.ceil(seconds * 20);
  const usd = (prompt * 1.0 + audioOut * 20.0) / 1_000_000;
  return {
    usd,
    usdMicros: Math.round(usd * 1e6),
    estimated: true,
    audioOut,
  };
}

export function createSpeechSpendLedger({
  filePath = null,
  now = () => Date.now(),
} = {}) {
  let memory = null;
  let tempSeq = 0;
  let corruptSeq = 0;

  const dayKey = () => new Date(now()).toISOString().slice(0, 10);
  const zeroDay = (day) => ({
    day,
    usdMicros: 0,
    turns: 0,
    estimatedTurns: 0,
    updatedAt: now(),
  });

  function readDay() {
    const day = dayKey();
    if (!filePath) {
      if (!memory || memory.day !== day) memory = zeroDay(day);
      return { ...memory };
    }
    let raw;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch {
      return zeroDay(day);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("bad ledger object");
      }
    } catch {
      corruptSeq += 1;
      const backup = `${filePath}.corrupt-${process.pid}-${corruptSeq}`;
      try {
        renameSync(filePath, backup);
      } catch {
        // A corrupt ledger that cannot be moved still reads as zero spend.
      }
      return zeroDay(day);
    }
    if (parsed.day !== day) return zeroDay(day);
    return {
      day,
      usdMicros: nonNegFloor(parsed.usdMicros),
      turns: nonNegFloor(parsed.turns),
      estimatedTurns: nonNegFloor(parsed.estimatedTurns),
      updatedAt:
        typeof parsed.updatedAt === "number" &&
        Number.isFinite(parsed.updatedAt)
          ? parsed.updatedAt
          : 0,
    };
  }

  function save(entry) {
    if (!filePath) {
      memory = { ...entry };
      return;
    }
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.tmp-${process.pid}-${++tempSeq}`;
    try {
      writeFileSync(tmpPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Best-effort cleanup when temp write or rename failed.
      }
      throw err;
    }
  }

  function addSpend({ usdMicros, estimated = false } = {}) {
    const delta = nonNegFloor(Math.round(Number(usdMicros)), 0);
    const cur = readDay();
    const next = {
      day: cur.day,
      usdMicros: cur.usdMicros + delta,
      turns: cur.turns + 1,
      estimatedTurns: cur.estimatedTurns + (estimated ? 1 : 0),
      updatedAt: now(),
    };
    save(next);
    return { ...next };
  }

  function canSpend({ dailyBudgetUsd, reserveMicros = 5000 } = {}) {
    if (
      typeof dailyBudgetUsd !== "number" ||
      !Number.isFinite(dailyBudgetUsd) ||
      dailyBudgetUsd <= 0
    ) {
      return false;
    }
    const reserve = nonNegFloor(reserveMicros, 5000);
    return (
      readDay().usdMicros + reserve <= Math.round(dailyBudgetUsd * 1_000_000)
    );
  }

  return { readDay, addSpend, canSpend };
}

function validateControlKinds(controlKinds) {
  if (!Array.isArray(controlKinds) || controlKinds.length === 0) {
    throw new Error("controlKinds must be a non-empty array of strings");
  }
  const seen = new Set();
  for (const kind of controlKinds) {
    if (typeof kind !== "string" || !kind.trim()) {
      throw new Error("controlKinds entries must be non-empty strings");
    }
    if (seen.has(kind)) {
      throw new Error(`duplicate controlKinds entry: ${kind}`);
    }
    seen.add(kind);
  }
  return [...controlKinds];
}

export function buildSpeechTools(
  controlKinds = ["stop", "confirm_yes", "confirm_no"],
) {
  const kinds = validateControlKinds(controlKinds);
  return [
    {
      type: "function",
      function: {
        name: "run_desktop_task",
        description:
          "Run a multi-step task on the user's computer desktop (open apps or folders, click, type, compute in Calculator, launch programs or games, change settings). Use ONLY when the user asks to do something on their computer. Never call for pure conversation, general knowledge questions or casual chat.",
        parameters: {
          type: "object",
          properties: {
            task: {
              type: "string",
              description:
                "Complete user desktop request copied verbatim in original language, every sub-request and constraint preserved, using real known app names from context.",
            },
          },
          required: ["task"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "control_command",
        description:
          "Control this voice assistant or current task only. Call 'stop' to halt speech or the current run immediately. Use 'confirm_yes' or 'confirm_no' ONLY when answering a confirmation question the assistant just asked. Never use for desktop tasks or general questions.",
        parameters: {
          type: "object",
          properties: {
            kind: { type: "string", enum: kinds },
          },
          required: ["kind"],
        },
      },
    },
  ];
}

export class SseParser {
  constructor(options = {}) {
    const opts =
      typeof options === "function" ? { onEvent: options } : options || {};
    this.decoder = new globalThis.TextDecoder("utf-8");
    this.onEvent = typeof opts.onEvent === "function" ? opts.onEvent : null;
    this.onDone = typeof opts.onDone === "function" ? opts.onDone : null;
    this.finished = false;
    this.buffer = "";
    this.dataLines = [];
  }

  _handleLine(rawLine, out) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      this._dispatch(out);
      return;
    }
    if (line.startsWith(":")) return;
    if (line.startsWith("data:")) {
      let value = line.slice(5);
      if (value.startsWith(" ")) value = value.slice(1);
      this.dataLines.push(value);
    }
  }

  _dispatch(out) {
    if (this.dataLines.length === 0) return;
    const data = this.dataLines.join("\n");
    this.dataLines = [];
    if (data.trim() === "[DONE]") {
      this.finished = true;
      if (this.onDone) this.onDone();
      return;
    }
    try {
      const parsed = JSON.parse(data);
      out.push(parsed);
      if (this.onEvent) this.onEvent(parsed);
    } catch {
      // Ignore non-JSON SSE payloads without breaking subsequent events.
    }
  }

  _drainLines(out) {
    let idx;
    while ((idx = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      this._handleLine(line, out);
    }
  }

  push(chunk) {
    const out = [];
    if (chunk === undefined || chunk === null) return out;
    const bytes =
      typeof chunk === "string"
        ? new globalThis.TextEncoder().encode(chunk)
        : chunk;
    this.buffer += this.decoder.decode(bytes, { stream: true });
    this._drainLines(out);
    return out;
  }

  flush() {
    const out = [];
    this.buffer += this.decoder.decode();
    this._drainLines(out);
    if (this.buffer.length > 0) {
      this._handleLine(this.buffer, out);
      this.buffer = "";
    }
    this._dispatch(out);
    return out;
  }
}

export function createSseParser(options = {}) {
  return new SseParser(options);
}

function raceWithAbort(promise, signal) {
  if (signal.aborted) return Promise.resolve(ABORTED);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      resolve(ABORTED);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function backoffDelay(ms, signal, setTimeoutImpl, clearTimeoutImpl) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      clearTimeoutImpl(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(false);
    };
    const timer = setTimeoutImpl(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function createSpeechTurnClient(options = {}) {
  const {
    apiKey,
    voice = DEFAULT_BRIDGET_VOICE,
    baseUrl = "https://api.fish.audio/v1",
    model = "realtime-1-mini",
    fetchImpl = globalThis.fetch?.bind(globalThis),
    dailyBudgetUsd = 0.5,
    maxTurnsPerMinute = 20,
    idleTimeoutMs = 20000,
    maxRequestMs = 60000,
    maxHistoryAudioSec = 120,
    contextHint = "",
    systemPrompt = DEFAULT_SYSTEM_PROMPT,
    controlKinds = ["stop", "confirm_yes", "confirm_no"],
    tools = null,
    promptCacheKey = null,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
    now = () => Date.now(),
  } = options;
  const ledger = options.ledger ?? createSpeechSpendLedger({ filePath: null });

  if (typeof apiKey !== "string" || !apiKey) {
    throw new Error("speech-turn-client: apiKey required");
  }
  if (
    typeof idleTimeoutMs !== "number" ||
    !Number.isFinite(idleTimeoutMs) ||
    idleTimeoutMs < 16000
  ) {
    throw new RangeError("speech-turn-client: idleTimeoutMs must be >= 16000");
  }
  if (typeof fetchImpl !== "function") {
    throw new TypeError("speech-turn-client: fetchImpl must be a function");
  }
  const allowedKinds = validateControlKinds(controlKinds);
  const toolDefs = tools ?? buildSpeechTools(allowedKinds);
  const normalizedBaseUrl = String(baseUrl).replace(/\/+$/, "");
  const stableContextHint = typeof contextHint === "string" ? contextHint : "";
  const sessionCacheKey =
    typeof promptCacheKey === "string" && promptCacheKey.trim()
      ? promptCacheKey
      : globalThis.crypto.randomUUID();

  const historyEntries = [];
  let historyAudioSec = 0;
  const attemptTimes = [];
  let activeRun = null;
  let runSeq = 0;

  function pruneHistory(incomingSec) {
    while (
      historyEntries.length > 0 &&
      historyAudioSec + incomingSec > maxHistoryAudioSec
    ) {
      const removed = historyEntries.shift();
      historyAudioSec = Math.max(0, historyAudioSec - removed.audioSec);
    }
  }

  function appendHistory(userMsg, assistantText, audioSec) {
    historyEntries.push({
      messages: [userMsg, { role: "assistant", content: assistantText }],
      audioSec,
    });
    historyAudioSec += audioSec;
  }

  function buildMessages(userMsg) {
    const msgs = [{ role: "system", content: systemPrompt }];
    for (const entry of historyEntries) {
      for (const msg of entry.messages) msgs.push(msg);
    }
    msgs.push(userMsg);
    return msgs;
  }

  async function consumeStream(response, state, hooks, signal) {
    const reader = response.body?.getReader?.();
    if (!reader) return { streamError: true, completed: false };
    const sse = new SseParser({
      onDone: () => {
        state.sawDone = true;
      },
    });
    let idleTimer = null;
    const armIdle = () => {
      if (idleTimer !== null) clearTimeoutImpl(idleTimer);
      idleTimer = setTimeoutImpl(() => {
        state.timedOut = true;
        state.timeoutKind = "idle";
        state.controller.abort();
      }, idleTimeoutMs);
    };
    let completed = false;
    let streamError = false;

    const handleEvent = async (chunk) => {
      if (!chunk || typeof chunk !== "object") return;
      if (chunk.usage) state.lastUsage = chunk.usage;
      for (const choice of chunk.choices || []) {
        if (!choice || typeof choice !== "object") continue;
        if (choice.finish_reason) state.finishReason = choice.finish_reason;
        const delta = choice.delta || {};
        const audio = delta.audio;
        if (audio && typeof audio.data === "string" && audio.data.length) {
          const pcmBuf = Buffer.from(audio.data, "base64");
          if (pcmBuf.length > 0) {
            state.deliveredAudioBytes += pcmBuf.length;
            if (state.firstAudioMs === null) {
              state.firstAudioMs = now() - state.t0;
            }
            if (hooks.onAudioChunk) await hooks.onAudioChunk(pcmBuf);
          }
        }
        if (
          audio &&
          typeof audio.transcript === "string" &&
          audio.transcript.length
        ) {
          state.transcriptParts.push(audio.transcript);
          if (hooks.onTranscriptDelta) {
            await hooks.onTranscriptDelta(audio.transcript);
          }
        }
        for (const tc of delta.tool_calls || []) {
          if (!tc || typeof tc !== "object") continue;
          const idx = tc.index ?? 0;
          if (!state.toolMap.has(idx)) {
            state.toolMap.set(idx, { name: "", argsText: "" });
          }
          const slot = state.toolMap.get(idx);
          if (state.firstToolMs === null) {
            state.firstToolMs = now() - state.t0;
          }
          if (tc.function?.name) slot.name += tc.function.name;
          if (tc.function?.arguments) slot.argsText += tc.function.arguments;
        }
      }
    };

    try {
      armIdle();
      while (!sse.finished) {
        const readRes = await raceWithAbort(reader.read(), signal);
        if (readRes === ABORTED) break;
        armIdle();
        if (readRes.done) {
          for (const chunk of sse.flush()) await handleEvent(chunk);
          break;
        }
        const events = sse.push(readRes.value);
        for (const event of events) {
          await handleEvent(event);
          if (sse.finished) break;
        }
      }
      completed = !signal.aborted && !state.timedOut;
    } catch {
      streamError = true;
    } finally {
      if (idleTimer !== null) clearTimeoutImpl(idleTimer);
      if (!completed) {
        try {
          const cancelResult = reader.cancel();
          if (cancelResult && typeof cancelResult.catch === "function") {
            cancelResult.catch(() => {});
          }
        } catch {
          // Reader may already be closed or errored on abort.
        }
      }
      try {
        reader.releaseLock();
      } catch {
        // Ignore release errors after stream cancellation.
      }
    }
    return { streamError, completed };
  }

  function selectToolResult(state, cost, latencyMs, userMsg, audioSec) {
    const slots = [...state.toolMap.entries()]
      .sort((a, b) => Number(a[0]) - Number(b[0]))
      .map(([, slot]) => slot);
    const calls = [];
    for (const slot of slots) {
      let args;
      try {
        args = JSON.parse(slot.argsText || "{}");
      } catch {
        args = null;
      }
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        return {
          type: "fallback",
          reason: "malformed_tool_arguments",
          cost,
          latencyMs,
        };
      }
      calls.push({ name: slot.name, args });
    }

    const stopKind = allowedKinds.includes("stop") ? "stop" : null;
    const stopCall = stopKind
      ? calls.find(
          (c) => c.name === "control_command" && c.args.kind === stopKind,
        )
      : null;
    if (stopCall) {
      appendHistory(userMsg, `Control command: ${stopKind}`, audioSec);
      return {
        type: "control",
        kind: stopKind,
        cost,
        usage: state.lastUsage,
        latencyMs,
        audioBytes: state.deliveredAudioBytes,
      };
    }

    const desktopCall = calls.find(
      (c) =>
        c.name === "run_desktop_task" &&
        typeof c.args.task === "string" &&
        c.args.task.trim().length > 0 &&
        c.args.task.length <= 4000,
    );
    if (desktopCall) {
      appendHistory(userMsg, "Started desktop task.", audioSec);
      return {
        type: "desktop_task",
        task: desktopCall.args.task,
        cost,
        usage: state.lastUsage,
        latencyMs,
        firstToolMs: state.firstToolMs,
        audioBytes: state.deliveredAudioBytes,
      };
    }

    const controlCall = calls.find(
      (c) =>
        c.name === "control_command" &&
        typeof c.args.kind === "string" &&
        allowedKinds.includes(c.args.kind),
    );
    if (controlCall) {
      appendHistory(
        userMsg,
        `Control command: ${controlCall.args.kind}`,
        audioSec,
      );
      return {
        type: "control",
        kind: controlCall.args.kind,
        cost,
        usage: state.lastUsage,
        latencyMs,
        audioBytes: state.deliveredAudioBytes,
      };
    }

    const onlyUnknown = calls.every(
      (c) => c.name !== "run_desktop_task" && c.name !== "control_command",
    );
    return {
      type: "fallback",
      reason:
        onlyUnknown && calls.length > 0 ? "unknown_tool" : "invalid_tool_call",
      cost,
      latencyMs,
    };
  }

  async function runTurn({
    wavBase64,
    signal = null,
    onAudioChunk = null,
    onTranscriptDelta = null,
  } = {}) {
    if (typeof wavBase64 !== "string" || !wavBase64.length) {
      return { type: "fallback", reason: "invalid_wav_input" };
    }
    let wavInfo;
    try {
      wavInfo = readWavInfo(Buffer.from(wavBase64, "base64"));
    } catch {
      return { type: "fallback", reason: "invalid_wav_input" };
    }

    const t0 = now();
    const internalController = new AbortController();
    const runRecord = { controller: internalController, id: ++runSeq };
    if (activeRun) {
      activeRun.controller.abort();
    }
    activeRun = runRecord;

    try {
      if (!ledger.canSpend({ dailyBudgetUsd, reserveMicros: 5000 })) {
        return { type: "fallback", reason: "daily_budget" };
      }
      const windowNow = now();
      for (let i = attemptTimes.length - 1; i >= 0; i--) {
        if (windowNow - attemptTimes[i] >= 60000) attemptTimes.splice(i, 1);
      }
      if (attemptTimes.length >= maxTurnsPerMinute) {
        return { type: "fallback", reason: "rate_limit_window" };
      }
      if (signal?.aborted) {
        return { type: "aborted", latencyMs: now() - t0 };
      }

      const combinedSignal = signal
        ? globalThis.AbortSignal.any([signal, internalController.signal])
        : internalController.signal;
      const audioSec = Number.isFinite(wavInfo.durationSec)
        ? wavInfo.durationSec
        : 0;
      pruneHistory(audioSec);
      const userParts = [
        {
          type: "input_audio",
          input_audio: { data: wavBase64, format: "wav" },
        },
      ];
      if (stableContextHint) {
        userParts.push({ type: "text", text: stableContextHint });
      }
      const userMsg = { role: "user", content: userParts };
      const messages = buildMessages(userMsg);
      const requestBody = {
        model,
        modalities: ["text", "audio"],
        audio: { voice, format: "pcm16" },
        stream: true,
        stream_options: { include_usage: true },
        thinking: false,
        tools: toolDefs,
        tool_choice: "auto",
        prompt_cache_key: sessionCacheKey,
        max_completion_tokens: 1024,
        messages,
      };

      const state = {
        t0,
        controller: internalController,
        timedOut: false,
        timeoutKind: null,
        sawDone: false,
        lastUsage: null,
        finishReason: null,
        transcriptParts: [],
        deliveredAudioBytes: 0,
        firstAudioMs: null,
        firstToolMs: null,
        toolMap: new Map(),
      };
      const headersOverallTimer = setTimeoutImpl(() => {
        state.timedOut = true;
        state.timeoutKind = "overall";
        internalController.abort();
      }, maxRequestMs);
      attemptTimes.push(now());
      let response = null;

      try {
        for (let httpAttempt = 1; httpAttempt <= 2; httpAttempt++) {
          let fetchResult;
          try {
            fetchResult = await raceWithAbort(
              fetchImpl(`${normalizedBaseUrl}/chat/completions`, {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${apiKey}`,
                  "Content-Type": "application/json",
                  "X-Session-ID": sessionCacheKey,
                },
                body: JSON.stringify(requestBody),
                signal: combinedSignal,
              }),
              combinedSignal,
            );
          } catch {
            if (combinedSignal.aborted) fetchResult = ABORTED;
            else {
              return {
                type: "fallback",
                reason: "network_error",
                latencyMs: now() - t0,
              };
            }
          }

          if (fetchResult === ABORTED || !responseOk(fetchResult)) {
            if (fetchResult === ABORTED || combinedSignal.aborted) {
              if (state.timedOut) {
                return {
                  type: "fallback",
                  reason: "timeout",
                  latencyMs: now() - t0,
                };
              }
              return { type: "aborted", latencyMs: now() - t0 };
            }
            const status = fetchResult.status;
            if ((status === 429 || status === 503) && httpAttempt === 1) {
              const slept = await backoffDelay(
                800,
                combinedSignal,
                setTimeoutImpl,
                clearTimeoutImpl,
              );
              if (!slept) {
                if (state.timedOut) {
                  return {
                    type: "fallback",
                    reason: "timeout",
                    latencyMs: now() - t0,
                  };
                }
                return { type: "aborted", latencyMs: now() - t0 };
              }
              continue;
            }
            let rawText = "";
            try {
              rawText = String(await fetchResult.text());
            } catch {
              rawText = "";
            }
            const safeSnippet = rawText
              .split(apiKey)
              .join("[redacted]")
              .slice(0, 512);
            return {
              type: "fallback",
              reason: `http_${status}`,
              detail: safeSnippet,
              httpStatus: status,
            };
          }

          response = fetchResult;
          const headersMs = now() - t0;
          const streamResult = await consumeStream(
            response,
            state,
            { onAudioChunk, onTranscriptDelta },
            combinedSignal,
          );
          const latencyMs = now() - t0;
          const cost = state.lastUsage
            ? computeRealtimeCcCost(state.lastUsage)
            : estimateAbortedCost({
                deliveredAudioBytes: state.deliveredAudioBytes,
              });
          try {
            ledger.addSpend({
              usdMicros: cost.usdMicros,
              estimated: !state.lastUsage,
            });
          } catch {
            // Keep the voice turn usable if local ledger persistence fails.
          }

          if (combinedSignal.aborted && !state.timedOut) {
            return { type: "aborted", cost, latencyMs };
          }
          if (state.timedOut || streamResult.streamError) {
            return {
              type: "fallback",
              reason: state.timedOut ? "stream_idle_timeout" : "stream_error",
              cost,
              latencyMs,
            };
          }
          if (state.finishReason === "tool_calls" || state.toolMap.size > 0) {
            return selectToolResult(state, cost, latencyMs, userMsg, audioSec);
          }
          const transcript = state.transcriptParts.join("");
          appendHistory(userMsg, transcript, audioSec);
          return {
            type: "speech",
            transcript,
            audioBytes: state.deliveredAudioBytes,
            cost,
            usage: state.lastUsage,
            latencyMs,
            firstAudioMs: state.firstAudioMs,
            headersMs,
          };
        }
      } finally {
        clearTimeoutImpl(headersOverallTimer);
      }
      return {
        type: "fallback",
        reason: "stream_error",
        latencyMs: now() - t0,
      };
    } finally {
      if (activeRun === runRecord) activeRun = null;
    }
  }

  return { runTurn, runAudioTurn: runTurn };
}

export const computeRealtimeCcCostUsd = computeRealtimeCcCost;

function responseOk(response) {
  return Boolean(response && response.ok === true);
}
