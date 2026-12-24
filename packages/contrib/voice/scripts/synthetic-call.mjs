#!/usr/bin/env node
// Drive one synthesized caller turn through the real voice client against the
// live Fish endpoint, with no microphone and no speaker: say -> ffmpeg -> 24
// kHz mono s16le, a lead of silence ahead of the speech, the real client on a
// throwaway voice directory, the parent answering each ask_braid message, and
// one JSON result line per turn read back from the child's log.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { LANGUAGE_PATTERN } from "../config.mjs";

export const RATE = 24000;
export const BYTES_PER_SAMPLE = 2;
export const DEFAULT_VOICE = "Milena";
export const DEFAULT_LEAD_SEC = 4.0;
export const DEFAULT_TAIL_SEC = 2.5;
export const DEFAULT_ANSWER = "Проверила, всё в порядке.";
export const DEFAULT_TIMEOUT_MS = 90_000;
export const ANSWER_DELAY_MS = 800;
export const DEFAULT_NOTICE_MS = 0;
export const DEFAULT_FOLLOWUP_WAIT_SEC = 20;
export const STOP_GRACE_MS = 3000;
export const DEFAULT_LANGUAGE = "ru";
const LOG_POLL_MS = 100;

const ASK_KINDS = new Set(["ask_sent", "fallback_ask", "jev_ask"]);

const HERE = dirname(fileURLToPath(import.meta.url));
const CLIENT_PATH = join(HERE, "..", "fish-realtime-voice.mjs");

// The voice directory the child reads config.json from: the addressee gate
// runs in shadow on the rule arm so every turn is still answered and the rule
// decision is logged beside the transcript, and the language comes from the
// caller (--language, SYNTHETIC_CALL_LANGUAGE or the default) so a batch in
// another language is transcribed under its own code.
export function buildChildConfig({ language = DEFAULT_LANGUAGE } = {}) {
  return {
    language,
    addressee: "shadow",
    addresseeArm: "rule",
    calibration: true,
  };
}

/** Lowercased ISO 639 code or auto; anything else is refused before a call. */
export function normalizeLanguage(value) {
  const language = String(value ?? "")
    .trim()
    .toLowerCase();
  if (!LANGUAGE_PATTERN.test(language)) {
    throw new Error(
      "--language must be an ISO 639 code (ru, en, ru-RU) or auto",
    );
  }
  return language;
}

/** The language a run uses: the flag, then SYNTHETIC_CALL_LANGUAGE, then ru. */
export function resolveLanguage(flag, env = process.env) {
  return normalizeLanguage(
    flag ?? env.SYNTHETIC_CALL_LANGUAGE ?? DEFAULT_LANGUAGE,
  );
}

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
 * speech, a tail of silence. The client's streamer arms its pacing clock only
 * once the session is ready, so the handshake spends no bytes and the lead is
 * streamed as extra silence ahead of the speech.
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
 * The follow-up state read from the child's log: whether an ask went out, the
 * last assistant line spoken after the answer arrived, and the delay from
 * answer_received to the first later assistant_transcript or non-tool
 * response_done. A run with no ask yields followup_seen null.
 */
function summarizeFollowup(lines) {
  const ofKind = (kind) => lines.filter((line) => line.kind === kind);
  const answers = ofKind("answer_received");
  const askCalls = lines.filter(
    (line) => line.kind === "function_call" && line.data?.name === "ask_braid",
  );
  const askEvents = lines.filter((line) => ASK_KINDS.has(line.kind));
  const hadAsk =
    answers.length > 0 || askCalls.length > 0 || askEvents.length > 0;
  if (!hadAsk) {
    return {
      hadAsk: false,
      followupSeen: null,
      answerLine: null,
      answerToFollowupMs: null,
    };
  }
  const anchor = answers[0] ?? null;
  if (!anchor) {
    return {
      hadAsk: true,
      followupSeen: false,
      answerLine: null,
      answerToFollowupMs: null,
    };
  }
  const anchorIndex = lines.indexOf(anchor);
  // The tool response is the one carrying ask_braid; its response_done and
  // assistant_transcript can land after answer_received when the answer
  // outruns the first response, so exclude everything up to that response's
  // end from the follow-up evidence.
  let toolDoneLines = ofKind("response_done").filter((line) => {
    const output = Array.isArray(line.data?.output) ? line.data.output : [];
    return output.some(
      (item) =>
        typeof item === "string" && item.startsWith("function_call:ask_braid"),
    );
  });
  if (toolDoneLines.length === 0) {
    const beforeAnchor = lines.slice(0, anchorIndex);
    const lastDone = [...beforeAnchor]
      .reverse()
      .find((line) => line.kind === "response_done");
    if (lastDone) toolDoneLines = [lastDone];
  }
  const toolResponseIds = new Set(
    toolDoneLines.map((line) => line.data?.response_id).filter(Boolean),
  );
  const toolDoneIndex = toolDoneLines.reduce(
    (max, line) => Math.max(max, lines.indexOf(line)),
    -1,
  );
  const afterStart = Math.max(anchorIndex, toolDoneIndex) + 1;
  // A response created before the answer arrived (the server's own filler while
  // the tool result is held) can finish after it. Its transcript and
  // response_done are not the follow-up; only a response created after the
  // answer is. A response without a response_created line in the log keeps the
  // old treatment.
  const createdIndex = new Map();
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const rid =
      line.kind === "response_created" ? line.data?.response_id : null;
    if (rid && !createdIndex.has(rid)) createdIndex.set(rid, index);
  }
  const createdAfterAnswer = (rid) => {
    const index = createdIndex.get(rid);
    return index === undefined || index > anchorIndex;
  };
  const assistantAfter = [];
  for (let index = afterStart; index < lines.length; index++) {
    const line = lines[index];
    if (line.kind !== "assistant_transcript") continue;
    // The client logs the transcript just before its own response_done.
    let done = index + 1;
    while (done < lines.length && lines[done].kind !== "response_done") done++;
    const rid = done < lines.length ? lines[done].data?.response_id : null;
    if (rid && !createdAfterAnswer(rid)) continue;
    assistantAfter.push(line);
  }
  const lastAssistant = assistantAfter[assistantAfter.length - 1] ?? null;
  const answerLine = lastAssistant
    ? String(lastAssistant.data?.text ?? "")
    : null;
  const secondResponses = [];
  for (let index = afterStart; index < lines.length; index++) {
    const line = lines[index];
    if (line.kind !== "response_done") continue;
    const rid = line.data?.response_id;
    if (!rid || toolResponseIds.has(rid) || !createdAfterAnswer(rid)) continue;
    secondResponses.push(line);
  }
  const followupSeen = Boolean(
    answerLine !== null || secondResponses.length > 0,
  );
  let answerToFollowupMs = null;
  if (anchor.at !== null) {
    for (const line of [...assistantAfter, ...secondResponses]) {
      if (line.at === null) continue;
      const delta = Math.max(0, line.at - anchor.at);
      if (answerToFollowupMs === null || delta < answerToFollowupMs)
        answerToFollowupMs = delta;
    }
  }
  return { hadAsk, followupSeen, answerLine, answerToFollowupMs };
}

function deriveStoppedBy(lines, follow) {
  if (!follow.hadAsk) {
    return lines.some((line) => line.kind === "response_done") ? "exit" : null;
  }
  const shutdown = [...lines]
    .reverse()
    .find((line) => line.kind === "shutdown");
  const reason = shutdown?.data?.reason;
  if (reason === "parent_stop")
    return follow.followupSeen ? "followup" : "timeout";
  return reason ? "exit" : null;
}

/** The addressed flag of a logged addressee_decision line; older lines carry
 *  decision instead of action. */
function loggedAddressed(data) {
  if (typeof data?.addressed === "boolean") return data.addressed;
  const action = data?.action ?? data?.decision;
  if (action === "suppress") return false;
  if (action === "address" || action === "defer" || action === "fail_open")
    return true;
  return null;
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
  followUp = false,
  stoppedBy = null,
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

  const decisionLine = ofKind("addressee_decision").at(-1) ?? null;
  const addressee = decisionLine
    ? {
        addressed: loggedAddressed(decisionLine.data),
        reason: decisionLine.data?.reason ?? null,
      }
    : null;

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

  const follow = followUp ? summarizeFollowup(lines) : null;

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
    followup_seen: follow ? follow.followupSeen : null,
    answer_line: follow ? follow.answerLine : null,
    answer_to_followup_ms: follow ? follow.answerToFollowupMs : null,
    stopped_by: follow ? (stoppedBy ?? deriveStoppedBy(lines, follow)) : null,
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
  const followupLatencies = results
    .map((r) => r.answer_to_followup_ms)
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
    followups_seen: results.filter((r) => r.followup_seen === true).length,
    answer_to_followup_ms_max: followupLatencies.length
      ? Math.max(...followupLatencies)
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
  followUp = false,
  thinking = true,
  base = process.env,
}) {
  const env = {};
  for (const [name, value] of Object.entries(base)) {
    if (name.startsWith("FISH_VOICE_")) continue;
    env[name] = value;
  }
  const childEnv = {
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
    FISH_VOICE_THINKING: thinking ? "1" : "0",
  };
  if (!followUp) childEnv.FISH_VOICE_EXIT_AFTER_TURN = "1";
  return childEnv;
}

async function runTurn({
  phrase,
  tag = null,
  voice = DEFAULT_VOICE,
  language = null,
  leadSec = DEFAULT_LEAD_SEC,
  tailSec = DEFAULT_TAIL_SEC,
  answer = DEFAULT_ANSWER,
  answerDelayMs = ANSWER_DELAY_MS,
  noticeMs = DEFAULT_NOTICE_MS,
  thinking = true,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  followUp = false,
  followupWaitMs = DEFAULT_FOLLOWUP_WAIT_SEC * 1000,
}) {
  const chosenLanguage = resolveLanguage(language);
  const workDir = mkdtempSync(join(tmpdir(), "voice-synthetic-call-"));
  const voiceDir = join(workDir, "voice");
  mkdirSync(voiceDir, { recursive: true });
  writeFileSync(
    join(voiceDir, "config.json"),
    JSON.stringify(buildChildConfig({ language: chosenLanguage }), null, 2) +
      "\n",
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
    env: buildChildEnv({
      voiceDir,
      logFile,
      transcriptFile,
      inputFile,
      followUp,
      thinking,
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdoutBuf = "";
  let stderr = "";
  let timedOut = false;
  const replyTimers = [];
  const noticeTimers = new Map();
  let answerWaitTimer = null;
  let stopKillTimer = null;
  let pollTimer = null;
  let stoppedBy = null;
  let stopSent = false;

  const readLog = () => {
    try {
      return readFileSync(logFile, "utf8");
    } catch {
      return "";
    }
  };

  const requestStop = (reason) => {
    if (stopSent) return;
    stopSent = true;
    stoppedBy = reason;
    try {
      child.stdin.write(JSON.stringify({ type: "stop" }) + "\n");
    } catch {}
    stopKillTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    }, STOP_GRACE_MS);
    stopKillTimer.unref?.();
  };

  const inspectFollowupLog = () => {
    if (!followUp || stopSent) return;
    const lines = parseLogLines(readLog());
    const follow = summarizeFollowup(lines);
    if (follow.hadAsk) {
      if (follow.followupSeen === true) requestStop("followup");
      return;
    }
    // No ask went out: the first response_done completes the turn, so there
    // is no follow-up to wait for and the child would otherwise idle.
    if (lines.some((line) => line.kind === "response_done")) {
      requestStop("exit");
    }
  };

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
      if (noticeMs > 0) {
        const noticeTimer = setTimeout(() => {
          noticeTimers.delete(message.id);
          if (child.exitCode !== null || child.signalCode !== null) return;
          if (followUp && stopSent) return;
          try {
            child.stdin.write(
              JSON.stringify({ type: "notice", id: message.id }) + "\n",
            );
          } catch {}
        }, noticeMs);
        noticeTimers.set(message.id, noticeTimer);
      }
      const timer = setTimeout(() => {
        const pendingNotice = noticeTimers.get(message.id);
        if (pendingNotice) {
          clearTimeout(pendingNotice);
          noticeTimers.delete(message.id);
        }
        if (child.exitCode !== null || child.signalCode !== null) return;
        if (followUp && stopSent) return;
        try {
          child.stdin.write(
            JSON.stringify({ type: "answer", id: message.id, text: answer }) +
              "\n",
          );
          if (followUp && !stopSent) {
            if (answerWaitTimer) clearTimeout(answerWaitTimer);
            answerWaitTimer = setTimeout(
              () => requestStop("timeout"),
              followupWaitMs,
            );
          }
        } catch {}
      }, answerDelayMs);
      replyTimers.push(timer);
    }
  });

  if (followUp) {
    pollTimer = setInterval(inspectFollowupLog, LOG_POLL_MS);
    pollTimer.unref?.();
  }

  const killTimer = setTimeout(() => {
    timedOut = true;
    if (followUp && stoppedBy === null) stoppedBy = "timeout";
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
  for (const timer of noticeTimers.values()) clearTimeout(timer);
  noticeTimers.clear();
  if (answerWaitTimer) clearTimeout(answerWaitTimer);
  if (stopKillTimer) clearTimeout(stopKillTimer);
  if (pollTimer) clearInterval(pollTimer);
  if (followUp && stoppedBy === null) stoppedBy = "exit";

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
    followUp,
    stoppedBy: followUp ? stoppedBy : null,
  });
  return { result, logFile };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE =
  "usage: synthetic-call.mjs --phrase <text> [--tag <name>] [--voice <name>] [--language <code>] [--lead <s>] [--tail <s>] [--answer <text>] [--answer-delay-ms <ms>] [--notice-ms <ms>] [--thinking on|off] [--timeout <s>] [--follow-up] [--followup-wait <s>] | --batch <file.jsonl>";

export function parseArgs(argv) {
  const opts = {
    phrase: null,
    tag: null,
    voice: DEFAULT_VOICE,
    language: null,
    leadSec: DEFAULT_LEAD_SEC,
    tailSec: DEFAULT_TAIL_SEC,
    answer: DEFAULT_ANSWER,
    answerDelayMs: ANSWER_DELAY_MS,
    noticeMs: DEFAULT_NOTICE_MS,
    thinking: true,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    followUp: false,
    followupWaitMs: DEFAULT_FOLLOWUP_WAIT_SEC * 1000,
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
    else if (flag === "--language") opts.language = normalizeLanguage(next());
    else if (flag === "--lead") opts.leadSec = Number(next());
    else if (flag === "--tail") opts.tailSec = Number(next());
    else if (flag === "--answer") opts.answer = next();
    else if (flag === "--answer-delay-ms") opts.answerDelayMs = Number(next());
    else if (flag === "--notice-ms") {
      const value = Number(next());
      if (!Number.isFinite(value) || value <= 0)
        throw new Error("--notice-ms must be a positive number");
      opts.noticeMs = value;
    } else if (flag === "--thinking") {
      const value = String(next()).trim().toLowerCase();
      if (["on", "1", "true"].includes(value)) opts.thinking = true;
      else if (["off", "0", "false"].includes(value)) opts.thinking = false;
      else throw new Error("--thinking must be on or off");
    } else if (flag === "--timeout") opts.timeoutMs = Number(next()) * 1000;
    else if (flag === "--follow-up") opts.followUp = true;
    else if (flag === "--followup-wait")
      opts.followupWaitMs = Number(next()) * 1000;
    else if (flag === "--batch") opts.batch = next();
    else throw new Error(`unknown flag: ${flag}`);
  }
  for (const [name, value] of [
    ["--lead", opts.leadSec],
    ["--tail", opts.tailSec],
    ["--answer-delay-ms", opts.answerDelayMs],
    ["--timeout", opts.timeoutMs],
    ["--followup-wait", opts.followupWaitMs],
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
