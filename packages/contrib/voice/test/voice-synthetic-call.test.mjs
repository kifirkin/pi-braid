// Synthetic caller turns: the pure parts of the live instrument. The input
// builder places the speech at the lead offset, the overlap score is 1 for an
// exact phrase and 0 for disjoint text, and the summary reads every field from
// a hand-written log fixture (including a run whose transcript dropped the
// first phrase, which must report overlap below 1). No network, no audio.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ANSWER_DELAY_MS,
  BYTES_PER_SAMPLE,
  DEFAULT_LEAD_SEC,
  DEFAULT_TAIL_SEC,
  RATE,
  buildChildEnv,
  buildInputPcm,
  normalizeTokens,
  parseLogLines,
  silenceBytes,
  summarizeRun,
  summarizeTotals,
  wordOverlap,
} from "../scripts/synthetic-call.mjs";

const CLOCK_LOG = [
  `2026-12-23T12:30:00.100Z started {"url":"wss://api.fish.audio/v1/realtime?model=realtime-1-mini","mic":"/tmp/caller.pcm"}`,
  `2026-12-23T12:30:00.400Z session_updated {"language":"ru"}`,
  `2026-12-23T12:30:04.400Z turn_start {"mode":"manual"}`,
  `2026-12-23T12:30:06.900Z turn_commit {"speech_ms":2400,"reason":"gate_open","person_id":null,"confidence":null,"margin":null}`,
  `2026-12-23T12:30:07.500Z caller_transcript {"chars":29,"text":"Бри, привет, который час?","speaker_person_id":null}`,
  `2026-12-23T12:30:07.600Z addressee_decision {"mode":"shadow","arm":"rule","decision":"address","reason":"address_cue"}`,
  `2026-12-23T12:30:08.300Z function_call {"name":"get_time","call_id":"call_1","args":{}}`,
  `2026-12-23T12:30:08.310Z assistant_transcript {"chars":21,"text":"Сейчас пятнадцать часов."}`,
  `2026-12-23T12:30:08.320Z response_done {"response_id":"resp_1","status":"completed","reason":null,"output":["function_call:get_time"]}`,
  `2026-12-23T12:30:08.900Z shutdown {"reason":"probe_done"}`,
].join("\n");

const ASK_LOG = [
  `2026-12-23T12:31:04.000Z turn_start {"mode":"manual"}`,
  `2026-12-23T12:31:06.200Z turn_commit {"speech_ms":3100,"reason":"gate_open","person_id":null,"confidence":null,"margin":null}`,
  `2026-12-23T12:31:06.900Z caller_transcript {"chars":60,"text":"Бриджит, проверь, какие задачи у нас в журнале на сегодня.","speaker_person_id":null}`,
  `2026-12-23T12:31:07.800Z function_call {"name":"ask_braid","call_id":"call_2","args":{"request":"Какие задачи у нас в журнале на сегодня?"}}`,
  `2026-12-23T12:31:07.820Z assistant_transcript {"chars":17,"text":"Сейчас проверю."}`,
  `2026-12-23T12:31:07.850Z ask_sent {"call_id":"call_2","chars":37}`,
  `2026-12-23T12:31:07.900Z response_done {"response_id":"resp_2","status":"completed","reason":null,"output":["function_call:ask_braid"]}`,
  `2026-12-23T12:31:08.700Z answer_received {"call_id":"call_2","chars":24}`,
  `2026-12-23T12:31:09.100Z response_done {"response_id":"resp_3","status":"completed","reason":null,"output":["message"]}`,
  `2026-12-23T12:31:09.500Z shutdown {"reason":"probe_done"}`,
].join("\n");

// A turn whose transmit lost the first phrase: the transcript starts after it.
const DROPPED_LEAD_LOG = [
  `2026-12-23T12:32:04.000Z turn_start {"mode":"manual"}`,
  `2026-12-23T12:32:06.200Z turn_commit {"speech_ms":2300,"reason":"gate_open","person_id":null,"confidence":null,"margin":null}`,
  `2026-12-23T12:32:06.900Z caller_transcript {"chars":14,"text":"который час?","speaker_person_id":null}`,
  `2026-12-23T12:32:07.700Z response_done {"response_id":"resp_4","status":"completed","reason":null,"output":["message"]}`,
  `2026-12-23T12:32:08.000Z shutdown {"reason":"probe_done"}`,
].join("\n");

test("input builder places the speech at the lead offset", () => {
  const speech = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
  const pcm = buildInputPcm({ speech, leadSec: 4.0, tailSec: 2.5 });
  const leadBytes = 4.0 * RATE * BYTES_PER_SAMPLE;
  const tailBytes = 2.5 * RATE * BYTES_PER_SAMPLE;
  assert.equal(leadBytes, 192_000);
  assert.equal(tailBytes, 120_000);
  assert.equal(pcm.length, leadBytes + speech.length + tailBytes);
  assert.deepEqual(pcm.subarray(leadBytes, leadBytes + speech.length), speech);
  assert.ok(pcm.subarray(0, leadBytes).every((b) => b === 0));
  assert.ok(pcm.subarray(leadBytes + speech.length).every((b) => b === 0));
});

test("input builder uses the defaults and honours overridden durations", () => {
  assert.equal(silenceBytes(DEFAULT_LEAD_SEC), 192_000);
  assert.equal(silenceBytes(DEFAULT_TAIL_SEC), 120_000);
  const speech = Buffer.alloc(960, 7);
  const short = buildInputPcm({ speech, leadSec: 0.4, tailSec: 0 });
  assert.equal(short.length, 0.4 * RATE * BYTES_PER_SAMPLE + speech.length);
  assert.deepEqual(
    short.subarray(19_200, 19_200 + speech.length),
    speech,
    "the speech starts at the 0.4 s lead offset",
  );
  assert.equal(buildInputPcm({ speech }).length, 312_000 + speech.length);
});

test("normalized overlap is 1 for an exact phrase and 0 for disjoint text", () => {
  const exact = wordOverlap(
    "Бри, привет. Который час?",
    "бри привет который час",
  );
  assert.deepEqual(exact, { matched: 4, total: 4, score: 1 });
  const disjoint = wordOverlap(
    "Бри, привет. Который час?",
    "расскажи про погоду в Москве",
  );
  assert.deepEqual(disjoint, { matched: 0, total: 4, score: 0 });
  assert.deepEqual(normalizeTokens("  Ёлка,  ёж-и  "), ["ёлка", "ёж", "и"]);
  const empty = wordOverlap("", "что-нибудь");
  assert.deepEqual(empty, { matched: 0, total: 0, score: 0 });
});

test("overlap counts repeated phrase words once each", () => {
  const once = wordOverlap("Бри, бри, который час", "бри который час");
  assert.deepEqual(once, { matched: 3, total: 4, score: 0.75 });
});

test("log lines parse into time, kind and data", () => {
  const lines = parseLogLines(CLOCK_LOG);
  assert.equal(lines.length, 10);
  const commit = lines.find((line) => line.kind === "turn_commit");
  assert.equal(commit.at, Date.parse("2026-12-23T12:30:06.900Z"));
  assert.equal(commit.data.reason, "gate_open");
  const start = lines.find((line) => line.kind === "started");
  assert.equal(start.data.mic, "/tmp/caller.pcm");
});

test("the clock run yields every summary field from its log", () => {
  const summary = summarizeRun({
    logText: CLOCK_LOG,
    phrase: "Бри, привет. Который час?",
    tag: "clock",
    exitCode: 0,
    timedOut: false,
  });
  assert.equal(summary.tag, "clock");
  assert.equal(summary.phrase, "Бри, привет. Который час?");
  assert.equal(summary.exit_code, 0);
  assert.equal(summary.timed_out, false);
  assert.equal(summary.caller_text, "Бри, привет, который час?");
  assert.deepEqual(summary.words, { matched: 4, total: 4, score: 1 });
  assert.deepEqual(summary.function_calls, ["get_time"]);
  assert.equal(summary.ask_request, null);
  assert.deepEqual(summary.assistant_lines, ["Сейчас пятнадцать часов."]);
  assert.equal(summary.turn_commit_to_function_ms, 1400);
  assert.deepEqual(summary.addressee, {
    addressed: true,
    reason: "address_cue",
  });
  assert.equal(summary.function_response_done, "completed");
  assert.deepEqual(summary.errors, []);
  assert.deepEqual(Object.keys(summary), [
    "tag",
    "phrase",
    "exit_code",
    "timed_out",
    "caller_text",
    "words",
    "function_calls",
    "ask_request",
    "assistant_lines",
    "turn_commit_to_function_ms",
    "addressee",
    "function_response_done",
    "errors",
  ]);
});

test("an ask_braid run reports the request from the function call args", () => {
  const summary = summarizeRun({
    logText: ASK_LOG,
    phrase: "Бриджет, проверь, какие задачи у нас в журнале на сегодня.",
    tag: "journal",
    exitCode: 0,
  });
  assert.deepEqual(summary.function_calls, ["ask_braid"]);
  assert.equal(summary.ask_request, "Какие задачи у нас в журнале на сегодня?");
  assert.equal(summary.turn_commit_to_function_ms, 1600);
  assert.equal(summary.function_response_done, "completed");
  assert.equal(summary.addressee.reason, "address_cue");
  assert.deepEqual(summary.words, { matched: 9, total: 10, score: 0.9 });
});

test("a turn with no address cue is reported as not addressed", () => {
  const summary = summarizeRun({
    logText: DROPPED_LEAD_LOG,
    phrase: "Привет, как дела?",
    tag: "smalltalk",
    exitCode: 2,
  });
  assert.equal(summary.addressee.addressed, false);
  assert.equal(summary.addressee.reason, "no_address_cue");
  assert.equal(summary.function_calls.length, 0);
  assert.equal(summary.function_response_done, null);
  assert.equal(summary.ask_request, null);
  assert.equal(summary.exit_code, 2);
});

test("a dropped first phrase shows up as overlap below 1", () => {
  const summary = summarizeRun({
    logText: DROPPED_LEAD_LOG,
    phrase: "Бри, привет. Который час?",
    tag: "clock-short-lead",
    exitCode: 0,
  });
  assert.equal(summary.caller_text, "который час?");
  assert.deepEqual(summary.words, { matched: 2, total: 4, score: 0.5 });
  assert.ok(summary.words.score < 1);
  // The lost phrase carried the name cue, so the rule arm sees no address cue.
  assert.equal(summary.addressee.addressed, false);
  assert.equal(summary.addressee.reason, "no_address_cue");
});

test("a missing caller transcript yields null text and a zero overlap", () => {
  const summary = summarizeRun({
    logText: `2026-12-23T12:33:00.000Z started {"url":"wss://api.fish.audio/v1/realtime"}\n`,
    phrase: "Бри, привет. Который час?",
    tag: "no-transcript",
    exitCode: 0,
    timedOut: true,
  });
  assert.equal(summary.caller_text, null);
  assert.deepEqual(summary.words, { matched: 0, total: 4, score: 0 });
  assert.equal(summary.turn_commit_to_function_ms, null);
  assert.equal(summary.timed_out, true);
  assert.deepEqual(summary.addressee, {
    addressed: false,
    reason: "no_address_cue",
  });
});

test("errors carry the log's error lines and the child's stderr", () => {
  const logText = [
    `2026-12-23T12:34:00.000Z turn_commit {"speech_ms":900,"reason":"gate_open"}`,
    `2026-12-23T12:34:00.100Z fish_error {"code":"invalid_request","message":"bad audio"}`,
    `2026-12-23T12:34:00.200Z ws_error {"message":"socket hang up"}`,
    `2026-12-23T12:34:00.300Z caller_transcript_failed {"error":"no speech"}`,
    `2026-12-23T12:34:00.400Z addressee_fallback {"arm":"jev","error":"timeout"}`,
    `2026-12-23T12:34:00.500Z shutdown {"reason":"probe_done"}`,
  ].join("\n");
  const summary = summarizeRun({
    logText,
    stderr: "something on stderr\n\n",
    phrase: "Бри, привет.",
    tag: "errors",
    exitCode: 1,
  });
  assert.equal(summary.errors.length, 5);
  assert.ok(summary.errors.some((e) => e.startsWith("fish_error: bad audio")));
  assert.ok(
    summary.errors.some((e) => e.startsWith("ws_error: socket hang up")),
  );
  assert.ok(
    summary.errors.some((e) => e.startsWith("caller_transcript_failed:")),
  );
  assert.ok(
    summary.errors.some((e) => e.startsWith("addressee_fallback: timeout")),
  );
  assert.equal(summary.errors[4], "stderr: something on stderr");
  assert.ok(
    summary.errors.some((e) => e.startsWith("addressee_fallback: timeout")),
  );
  assert.equal(summary.exit_code, 1);
});

test("the totals line aggregates overlap, functions and latency", () => {
  const clock = summarizeRun({
    logText: CLOCK_LOG,
    phrase: "Бри, привет. Который час?",
    tag: "clock",
    exitCode: 0,
  });
  const ask = summarizeRun({
    logText: ASK_LOG,
    phrase: "Бриджет, проверь, какие задачи у нас в журнале на сегодня.",
    tag: "journal",
    exitCode: 0,
  });
  const dropped = summarizeRun({
    logText: DROPPED_LEAD_LOG,
    phrase: "Бри, привет. Который час?",
    tag: "clock-short-lead",
    exitCode: 0,
  });
  const totals = summarizeTotals([clock, ask, dropped]);
  assert.equal(totals.totals, true);
  assert.equal(totals.runs, 3);
  assert.equal(totals.overlap_mean, 0.8);
  assert.equal(totals.overlap_exact, 1);
  assert.deepEqual(totals.function_calls, { get_time: 1, ask_braid: 1 });
  assert.equal(totals.max_turn_commit_to_function_ms, 1600);
  assert.equal(totals.timed_out, 0);
  assert.equal(totals.errors, 0);
});

test("the child env drops ambient FISH_VOICE_* names and sets its own", () => {
  const env = buildChildEnv({
    voiceDir: "/tmp/x/voice",
    logFile: "/tmp/x/voice/fish-voice.log",
    transcriptFile: "/tmp/x/voice/transcript.jsonl",
    inputFile: "/tmp/x/caller.pcm",
    base: {
      PATH: "/usr/bin",
      FISH_API_KEY: "key-not-printed",
      FISH_VOICE_ADDRESSEE: "on",
      FISH_VOICE_ADDRESSEE_ARM: "jev",
      FISH_VOICE_EXIT_AFTER_TURN: "0",
      HOME: "/tmp/synthetic-home",
    },
  });
  assert.equal(env.FISH_VOICE_ADDRESSEE, undefined);
  assert.equal(env.FISH_VOICE_ADDRESSEE_ARM, undefined);
  assert.equal(env.FISH_VOICE_DIR, "/tmp/x/voice");
  assert.equal(env.FISH_VOICE_INPUT_FILE, "/tmp/x/caller.pcm");
  assert.equal(env.FISH_VOICE_INPUT_SPEED, "1");
  assert.equal(env.FISH_VOICE_NO_AUDIO, "1");
  assert.equal(env.FISH_VOICE_UI, "off");
  assert.equal(env.FISH_VOICE_UI_PORT, "0");
  assert.equal(env.FISH_VOICE_SPK, "0");
  assert.equal(env.FISH_VOICE_TURN_MODE, "manual");
  assert.equal(env.FISH_VOICE_VAD_MIN_SPEECH_MS, "300");
  assert.equal(env.FISH_VOICE_VAD_SILENCE_MS, "900");
  assert.equal(env.FISH_VOICE_EXIT_AFTER_TURN, "1");
  assert.equal(env.FISH_API_KEY, "key-not-printed");
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.HOME, "/tmp/synthetic-home");
  assert.equal(ANSWER_DELAY_MS, 800);
});
