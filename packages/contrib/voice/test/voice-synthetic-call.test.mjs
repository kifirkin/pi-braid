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
  DEFAULT_FOLLOWUP_WAIT_SEC,
  DEFAULT_LANGUAGE,
  DEFAULT_LEAD_SEC,
  DEFAULT_TAIL_SEC,
  RATE,
  STOP_GRACE_MS,
  buildChildConfig,
  buildChildEnv,
  buildInputPcm,
  normalizeLanguage,
  normalizeTokens,
  parseArgs,
  parseLogLines,
  resolveLanguage,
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
  `2026-12-23T12:31:06.920Z addressee_decision {"mode":"shadow","arm":"rule","decision":"address","reason":"address_cue"}`,
  `2026-12-23T12:31:07.800Z function_call {"name":"ask_braid","call_id":"call_2","args":{"request":"Какие задачи у нас в журнале на сегодня?"}}`,
  `2026-12-23T12:31:07.820Z assistant_transcript {"chars":17,"text":"Сейчас проверю."}`,
  `2026-12-23T12:31:07.850Z ask_sent {"call_id":"call_2","chars":37}`,
  `2026-12-23T12:31:07.900Z response_done {"response_id":"resp_2","status":"completed","reason":null,"output":["function_call:ask_braid"]}`,
  `2026-12-23T12:31:08.700Z answer_received {"call_id":"call_2","chars":24}`,
  `2026-12-23T12:31:09.100Z response_done {"response_id":"resp_3","status":"completed","reason":null,"output":["message"]}`,
  `2026-12-23T12:31:09.500Z shutdown {"reason":"probe_done"}`,
].join("\n");

// An ask_braid turn carried through to the spoken answer: the tool response
// ends first, the answer arrives, and a second response speaks it.
const FOLLOWUP_LOG = [
  `2026-12-23T12:35:00.000Z turn_start {"mode":"manual"}`,
  `2026-12-23T12:35:02.000Z turn_commit {"speech_ms":3100,"reason":"gate_open","person_id":null,"confidence":null,"margin":null}`,
  `2026-12-23T12:35:02.700Z caller_transcript {"chars":38,"text":"Бри, напомни, что мы делали вчера.","speaker_person_id":null}`,
  `2026-12-23T12:35:03.600Z function_call {"name":"ask_braid","call_id":"call_3","args":{"request":"Напомни, что мы делали вчера."}}`,
  `2026-12-23T12:35:03.620Z assistant_transcript {"chars":17,"text":"Сейчас проверю."}`,
  `2026-12-23T12:35:03.650Z ask_sent {"call_id":"call_3","chars":30}`,
  `2026-12-23T12:35:03.700Z response_done {"response_id":"resp_b1","status":"completed","reason":null,"output":["function_call:ask_braid"]}`,
  `2026-12-23T12:35:04.500Z answer_received {"call_id":"call_3","chars":24}`,
  `2026-12-23T12:35:05.300Z followup_requested {"count":1,"kinds":["answer"],"call_ids":["call_3"]}`,
  `2026-12-23T12:35:06.200Z assistant_transcript {"chars":51,"text":"Вчера мы разбирали очередь задач и починили голосовой мост."}`,
  `2026-12-23T12:35:06.210Z response_done {"response_id":"resp_b2","status":"completed","reason":null,"output":["message"]}`,
  `2026-12-23T12:35:06.300Z shutdown {"reason":"parent_stop"}`,
].join("\n");

// The answer arrives before the tool response finishes: the interim line and
// the tool response_done land after answer_received and must not count as the
// follow-up response.
const LATE_TOOL_RESPONSE_LOG = [
  `2026-12-23T12:37:00.000Z turn_start {"mode":"manual"}`,
  `2026-12-23T12:37:01.600Z function_call {"name":"ask_braid","call_id":"call_5","args":{"request":"Напомни, что мы делали вчера."}}`,
  `2026-12-23T12:37:01.620Z ask_sent {"call_id":"call_5","chars":30}`,
  `2026-12-23T12:37:02.400Z answer_received {"call_id":"call_5","chars":25}`,
  `2026-12-23T12:37:02.500Z assistant_transcript {"chars":17,"text":"Проверяю с Braid."}`,
  `2026-12-23T12:37:02.501Z response_done {"response_id":"resp_d1","status":"completed","reason":null,"output":["message","function_call:ask_braid"]}`,
  `2026-12-23T12:37:02.510Z followup_requested {"count":1,"kinds":["answer"],"call_ids":["call_5"]}`,
  `2026-12-23T12:37:05.900Z assistant_transcript {"chars":24,"text":"Проверила, всё в порядке."}`,
  `2026-12-23T12:37:05.910Z response_done {"response_id":"resp_d2","status":"completed","reason":null,"output":["message"]}`,
  `2026-12-23T12:37:06.000Z shutdown {"reason":"parent_stop"}`,
].join("\n");

// The same ask answered, but no second response ever logged.
const ANSWER_ONLY_LOG = [
  `2026-12-23T12:36:00.000Z turn_start {"mode":"manual"}`,
  `2026-12-23T12:36:01.600Z function_call {"name":"ask_braid","call_id":"call_4","args":{"request":"Проверь журнал."}}`,
  `2026-12-23T12:36:01.610Z ask_sent {"call_id":"call_4","chars":13}`,
  `2026-12-23T12:36:01.700Z response_done {"response_id":"resp_c1","status":"completed","reason":null,"output":["function_call:ask_braid"]}`,
  `2026-12-23T12:36:02.500Z answer_received {"call_id":"call_4","chars":24}`,
  `2026-12-23T12:36:22.600Z shutdown {"reason":"parent_stop"}`,
].join("\n");

// The stitched lines upstream of an answer received: the tool response ends
// before the answer, and a server filler response created while the tool
// result was held finishes after the answer. The answer is spoken by a
// response created after the answer arrived.
const HELD_WITH_FILLER_LOG = [
  `2026-12-23T12:40:00.000Z turn_start {"mode":"manual"}`,
  `2026-12-23T12:40:02.000Z turn_commit {"speech_ms":3100,"reason":"gate_open"}`,
  `2026-12-23T12:40:02.700Z caller_transcript {"chars":38,"text":"Бри, напомни, что мы делали вчера."}`,
  `2026-12-23T12:40:03.600Z function_call {"name":"ask_braid","call_id":"call_6","args":{"request":"Напомни, что мы делали вчера."}}`,
  `2026-12-23T12:40:03.620Z assistant_transcript {"chars":17,"text":"Проверяю у Braid."}`,
  `2026-12-23T12:40:03.650Z ask_sent {"call_id":"call_6","chars":30}`,
  `2026-12-23T12:40:03.660Z ask_tool_output_held {"call_id":"call_6"}`,
  `2026-12-23T12:40:03.700Z response_done {"response_id":"resp_tool","status":"completed","reason":null,"output":["message","function_call:ask_braid"]}`,
  `2026-12-23T12:40:03.800Z response_created {"response_id":"resp_fill"}`,
  `2026-12-23T12:40:05.100Z answer_received {"call_id":"call_6","chars":25}`,
  `2026-12-23T12:40:05.101Z ask_tool_output_released {"call_id":"call_6","reason":"answer","with_answer":true,"sent":true}`,
  `2026-12-23T12:40:05.900Z assistant_transcript {"chars":24,"text":"Сейчас обрабатываю запрос."}`,
  `2026-12-23T12:40:05.901Z response_done {"response_id":"resp_fill","status":"completed","reason":null,"output":["message"],"usage":{"total_tokens":0}}`,
  `2026-12-23T12:40:06.000Z response_created {"response_id":"resp_answer"}`,
  `2026-12-23T12:40:07.200Z assistant_transcript {"chars":24,"text":"Проверила, всё в порядке."}`,
  `2026-12-23T12:40:07.210Z response_done {"response_id":"resp_answer","status":"completed","reason":null,"output":["message"],"usage":{"total_tokens":1200}}`,
  `2026-12-23T12:40:07.300Z shutdown {"reason":"parent_stop"}`,
].join("\n");

// The same run stopped while only the pre-answer filler response had finished:
// no follow-up response was logged, so the follow-up was not seen.
const FILLER_ONLY_LOG = [
  `2026-12-23T12:40:00.000Z turn_start {"mode":"manual"}`,
  `2026-12-23T12:40:02.000Z turn_commit {"speech_ms":3100,"reason":"gate_open"}`,
  `2026-12-23T12:40:02.700Z caller_transcript {"chars":38,"text":"Бри, напомни, что мы делали вчера."}`,
  `2026-12-23T12:40:03.600Z function_call {"name":"ask_braid","call_id":"call_6","args":{"request":"Напомни, что мы делали вчера."}}`,
  `2026-12-23T12:40:03.650Z ask_sent {"call_id":"call_6","chars":30}`,
  `2026-12-23T12:40:03.700Z response_done {"response_id":"resp_tool","status":"completed","reason":null,"output":["function_call:ask_braid"]}`,
  `2026-12-23T12:40:03.800Z response_created {"response_id":"resp_fill"}`,
  `2026-12-23T12:40:05.100Z answer_received {"call_id":"call_6","chars":25}`,
  `2026-12-23T12:40:05.101Z ask_tool_output_released {"call_id":"call_6","reason":"answer","with_answer":true,"sent":true}`,
  `2026-12-23T12:40:05.900Z assistant_transcript {"chars":24,"text":"Сейчас обрабатываю запрос."}`,
  `2026-12-23T12:40:05.901Z response_done {"response_id":"resp_fill","status":"completed","reason":null,"output":["message"],"usage":{"total_tokens":0}}`,
  `2026-12-23T12:40:06.300Z shutdown {"reason":"parent_stop"}`,
].join("\n");

// A turn whose transmit lost the first phrase: the transcript starts after it.
const DROPPED_LEAD_LOG = [
  `2026-12-23T12:32:04.000Z turn_start {"mode":"manual"}`,
  `2026-12-23T12:32:06.200Z turn_commit {"speech_ms":2300,"reason":"gate_open","person_id":null,"confidence":null,"margin":null}`,
  `2026-12-23T12:32:06.900Z caller_transcript {"chars":14,"text":"который час?","speaker_person_id":null}`,
  `2026-12-23T12:32:07.000Z addressee_decision {"mode":"shadow","arm":"rule","decision":"suppress","reason":"no_address_cue"}`,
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
  assert.equal(summary.followup_seen, null);
  assert.equal(summary.answer_line, null);
  assert.equal(summary.answer_to_followup_ms, null);
  assert.equal(summary.stopped_by, null);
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
    "followup_seen",
    "answer_line",
    "answer_to_followup_ms",
    "stopped_by",
    "errors",
  ]);
});

test("a follow-up run reports the spoken answer and its delay", () => {
  const summary = summarizeRun({
    logText: FOLLOWUP_LOG,
    phrase: "Бри, напомни, что мы делали вчера.",
    tag: "followup-a",
    exitCode: 0,
    followUp: true,
    stoppedBy: "followup",
  });
  assert.equal(summary.followup_seen, true);
  assert.equal(
    summary.answer_line,
    "Вчера мы разбирали очередь задач и починили голосовой мост.",
  );
  assert.equal(summary.answer_to_followup_ms, 1700);
  assert.equal(summary.stopped_by, "followup");
  assert.equal(summary.ask_request, "Напомни, что мы делали вчера.");
  assert.equal(summary.function_response_done, "completed");
  // The interim line before the answer is still part of assistant_lines.
  assert.deepEqual(summary.assistant_lines, [
    "Сейчас проверю.",
    "Вчера мы разбирали очередь задач и починили голосовой мост.",
  ]);
});

test("a tool response ending after the answer is not the follow-up", () => {
  const summary = summarizeRun({
    logText: LATE_TOOL_RESPONSE_LOG,
    phrase: "Бри, напомни, что мы делали вчера.",
    tag: "late-tool-response",
    exitCode: 0,
    followUp: true,
    stoppedBy: "followup",
  });
  assert.equal(summary.followup_seen, true);
  assert.equal(summary.answer_line, "Проверила, всё в порядке.");
  assert.equal(summary.answer_to_followup_ms, 3500);
});

test("a filler response created before the answer is not the follow-up", () => {
  const summary = summarizeRun({
    logText: HELD_WITH_FILLER_LOG,
    phrase: "Бри, напомни, что мы делали вчера.",
    tag: "held-filler",
    exitCode: 0,
    followUp: true,
    stoppedBy: "followup",
  });
  assert.equal(summary.followup_seen, true);
  assert.equal(summary.answer_line, "Проверила, всё в порядке.");
  assert.equal(summary.answer_to_followup_ms, 2100);
});

test("a pre-answer filler finishing alone does not count as a follow-up", () => {
  const summary = summarizeRun({
    logText: FILLER_ONLY_LOG,
    phrase: "Бри, напомни, что мы делали вчера.",
    tag: "filler-only",
    exitCode: 0,
    followUp: true,
    stoppedBy: "timeout",
  });
  assert.equal(summary.followup_seen, false);
  assert.equal(summary.answer_line, null);
  assert.equal(summary.answer_to_followup_ms, null);
});

test("follow-up fields stay null when the flag is off", () => {
  const summary = summarizeRun({
    logText: FOLLOWUP_LOG,
    phrase: "Бри, напомни, что мы делали вчера.",
    tag: "no-followup-flag",
    exitCode: 0,
  });
  assert.equal(summary.followup_seen, null);
  assert.equal(summary.answer_line, null);
  assert.equal(summary.answer_to_followup_ms, null);
  assert.equal(summary.stopped_by, null);
});

test("an answered ask with no follow-up reports followup_seen false", () => {
  const summary = summarizeRun({
    logText: ANSWER_ONLY_LOG,
    phrase: "Бри, проверь журнал.",
    tag: "followup-timeout",
    exitCode: 0,
    followUp: true,
    stoppedBy: "timeout",
  });
  assert.equal(summary.followup_seen, false);
  assert.equal(summary.answer_line, null);
  assert.equal(summary.answer_to_followup_ms, null);
  assert.equal(summary.stopped_by, "timeout");
  assert.equal(summary.ask_request, "Проверь журнал.");
});

test("a follow-up run with no ask reports followup_seen null", () => {
  const summary = summarizeRun({
    logText: CLOCK_LOG,
    phrase: "Бри, привет. Который час?",
    tag: "clock-followup",
    exitCode: 0,
    followUp: true,
    stoppedBy: "exit",
  });
  assert.equal(summary.followup_seen, null);
  assert.equal(summary.answer_line, null);
  assert.equal(summary.answer_to_followup_ms, null);
  assert.equal(summary.stopped_by, "exit");
});

test("stopped_by derives from the log when not passed in", () => {
  const seen = summarizeRun({
    logText: FOLLOWUP_LOG,
    phrase: "Бри, напомни, что мы делали вчера.",
    tag: "derived",
    exitCode: 0,
    followUp: true,
  });
  assert.equal(seen.stopped_by, "followup");
  const missed = summarizeRun({
    logText: ANSWER_ONLY_LOG,
    phrase: "Бри, проверь журнал.",
    tag: "derived-timeout",
    exitCode: 0,
    followUp: true,
  });
  assert.equal(missed.stopped_by, "timeout");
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
  // The lost phrase carried the name cue, so the logged rule decision is a
  // suppress.
  assert.equal(summary.addressee.addressed, false);
  assert.equal(summary.addressee.reason, "no_address_cue");
});

test("a run with no logged addressee decision reports addressee null", () => {
  const summary = summarizeRun({
    logText: ANSWER_ONLY_LOG,
    phrase: "Бри, проверь журнал.",
    tag: "no-decision",
    exitCode: 0,
  });
  assert.equal(summary.addressee, null);
});

test("a logged addressee decision with addressed and action fields is read as logged", () => {
  const logText = [
    `2026-12-23T12:44:00.000Z caller_transcript {"chars":40,"text":"Да, я сейчас туда пойду, извини"}`,
    `2026-12-23T12:44:00.050Z addressee_decision {"mode":"on","arm":"jev","action":"suppress","addressed":false,"p":0.05,"reason":"suppress"}`,
    `2026-12-23T12:44:00.400Z addressee_decision {"mode":"on","arm":"jev","action":"fail_open","addressed":true,"p":null,"reason":"error"}`,
  ].join("\n");
  const summary = summarizeRun({
    logText,
    phrase: "Да, я сейчас туда пойду, извини",
    tag: "decisions",
    exitCode: 0,
  });
  assert.deepEqual(summary.addressee, {
    addressed: true,
    reason: "error",
  });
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
  assert.equal(summary.addressee, null);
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
  assert.equal(totals.followups_seen, 0);
  assert.equal(totals.answer_to_followup_ms_max, null);
  assert.equal(totals.timed_out, 0);
  assert.equal(totals.errors, 0);
});

test("totals report follow-ups seen and their maximum delay", () => {
  const followup = summarizeRun({
    logText: FOLLOWUP_LOG,
    phrase: "Бри, напомни, что мы делали вчера.",
    tag: "followup-a",
    exitCode: 0,
    followUp: true,
    stoppedBy: "followup",
  });
  const clock = summarizeRun({
    logText: CLOCK_LOG,
    phrase: "Бри, привет. Который час?",
    tag: "clock-followup",
    exitCode: 0,
    followUp: true,
    stoppedBy: "exit",
  });
  const missed = summarizeRun({
    logText: ANSWER_ONLY_LOG,
    phrase: "Бри, проверь журнал.",
    tag: "followup-timeout",
    exitCode: 0,
    followUp: true,
    stoppedBy: "timeout",
  });
  const totals = summarizeTotals([followup, clock, missed]);
  assert.equal(totals.followups_seen, 1);
  assert.equal(totals.answer_to_followup_ms_max, 1700);
  const none = summarizeTotals([clock]);
  assert.equal(none.followups_seen, 0);
  assert.equal(none.answer_to_followup_ms_max, null);
  assert.equal(DEFAULT_FOLLOWUP_WAIT_SEC, 20);
  assert.equal(STOP_GRACE_MS, 3000);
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
  assert.equal(env.FISH_VOICE_THINKING, "1");
  assert.equal(env.FISH_VOICE_EXIT_AFTER_TURN, "1");
  assert.equal(env.FISH_API_KEY, "key-not-printed");
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.HOME, "/tmp/synthetic-home");
  assert.equal(ANSWER_DELAY_MS, 800);

  const followUpEnv = buildChildEnv({
    voiceDir: "/tmp/x/voice",
    logFile: "/tmp/x/voice/fish-voice.log",
    transcriptFile: "/tmp/x/voice/transcript.jsonl",
    inputFile: "/tmp/x/caller.pcm",
    followUp: true,
    base: {
      PATH: "/usr/bin",
      FISH_API_KEY: "key-not-printed",
      FISH_VOICE_ADDRESSEE: "on",
      FISH_VOICE_ADDRESSEE_ARM: "jev",
      FISH_VOICE_EXIT_AFTER_TURN: "0",
      HOME: "/tmp/synthetic-home",
    },
  });
  assert.equal(followUpEnv.FISH_VOICE_EXIT_AFTER_TURN, undefined);
  assert.equal("FISH_VOICE_EXIT_AFTER_TURN" in followUpEnv, false);
  const { FISH_VOICE_EXIT_AFTER_TURN: _dropped, ...defaultRest } = env;
  assert.deepEqual(followUpEnv, defaultRest);

  const noThinking = buildChildEnv({
    voiceDir: "/tmp/x/voice",
    logFile: "/tmp/x/voice/fish-voice.log",
    transcriptFile: "/tmp/x/voice/transcript.jsonl",
    inputFile: "/tmp/x/caller.pcm",
    thinking: false,
    base: {},
  });
  assert.equal(noThinking.FISH_VOICE_THINKING, "0");
});

test("the answer delay flag defaults to ANSWER_DELAY_MS and accepts an override", () => {
  assert.equal(
    parseArgs(["--phrase", "привет"]).answerDelayMs,
    ANSWER_DELAY_MS,
  );
  assert.equal(
    parseArgs(["--phrase", "привет", "--answer-delay-ms", "2500"])
      .answerDelayMs,
    2500,
  );
  assert.throws(
    () => parseArgs(["--phrase", "привет", "--answer-delay-ms", "0"]),
    /--answer-delay-ms must be a positive number/,
  );
});

test("the notice delay and thinking flags parse and validate", () => {
  assert.equal(parseArgs(["--phrase", "привет"]).noticeMs, 0);
  assert.equal(
    parseArgs(["--phrase", "привет", "--notice-ms", "12000"]).noticeMs,
    12000,
  );
  assert.throws(
    () => parseArgs(["--phrase", "привет", "--notice-ms", "0"]),
    /--notice-ms must be a positive number/,
  );
  assert.equal(parseArgs(["--phrase", "привет"]).thinking, true);
  for (const value of ["off", "0", "false"]) {
    assert.equal(
      parseArgs(["--phrase", "привет", "--thinking", value]).thinking,
      false,
    );
  }
  for (const value of ["on", "1", "true"]) {
    assert.equal(
      parseArgs(["--phrase", "привет", "--thinking", value]).thinking,
      true,
    );
  }
  assert.throws(
    () => parseArgs(["--phrase", "привет", "--thinking", "maybe"]),
    /--thinking must be on or off/,
  );
});

test("the language flag and environment pick the child config language", () => {
  assert.equal(DEFAULT_LANGUAGE, "ru");
  assert.equal(parseArgs(["--phrase", "hello"]).language, null);
  assert.equal(
    parseArgs(["--phrase", "hello", "--language", "EN"]).language,
    "en",
  );
  assert.throws(
    () => parseArgs(["--phrase", "hello", "--language", "english"]),
    /--language must be an ISO 639 code/,
  );
  assert.equal(normalizeLanguage(" RU-ru "), "ru-ru");
  assert.throws(() => normalizeLanguage("russian"), /--language/);
  assert.equal(resolveLanguage(null, {}), "ru");
  assert.equal(resolveLanguage(null, { SYNTHETIC_CALL_LANGUAGE: "en" }), "en");
  assert.equal(resolveLanguage("de", { SYNTHETIC_CALL_LANGUAGE: "en" }), "de");
  assert.throws(
    () => resolveLanguage(null, { SYNTHETIC_CALL_LANGUAGE: "russian" }),
    /--language must be an ISO 639 code/,
  );
  assert.deepEqual(buildChildConfig({ language: "en" }), {
    language: "en",
    addressee: "shadow",
    addresseeArm: "rule",
    calibration: true,
  });
  assert.deepEqual(buildChildConfig(), {
    language: "ru",
    addressee: "shadow",
    addresseeArm: "rule",
    calibration: true,
  });
});
