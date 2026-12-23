#!/usr/bin/env node
// Drive one synthesized caller turn through the real voice client against the
// live Fish endpoint, with no microphone and no speaker: say -> ffmpeg -> 24
// kHz mono s16le, a lead of silence long enough for the WebSocket handshake,
// the real client on a throwaway voice directory, the parent answering each
// ask_braid message, and one JSON result line per turn read back from the
// child's log.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { decideRule } from "../addressee.mjs";

export const RATE = 24000;
export const BYTES_PER_SAMPLE = 2;
export const DEFAULT_VOICE = "Milena";
export const DEFAULT_LEAD_SEC = 4.0;
export const DEFAULT_TAIL_SEC = 2.5;
export const DEFAULT_ANSWER = "Проверила, всё в порядке.";
export const DEFAULT_TIMEOUT_MS = 90_000;
export const ANSWER_DELAY_MS = 800;

const HERE = dirname(fileURLToPath(import.meta.url));
const CLIENT_PATH = join(HERE, "..", "fish-realtime-voice.mjs");

// The voice directory the child reads config.json from: the language serves
// the Russian caller turns, the addressee gate runs in shadow on the rule arm
// so every turn is still answered and the rule decision is logged beside the
// transcript.
const CHILD_CONFIG = Object.freeze({
  language: "ru",
  addressee: "shadow",
  addresseeArm: "rule",
  calibration: true,
});

const ERROR_KIND = /error|fatal|fail|fallback|invalid/i;

// ---------------------------------------------------------------------------
// Pure parts: the input builder, the word overlap, the log summary.
// ---------------------------------------------------------------------------

/** Bytes of silence for one duration at the 24 kHz mono s16le rate. */
export function silenceBytes(seconds, rate = RATE) {
  const samples = Math.max(0, Math.round(Number(seconds) * rate));
  return Number.isFinite(samples) ? samples * BYTES_PER_SAMPLE : 0;
}

/**
 * The input file the client streams: a lead of silence, the synthesized
 * speech, a tail of silence. The lead is what the WebSocket handshake eats
 * while the file streamer is already pacing from process start.
 */
export function buildInputPcm({
  speech,
  leadSec = DEFAULT_LEAD_SEC,
  tailSec = DEFAULT_TAIL_SEC,
  rate = RATE,
}) {
  if (!Buffer.isBuffer(speech)) {
    throw new Error("synthetic-call: speech must be a Buffer");
  }
  const lead = Buffer.alloc(silenceBytes(leadSec, rate));
  const tail = Buffer.alloc(silenceBytes(tailSec, rate));
  return Buffer.concat([lead, speech, tail]);
}

/** Lowercased word tokens; punctuation and case carry no weight. */
export function normalizeTokens(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Word overlap between the spoken phrase and the caller transcript: the count
 * of phrase tokens that the transcript also contains, over the phrase's token
 * count. A repeated word in the phrase consumes one transcript occurrence.
 */
export function wordOverlap(phrase, callerText) {
  const want = normalizeTokens(phrase);
  const got = normalizeTokens(callerText);
  const pool = new Map();
  for (const token of got) pool.set(token, (pool.get(token) ?? 0) + 1);
  let matched = 0;
  for (const token of want) {
    const left = pool.get(token) ?? 0;
    if (left > 0) {
      matched += 1;
      pool.set(token, left - 1);
    }
  }
  const total = want.length;
  return {
    matched,
    total,
    score: total ? Math.round((matched / total) * 1000) / 1000 : 0,
  };
}

/** The child log is one line per event: `<iso time> <kind> <json data>`. */
export function parseLogLines(logText) {
  const out = [];
  for (const line of String(logText ?? "").split("\n")) {
    if (!line.trim()) continue;
    const match = /^(\S+)\s+([A-Za-z0-9_]+)(?:\s+(.*))?$/.exec(line);
    if (!match) {
      out.push({ at: null, kind: null, data: null, raw: line });
      continue;
    }
    let data = null;
    if (match[3]) {
      try {
        data = JSON.parse(match[3]);
      } catch {
        data = null;
      }
    }
    const at = Date.parse(match[1]);
    out.push({
      at: Number.isFinite(at) ? at : null,
      kind: match[2],
      data,
      raw: line,
    });
  }
  return out;
}

function errorDetail(line) {
  const data = line.data ?? {};
  for (const key of ["message", "error", "reason", "name"]) {
    if (data[key]) return String(data[key]).slice(0, 200);
  }
  if (data && typeof data === "object" && Object.keys(data).length) {
    return JSON.stringify(data).slice(0, 200);
  }
  return String(line.raw).slice(0, 200);
}

/**
 * One turn's fields, read from the child's log and its exit state. Every
 * count comes from the log; a missing line yields null rather than a guess.
 */
export function summarizeRun({
  logText,
  stderr = "",
  phrase,
  tag = null,
  exitCode = null,
  timedOut = false,
}) {
  const lines = parseLogLines(logText);
  const ofKind = (kind) => lines.filter((line) => line.kind === kind);

  const transcripts = ofKind("caller_transcript");
  const callerText = transcripts.length
    ? String(transcripts[transcripts.length - 1].data?.text ?? "")
    : null;

  const calls = ofKind("function_call");
  const functionCalls = calls.map((line) =>
    String(line.data?.name ?? "unknown"),
  );
  const askCall = calls.find((line) => line.data?.name === "ask_braid");
  const askRequest = askCall ? String(askCall.data?.args?.request ?? "") : null;

  const assistantLines = ofKind("assistant_transcript").map((line) =>
    String(line.data?.text ?? ""),
  );

  const commit = ofKind("turn_commit")[0] ?? null;
  const signal = calls[0] ?? ofKind("response_done")[0] ?? null;
  const turnCommitToFunctionMs =
    commit && signal && commit.at !== null && signal.at !== null
      ? Math.max(0, signal.at - commit.at)
      : null;

  const decision = decideRule({ callerText: callerText ?? "" });
  const addressee = { addressed: decision.addressed, reason: decision.reason };

  const callIndex = lines.findIndex((line) => line.kind === "function_call");
  const doneAfterCall =
    callIndex >= 0
      ? lines.findIndex(
          (line, index) => index > callIndex && line.kind === "response_done",
        )
      : -1;
  const functionResponseDone =
    doneAfterCall >= 0
      ? String(lines[doneAfterCall].data?.status ?? "unknown")
      : null;

  const errors = [];
  for (const line of lines) {
    if (line.kind && ERROR_KIND.test(line.kind)) {
      errors.push(`${line.kind}: ${errorDetail(line)}`);
    }
  }
  for (const raw of String(stderr).split("\n")) {
    const text = raw.trim();
    if (text) errors.push(`stderr: ${text.slice(0, 200)}`);
  }

  return {
    tag,
    phrase,
    exit_code: exitCode,
    timed_out: Boolean(timedOut),
    caller_text: callerText,
    words: wordOverlap(phrase, callerText ?? ""),
    function_calls: functionCalls,
    ask_request: askRequest,
    assistant_lines: assistantLines,
    turn_commit_to_function_ms: turnCommitToFunctionMs,
    addressee,
    function_response_done: functionResponseDone,
    errors,
  };
}

/** One totals line over a batch: what the battery as a whole did. */
export function summarizeTotals(results) {
  const runs = results.length;
  const scores = results.map((r) => r.words?.score ?? 0);
  const overlapMean = runs
    ? Math.round((scores.reduce((a, b) => a + b, 0) / runs) * 1000) / 1000
    : 0;
  const calls = {};
  for (const result of results) {
    for (const name of result.function_calls ?? []) {
      calls[name] = (calls[name] ?? 0) + 1;
    }
  }
  const latencies = results
    .map((r) => r.turn_commit_to_function_ms)
    .filter((value) => typeof value === "number");
  return {
    totals: true,
    runs,
    overlap_mean: overlapMean,
    overlap_exact: results.filter((r) => r.words?.score === 1).length,
    function_calls: calls,
    max_turn_commit_to_function_ms: latencies.length
      ? Math.max(...latencies)
      : null,
    timed_out: results.filter((r) => r.timed_out).length,
    errors: results.reduce((sum, r) => sum + (r.errors?.length ?? 0), 0),
  };
}

// ---------------------------------------------------------------------------
// Live parts: synthesis, the child client, the ask/answer loop.
// ---------------------------------------------------------------------------

function missingTools() {
  const missing = [];
  for (const name of ["say", "ffmpeg"]) {
    const probe = spawnSync("which", [name], { encoding: "utf8" });
    if (probe.error) break;
    if (probe.status !== 0) missing.push(name);
  }
  return missing;
}

/** say -> aiff -> ffmpeg -> 24 kHz mono s16le; returns the speech PCM. */
function synthesize({ phrase, voice, workDir }) {
  const aiff = join(workDir, "phrase.aiff");
  const pcm = join(workDir, "phrase.pcm");
  const said = spawnSync("say", ["-v", voice, "-o", aiff, phrase], {
    encoding: "utf8",
    timeout: 60_000,
  });
  if (said.error) return { error: `say: ${said.error.message}` };
  if (said.status !== 0) {
    return {
      error: `say exited ${said.status}: ${String(said.stderr ?? "")
        .trim()
        .slice(0, 200)}`,
    };
  }
  const converted = spawnSync(
    "ffmpeg",
    ["-y", "-i", aiff, "-ar", String(RATE), "-ac", "1", "-f", "s16le", pcm],
    { encoding: "utf8", timeout: 60_000 },
  );
  if (converted.error) return { error: `ffmpeg: ${converted.error.message}` };
  if (converted.status !== 0) {
    return {
      error: `ffmpeg exited ${converted.status}: ${String(
        converted.stderr ?? "",
      )
        .trim()
        .slice(-200)}`,
    };
  }
  try {
    return { speech: readFileSync(pcm) };
  } catch (err) {
    return { error: `ffmpeg produced no pcm: ${err?.code ?? err}` };
  }
}

/**
 * The child's environment: ambient FISH_VOICE_* names are dropped so the
 * temp config.json is the only source of the addressee and language keys,
 * then the script's own names are set. FISH_API_KEY passes through unchanged
 * and is never printed.
 */
export function buildChildEnv({
  voiceDir,
  logFile,
  transcriptFile,
  inputFile,
  base = process.env,
}) {
  const env = {};
  for (const [name, value] of Object.entries(base)) {
    if (name.startsWith("FISH_VOICE_")) continue;
    env[name] = value;
  }
  return {
    ...env,
    FISH_VOICE_DIR: voiceDir,
    FISH_VOICE_LOG: logFile,
    FISH_VOICE_TRANSCRIPT: transcriptFile,
    FISH_VOICE_INPUT_FILE: inputFile,
    FISH_VOICE_INPUT_SPEED: "1",
    FISH_VOICE_NO_AUDIO: "1",
    FISH_VOICE_UI: "off",
    FISH_VOICE_UI_PORT: "0",
    FISH_VOICE_SPK: "0",
    FISH_VOICE_TURN_MODE: "manual",
    FISH_VOICE_VAD_MIN_SPEECH_MS: "300",
    FISH_VOICE_VAD_SILENCE_MS: "900",
    FISH_VOICE_EXIT_AFTER_TURN: "1",
  };
}

async function runTurn({
  phrase,
  tag = null,
  voice = DEFAULT_VOICE,
  leadSec = DEFAULT_LEAD_SEC,
  tailSec = DEFAULT_TAIL_SEC,
  answer = DEFAULT_ANSWER,
  answerDelayMs = ANSWER_DELAY_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const workDir = mkdtempSync(join(tmpdir(), "voice-synthetic-call-"));
  const voiceDir = join(workDir, "voice");
  mkdirSync(voiceDir, { recursive: true });
  writeFileSync(
    join(voiceDir, "config.json"),
    JSON.stringify(CHILD_CONFIG, null, 2) + "\n",
  );
  const logFile = join(voiceDir, "fish-voice.log");
  const transcriptFile = join(voiceDir, "transcript.jsonl");

  const synth = synthesize({ phrase, voice, workDir });
  if (synth.error) {
    return {
      failed: synth.error,
      result: summarizeRun({ logText: "", phrase, tag, exitCode: null }),
      logFile,
    };
  }
  const inputFile = join(workDir, "caller.pcm");
  writeFileSync(
    inputFile,
    buildInputPcm({ speech: synth.speech, leadSec, tailSec }),
  );

  const child = spawn(process.execPath, [CLIENT_PATH], {
    env: buildChildEnv({ voiceDir, logFile, transcriptFile, inputFile }),
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdoutBuf = "";
  let stderr = "";
  let timedOut = false;
  const replyTimers = [];

  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk.toString();
    let nl;
    while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
      const line = stdoutBuf.slice(0, nl);
      stdoutBuf = stdoutBuf.slice(nl + 1);
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (!message || message.type !== "ask") continue;
      const timer = setTimeout(() => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        try {
          child.stdin.write(
            JSON.stringify({ type: "answer", id: message.id, text: answer }) +
              "\n",
          );
        } catch {}
      }, answerDelayMs);
      replyTimers.push(timer);
    }
  });

  const killTimer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill("SIGTERM");
    } catch {}
    setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    }, 1000).unref?.();
  }, timeoutMs);

  const exitCode = await new Promise((resolve) => {
    child.once("exit", (code) => resolve(code));
    child.once("error", () => resolve(null));
  });
  clearTimeout(killTimer);
  for (const timer of replyTimers) clearTimeout(timer);

  let logText = "";
  try {
    logText = readFileSync(logFile, "utf8");
  } catch {}

  const result = summarizeRun({
    logText,
    stderr,
    phrase,
    tag,
    exitCode,
    timedOut,
  });
  return { result, logFile };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE =
  "usage: synthetic-call.mjs --phrase <text> [--tag <name>] [--voice <name>] [--lead <s>] [--tail <s>] [--answer <text>] [--timeout <s>] | --batch <file.jsonl>";

function parseArgs(argv) {
  const opts = {
    phrase: null,
    tag: null,
    voice: DEFAULT_VOICE,
    leadSec: DEFAULT_LEAD_SEC,
    tailSec: DEFAULT_TAIL_SEC,
    answer: DEFAULT_ANSWER,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    batch: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`);
      return argv[++i];
    };
    if (flag === "--phrase") opts.phrase = next();
    else if (flag === "--tag") opts.tag = next();
    else if (flag === "--voice") opts.voice = next();
    else if (flag === "--lead") opts.leadSec = Number(next());
    else if (flag === "--tail") opts.tailSec = Number(next());
    else if (flag === "--answer") opts.answer = next();
    else if (flag === "--timeout") opts.timeoutMs = Number(next()) * 1000;
    else if (flag === "--batch") opts.batch = next();
    else throw new Error(`unknown flag: ${flag}`);
  }
  for (const [name, value] of [
    ["--lead", opts.leadSec],
    ["--tail", opts.tailSec],
    ["--timeout", opts.timeoutMs],
  ]) {
    if (!Number.isFinite(value) || value <= 0)
      throw new Error(`${name} must be a positive number`);
  }
  if (!opts.batch && !opts.phrase) throw new Error("--phrase is required");
  return opts;
}

function readBatch(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`${path}: ${err?.code ?? "unreadable"}`);
  }
  return text
    .split("\n")
    .filter((line) => line.trim())
    .map((line, index) => {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        throw new Error(`${path}:${index + 1}: invalid JSON`);
      }
      if (!entry || typeof entry.phrase !== "string" || !entry.phrase.trim())
        throw new Error(`${path}:${index + 1}: phrase is required`);
      return {
        phrase: entry.phrase,
        tag: typeof entry.tag === "string" ? entry.tag : null,
      };
    });
}

function printRun(result, logFile) {
  process.stdout.write(JSON.stringify(result) + "\n");
  process.stdout.write(`log: ${logFile}\n`);
}

// The script's own exit code speaks for the run's delivery, not for the
// errors listed in its result line: a child that exited on its own with 0 was
// a completed turn, and anything it logged is already in the result.
function exitCodeFor(result) {
  if (result.timed_out) return 1;
  return result.exit_code === 0 ? 0 : 1;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`synthetic-call: ${err.message}\n${USAGE}\n`);
    return 2;
  }
  const missing = missingTools();
  if (missing.length) {
    process.stderr.write(`synthetic-call: missing ${missing.join(", ")}\n`);
    return 2;
  }
  if (!process.env.FISH_API_KEY) {
    process.stderr.write("synthetic-call: FISH_API_KEY is not set\n");
    return 2;
  }

  if (opts.batch) {
    let turns;
    try {
      turns = readBatch(opts.batch);
    } catch (err) {
      process.stderr.write(`synthetic-call: ${err.message}\n`);
      return 2;
    }
    const results = [];
    let failed = 0;
    for (const turn of turns) {
      const run = await runTurn({ ...opts, ...turn });
      if (run.failed) {
        failed += 1;
        process.stderr.write(`synthetic-call: ${turn.phrase}: ${run.failed}\n`);
      }
      printRun(run.result, run.logFile);
      results.push(run.result);
    }
    process.stdout.write(JSON.stringify(summarizeTotals(results)) + "\n");
    return failed > 0 || results.some((r) => exitCodeFor(r) !== 0) ? 1 : 0;
  }

  const run = await runTurn(opts);
  printRun(run.result, run.logFile);
  if (run.failed) {
    process.stderr.write(`synthetic-call: ${run.failed}\n`);
    return 1;
  }
  return exitCodeFor(run.result);
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`synthetic-call: ${err?.stack ?? err}\n`);
      process.exitCode = 1;
    });
}
