import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SseParser,
  buildSpeechTools,
  computeRealtimeCcCost,
  createSpeechSpendLedger,
  createSpeechTurnClient,
  estimateAbortedCost,
  pcm16ToWav,
  readWavInfo,
} from "../speech-turn-client.mjs";
const API_KEY = "fake-fish-key-for-tests-12345";
const WAV_B64 = pcm16ToWav(Buffer.alloc(3200), 16000).toString("base64");
const macrotask = () =>
  new Promise((resolve) => globalThis.setImmediate(resolve));
function makeWavB64(seconds = 0.1, rate = 16000) {
  return pcm16ToWav(
    Buffer.alloc(Math.round(seconds * rate * 2)),
    rate,
  ).toString("base64");
}
function sseData(obj) {
  return Buffer.from(`data: ${JSON.stringify(obj)}\n\n`, "utf8");
}
function toolCallEvent(index, name, argumentsText, finishReason = null) {
  const fn = {};
  if (name !== undefined) fn.name = name;
  if (argumentsText !== undefined) fn.arguments = argumentsText;
  return sseData({
    choices: [
      {
        finish_reason: finishReason,
        delta: { tool_calls: [{ index, function: fn }] },
      },
    ],
  });
}

function audioEvent(transcript, pcm = Buffer.alloc(0), finishReason = null) {
  const audio = {};
  if (pcm.length) audio.data = pcm.toString("base64");
  if (transcript) audio.transcript = transcript;
  return sseData({
    choices: [
      {
        finish_reason: finishReason,
        delta: Object.keys(audio).length ? { audio } : {},
      },
    ],
  });
}
function speechChunks(text, pcm = Buffer.from([1, 2, 3, 4])) {
  const mid = Math.ceil(text.length / 2);
  return [
    audioEvent(text.slice(0, mid), pcm),
    audioEvent(text.slice(mid), Buffer.alloc(0), "stop"),
    sseData({
      choices: [],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        prompt_tokens_details: { cached_tokens: 10 },
        completion_tokens_details: { audio_tokens: 12 },
      },
    }),
    Buffer.from("data: [DONE]\n\n", "utf8"),
  ];
}
function streamFromChunks(chunks) {
  return new globalThis.ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}
function controllableStream(signal = null) {
  let controller = null;
  const stream = new globalThis.ReadableStream({
    start(c) {
      controller = c;
      if (signal) {
        signal.addEventListener("abort", () => {
          try {
            c.error(
              Object.assign(new Error("stream aborted"), {
                name: "AbortError",
              }),
            );
          } catch {
            // Stream already closed by producer.
          }
        });
      }
    },
  });
  return {
    stream,
    push(chunk) {
      controller.enqueue(chunk);
    },
    close() {
      try {
        controller.close();
      } catch {
        /* already closed */
      }
    },
  };
}
function okStreamResponse(chunks) {
  return { ok: true, status: 200, body: streamFromChunks(chunks) };
}
function createFakeClock(start = 1_000_000) {
  let time = start;
  let seq = 0;
  const tasks = new Map();
  const setTimeoutImpl = (fn, ms = 0) => {
    const id = ++seq;
    tasks.set(id, { at: time + Math.max(0, Number(ms) || 0), fn });
    return id;
  };
  const clearTimeoutImpl = (id) => {
    tasks.delete(id);
  };
  function advance(ms) {
    const target = time + ms;
    for (let guard = 0; guard < 20000; guard++) {
      let nextId = null;
      let nextAt = Infinity;
      for (const [id, task] of tasks) {
        if (task.at <= target && task.at < nextAt) {
          nextAt = task.at;
          nextId = id;
        }
      }
      if (nextId === null) break;
      time = nextAt;
      const task = tasks.get(nextId);
      tasks.delete(nextId);
      task.fn();
    }
    time = target;
  }
  return {
    setTimeoutImpl,
    clearTimeoutImpl,
    now: () => time,
    advance,
    pending: () => tasks.size,
  };
}
function makeClient(extra = {}) {
  return createSpeechTurnClient({ apiKey: API_KEY, ...extra });
}
test("WAV: pcm16ToWav canonical 44-byte header and readWavInfo round-trip", () => {
  const pcm = Buffer.from([1, 0, 255, 127, 0, 128]);
  const wav = pcm16ToWav(pcm, 16000);
  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(4), 36 + pcm.length);
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.toString("ascii", 12, 16), "fmt ");
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt32LE(28), 32000);
  assert.equal(wav.readUInt16LE(32), 2);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString("ascii", 36, 40), "data");
  assert.equal(wav.readUInt32LE(40), pcm.length);
  const info = readWavInfo(wav);
  assert.equal(info.audioFormat, 1);
  assert.equal(info.channels, 1);
  assert.equal(info.sampleRate, 16000);
  assert.equal(info.bitsPerSample, 16);
  assert.equal(info.dataOffset, 44);
  assert.equal(info.dataLength, pcm.length);
  assert.equal(info.durationSec, pcm.length / 32000);
  assert.deepEqual(wav.subarray(info.dataOffset), pcm);
});
test("WAV: extra chunk round-trip details", async () => {
  const pcm = Buffer.alloc(4800); // 0.15s at 16kHz mono s16le
  const base = pcm16ToWav(pcm, 16000);
  const oddData = Buffer.from("abcde");
  const listHeader = Buffer.alloc(8);
  listHeader.write("LIST", 0);
  listHeader.writeUInt32LE(oddData.length, 4);
  const listChunk = Buffer.concat([listHeader, oddData, Buffer.alloc(1)]);
  const junkHeader = Buffer.alloc(8);
  junkHeader.write("JUNK", 0);
  junkHeader.writeUInt32LE(5, 4);
  const junkData = Buffer.alloc(junkHeader.readUInt32LE(4), 7);
  const junkChunk = Buffer.concat([
    junkHeader,
    junkData,
    Buffer.alloc(junkData.length % 2),
  ]);
  const full = Buffer.concat([
    base.subarray(0, 12),
    junkChunk,
    listChunk,
    base.subarray(12),
  ]);
  full.writeUInt32LE(full.length - 8, 4);
  const info = readWavInfo(full);
  assert.equal(info.dataOffset, 12 + junkChunk.length + listChunk.length + 32);
  assert.equal(info.dataLength, pcm.length);
  assert.ok(Math.abs(info.durationSec - 0.15) < 1e-9);
  assert.deepEqual(
    full.subarray(info.dataOffset, info.dataOffset + info.dataLength),
    pcm,
  );
  assert.throws(
    () => readWavInfo(Buffer.from("not a wav file")),
    /invalid_wav:/,
  );
  assert.throws(() => readWavInfo(Buffer.alloc(10)), /invalid_wav:/);
});
test("cost: exact official formula on captured w_t1 and w_t2 usage", () => {
  const w1 = {
    prompt_tokens: 523,
    completion_tokens: 70,
    prompt_tokens_details: {
      cached_tokens: 448,
      audio_tokens: 47,
      cached_audio_tokens: 0,
    },
    completion_tokens_details: { audio_tokens: 60 },
  };
  const c1 = computeRealtimeCcCost(w1);
  const expected1 = (28 * 1 + 448 * 0.15 + 47 * 8 + 10 * 3 + 60 * 20) / 1e6;
  assert.equal(c1.uncachedTextIn, 28);
  assert.equal(c1.cacheIn, 448);
  assert.equal(c1.uncachedAudioIn, 47);
  assert.equal(c1.textOut, 10);
  assert.equal(c1.audioOut, 60);
  assert.ok(Math.abs(c1.usd - expected1) < 1e-15);
  assert.ok(Math.abs(c1.usd - 0.001701) < 1e-6);
  assert.equal(c1.usdMicros, Math.round(expected1 * 1e6));
  const w2 = {
    prompt_tokens: 594,
    completion_tokens: 66,
    prompt_tokens_details: {
      cached_tokens: 512,
      audio_tokens: 96,
      cached_audio_tokens: 46,
    },
    completion_tokens_details: { audio_tokens: 52 },
  };
  const c2 = computeRealtimeCcCost(w2);
  assert.equal(c2.uncachedTextIn, 32);
  assert.equal(c2.uncachedAudioIn, 50);
  assert.equal(c2.textOut, 14);
  assert.equal(c2.audioOut, 52);
  assert.equal(c2.cacheIn, 512);
  const expected2 = (32 * 1 + 512 * 0.15 + 50 * 8 + 14 * 3 + 52 * 20) / 1e6;
  assert.equal(c2.usd, expected2);
  assert.equal(c2.usdMicros, 1591);
  assert.ok(Math.abs(c2.usd - 0.001591) < 1e-6);
  assert.deepEqual(computeRealtimeCcCost({}).usd, 0);
});
test("cost: default estimate values", async () => {
  const est = estimateAbortedCost({
    promptTokens: 1500,
    deliveredAudioBytes: 48000,
  });
  // 48000 bytes at 24kHz s16le = 1s -> 20 audio tokens at $20/1M = $0.0004
  assert.equal(est.audioOut, 20);
  assert.equal(est.estimated, true);
  assert.equal(est.usd, (1500 + 400) / 1e6);
  assert.equal(est.usdMicros, 1900);
  assert.equal(estimateAbortedCost().usdMicros, 1500);
});
test("tools: buildSpeechTools schemas, enums, fresh objects and validation", () => {
  const tools = buildSpeechTools();
  assert.equal(tools.length, 2);
  assert.equal(tools[0].function.name, "run_desktop_task");
  assert.deepEqual(tools[0].function.parameters.required, ["task"]);
  assert.deepEqual(tools[1].function.parameters.properties.kind.enum, [
    "stop",
    "confirm_yes",
    "confirm_no",
  ]);
  const custom = buildSpeechTools(["stop", "status"]);
  custom[0].function.name = "mutated";
  assert.equal(buildSpeechTools()[0].function.name, "run_desktop_task");
  assert.deepEqual(custom[1].function.parameters.properties.kind.enum, [
    "stop",
    "status",
  ]);
  assert.throws(() => buildSpeechTools([]));
  assert.throws(() => buildSpeechTools(["stop", "stop"]));
  assert.throws(() => buildSpeechTools("stop"));
});
test("ledger: memory and file modes, 0600 permissions, no tmp files, shared reads", () => {
  const mem = createSpeechSpendLedger({ now: () => 1_700_000_000_000 });
  assert.equal(mem.readDay().usdMicros, 0);
  mem.addSpend({ usdMicros: 1200 });
  mem.addSpend({ usdMicros: 300, estimated: true });
  assert.equal(mem.readDay().usdMicros, 1500);
  assert.equal(mem.readDay().turns, 2);
  assert.equal(mem.readDay().estimatedTurns, 1);
  assert.equal(
    mem.canSpend({ dailyBudgetUsd: 0.01, reserveMicros: 5000 }),
    true,
  );
  const dir = mkdtempSync(join(tmpdir(), "speech-ledger-test-"));
  try {
    const filePath = join(dir, "nested", "spend.json");
    const l1 = createSpeechSpendLedger({ filePath });
    const l2 = createSpeechSpendLedger({ filePath });
    l1.addSpend({ usdMicros: 1000 });
    assert.equal(l2.readDay().usdMicros, 1000);
    l2.addSpend({ usdMicros: 500, estimated: true });
    assert.equal(l1.readDay().usdMicros, 1500);
    assert.equal(l1.readDay().estimatedTurns, 1);
    if (process.platform !== "win32") {
      assert.equal(statSync(filePath).mode & 0o777, 0o600);
    }
    const files = readdirSync(join(dir, "nested"));
    assert.deepEqual(files, ["spend.json"]);
    assert.equal(JSON.parse(readFileSync(filePath, "utf8")).usdMicros, 1500);
    assert.equal(l1.canSpend({ dailyBudgetUsd: 0.001 }), false);
    assert.equal(l1.canSpend({ dailyBudgetUsd: 0 }), false);
    assert.equal(l1.canSpend({ dailyBudgetUsd: Infinity }), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("ledger: rollover backup", async () => {
  let nowMs = Date.UTC(2026, 11, 28, 23, 59, 0);
  const dir = mkdtempSync(join(tmpdir(), "speech-ledger-day-"));
  try {
    const filePath = join(dir, "spend.json");
    const ledger = createSpeechSpendLedger({ filePath, now: () => nowMs });
    ledger.addSpend({ usdMicros: 777 });
    nowMs += 2 * 60_000;
    const nextDay = ledger.readDay();
    assert.equal(nextDay.day, "2026-12-29");
    assert.equal(nextDay.usdMicros, 0);
    writeFileSync(filePath, "{not valid json", "utf8");
    assert.doesNotThrow(() => ledger.readDay());
    assert.equal(ledger.readDay().usdMicros, 0);
    const names = readdirSync(dir);
    assert.equal(
      names.some((n) => n.startsWith("spend.json.corrupt-")),
      true,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("SSE: byte-by-byte Cyrillic decode, CRLF, comments, multi-line data, DONE", () => {
  const transcript = "Привет, мир! Калькулятор 437000";
  const crlf = (obj) => sseData(obj).toString("utf8").replace(/\n/g, "\r\n");
  const part = (t) => ({ choices: [{ delta: { audio: { transcript: t } } }] });
  const clean = Buffer.from(
    ": keep-alive\r\n\r\n" +
      crlf(part(transcript.slice(0, 11))) +
      crlf(part(transcript.slice(11))) +
      "data: [DONE]\r\n\r\n",
    "utf8",
  );
  const parser = new SseParser();
  const got = [];
  for (const byte of clean) got.push(...parser.push(Uint8Array.of(byte)));
  got.push(...parser.flush());
  const text = got.map((e) => e.choices[0].delta.audio.transcript).join("");
  assert.equal(text, transcript);
  assert.equal(text.includes("�"), false);
  assert.equal(parser.finished, true);
  // Multi-line data fields join with newline and parse as JSON.
  const p2 = new SseParser();
  const ml = p2.push(Buffer.from('data: {"a":1,\ndata: "b":2}\n\n', "utf8"));
  assert.deepEqual(ml, [{ a: 1, b: 2 }]);
});
test("SSE: split boundaries", async () => {
  const transcript = "Привет, мир! Калькулятор 437000";
  const full = Buffer.concat([
    sseData({ choices: [{ delta: { audio: { transcript } } }] }),
    Buffer.from("data: [DONE]\n\n"),
  ]);
  for (let split = 1; split < full.length; split++) {
    const parser = new SseParser();
    const events = [
      ...parser.push(full.subarray(0, split)),
      ...parser.push(full.subarray(split)),
      ...parser.flush(),
    ];
    const got = events.map((e) => e.choices[0].delta.audio.transcript).join("");
    assert.equal(got, transcript, `split ${split}`);
    assert.equal(parser.finished, true);
  }
});
test("client: constructor validates apiKey and idleTimeoutMs floor", () => {
  assert.throws(
    () => createSpeechTurnClient(),
    /speech-turn-client: apiKey required/,
  );
  assert.throws(() => makeClient({ idleTimeoutMs: 10000 }), RangeError);
  assert.throws(() => makeClient({ idleTimeoutMs: 15999 }), RangeError);
  assert.doesNotThrow(() =>
    makeClient({
      idleTimeoutMs: 16000,
      fetchImpl: async () => okStreamResponse(speechChunks("ok")),
    }),
  );
});
test("client: speech happy path, backpressure order, exact ledger and history", async () => {
  const bodies = [];
  const headersSeen = [];
  const pcm1 = Buffer.from([10, 20, 30, 40, 50, 60]);
  const pcm1b = Buffer.from([70, 80, 90]);
  const pcm2 = Buffer.from([15, 25, 35]);
  const replies = [
    [
      audioEvent("Привет, ", pcm1),
      audioEvent("как дела?", pcm1b, "stop"),
      sseData({
        choices: [],
        usage: {
          prompt_tokens: 523,
          completion_tokens: 70,
          prompt_tokens_details: {
            cached_tokens: 448,
            audio_tokens: 47,
            cached_audio_tokens: 0,
          },
          completion_tokens_details: { audio_tokens: 60 },
        },
      }),
      Buffer.from("data: [DONE]\n\n", "utf8"),
    ],
    speechChunks("Второй ответ", pcm2),
  ];
  let call = 0;
  const client = makeClient({
    contextHint: "Known apps: Calculator.",
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://api.fish.audio/v1/chat/completions");
      bodies.push(JSON.parse(init.body));
      headersSeen.push(init.headers);
      return okStreamResponse(replies[call++]);
    },
  });
  const order = [];
  const chunksOut = [];
  let transcriptDelta = "";
  const r1 = await client.runTurn({
    wavBase64: WAV_B64,
    onAudioChunk: async (buf) => {
      order.push(`start:${buf[0]}`);
      await macrotask();
      chunksOut.push(buf);
      order.push(`end:${buf[0]}`);
    },
    onTranscriptDelta: (t) => {
      transcriptDelta += t;
    },
  });
  assert.equal(r1.type, "speech");
  assert.equal(r1.transcript, "Привет, как дела?");
  assert.equal(transcriptDelta, r1.transcript);
  assert.deepEqual(order, ["start:10", "end:10", "start:70", "end:70"]);
  assert.equal(chunksOut.length, 2);
  assert.ok(Buffer.concat(chunksOut).equals(Buffer.concat([pcm1, pcm1b])));
  assert.equal(r1.audioBytes, pcm1.length + pcm1b.length);
  assert.equal(r1.cost.estimated, undefined);
  assert.equal(r1.cost.usdMicros, 1701);
  assert.equal(typeof r1.firstAudioMs, "number");
  assert.equal(typeof r1.headersMs, "number");
  assert.equal(bodies[0].temperature, undefined);
  assert.equal(bodies[0].reasoning_effort, undefined);
  assert.equal(bodies[0].thinking, false);
  assert.deepEqual(bodies[0].modalities, ["text", "audio"]);
  assert.deepEqual(bodies[0].audio.format, "pcm16");
  assert.equal(bodies[0].messages[0].role, "system");
  assert.equal(bodies[0].messages[1].content[0].type, "input_audio");
  assert.equal(
    bodies[0].messages[1].content[1].text,
    "Known apps: Calculator.",
  );
  assert.equal(headersSeen[0].Authorization, `Bearer ${API_KEY}`);
  assert.equal(headersSeen[0]["X-Session-ID"], bodies[0].prompt_cache_key);
  const r2 = await client.runTurn({ wavBase64: makeWavB64(0.2) });
  assert.equal(r2.type, "speech");
  assert.equal(bodies[1].messages.length, 4); // system + prior pair + current
  const priorUser = bodies[1].messages[1];
  const priorAsst = bodies[1].messages[2];
  assert.equal(priorUser.role, "user");
  assert.equal(priorUser.content[0].input_audio.data, WAV_B64);
  assert.equal(priorUser.content[1].text, "Known apps: Calculator.");
  assert.deepEqual(priorAsst, {
    role: "assistant",
    content: "Привет, как дела?",
  });
  assert.equal(bodies[1].prompt_cache_key, bodies[0].prompt_cache_key);
});
test("client: history pruning", async () => {
  const bodies = [];
  let n = 0;
  const client = makeClient({
    maxHistoryAudioSec: 5,
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return okStreamResponse(speechChunks(`reply-${++n}`));
    },
  });
  await client.runTurn({ wavBase64: makeWavB64(2) });
  assert.equal(bodies[0].messages[1].content.length, 1);
  await client.runTurn({ wavBase64: makeWavB64(2) });
  assert.equal(bodies[1].messages.length, 4);
  const thirdWav = makeWavB64(2);
  await client.runTurn({ wavBase64: thirdWav });
  assert.equal(bodies[2].messages.length, 4);
  assert.equal(
    bodies[2].messages[1].content[0].input_audio.data.length > 0,
    true,
  );
  assert.equal(bodies[2].messages[3].content[0].input_audio.data, thirdWav);
});
test("tools: 4-fragment Cyrillic args return desktop_task only after stream end", async () => {
  const task = "Открой калькулятор, посчитай 380000 + 15% и сохрани результат";
  const argsJson = JSON.stringify({ task });
  const cut = Math.floor(argsJson.length / 4);
  const fragments = [
    argsJson.slice(0, cut),
    argsJson.slice(cut, cut * 2),
    argsJson.slice(cut * 2, cut * 3),
    argsJson.slice(cut * 3),
  ];
  const events = fragments.map((frag, i) =>
    toolCallEvent(0, i === 0 ? "run_desktop_task" : undefined, frag),
  );
  events.push(
    sseData({ choices: [{ finish_reason: "tool_calls", delta: {} }] }),
  );
  events.push(
    sseData({
      choices: [],
      usage: {
        prompt_tokens: 200,
        completion_tokens: 30,
        completion_tokens_details: { audio_tokens: 0 },
      },
    }),
  );
  let upstream = null;
  const client = makeClient({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: new globalThis.ReadableStream({
        start(c) {
          upstream = c;
        },
      }),
    }),
  });
  let settled = false;
  const promise = client.runTurn({ wavBase64: WAV_B64 });
  void promise.then(() => {
    settled = true;
  });
  await macrotask();
  for (const ev of events) upstream.enqueue(ev);
  // Half of SSE events have arrived, without finish/[DONE] and without close:
  const partialAbort = new AbortController();
  const partialPromise = makeClient({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: new globalThis.ReadableStream({
        start(c) {
          c.enqueue(events[0]);
        },
      }),
    }),
  }).runTurn({ wavBase64: WAV_B64, signal: partialAbort.signal });
  let partialSettled = false;
  void partialPromise.then(() => {
    partialSettled = true;
  });
  await macrotask();
  assert.equal(partialSettled, false);
  partialAbort.abort();
  assert.equal((await partialPromise).type, "aborted");
  upstream.enqueue(Buffer.from("data: [DONE]\n\n"));
  upstream.close();
  const result = await promise;
  assert.equal(settled, true);
  assert.equal(result.type, "desktop_task");
  assert.equal(result.task, task);
  assert.equal(result.audioBytes, 0);
  assert.equal(typeof result.firstToolMs, "number");
  assert.equal(result.usage.prompt_tokens, 200);
});
test("tools: selection priority stop > desktop_task > other control > unknown", async () => {
  const tcEvent = (index, name, obj) =>
    toolCallEvent(index, name, JSON.stringify(obj));
  const runWith = async (chunks) => {
    const client = makeClient({
      fetchImpl: async () =>
        okStreamResponse([
          ...chunks,
          sseData({ choices: [{ finish_reason: "tool_calls", delta: {} }] }),
          sseData({
            choices: [],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          Buffer.from("data: [DONE]\n\n"),
        ]),
    });
    return client.runTurn({ wavBase64: WAV_B64 });
  };
  const both = await runWith([
    tcEvent(0, "run_desktop_task", { task: "Open Calc" }),
    tcEvent(1, "control_command", { kind: "confirm_yes" }),
    tcEvent(2, "control_command", { kind: "stop" }),
  ]);
  assert.equal(both.type, "control");
  assert.equal(both.kind, "stop");
  const desktopWins = await runWith([
    tcEvent(0, "control_command", { kind: "confirm_yes" }),
    tcEvent(1, "run_desktop_task", { task: "Посчитай 2+2" }),
  ]);
  assert.equal(desktopWins.type, "desktop_task");
  assert.equal(desktopWins.task, "Посчитай 2+2");
  const ctrl = await runWith([
    tcEvent(0, "control_command", { kind: "confirm_no" }),
  ]);
  assert.equal(ctrl.type, "control");
  assert.equal(ctrl.kind, "confirm_no");
  const unknownOnly = await runWith([
    tcEvent(0, "delete_files", { path: "/" }),
  ]);
  assert.equal(unknownOnly.reason, "unknown_tool");
  const badKind = await runWith([
    tcEvent(0, "control_command", { kind: "rm_rf" }),
  ]);
  assert.equal(badKind.reason, "invalid_tool_call");
  const tooLong = await runWith([
    tcEvent(0, "run_desktop_task", { task: "x".repeat(4001) }),
  ]);
  assert.equal(tooLong.reason, "invalid_tool_call");
  const malformed = await runWith([
    toolCallEvent(0, "run_desktop_task", '{"task":"Open'),
  ]);
  assert.equal(malformed.reason, "malformed_tool_arguments");
});

test("abort: external mid-stream abort never returns partial tool and charges estimate", async () => {
  const ledger = createSpeechSpendLedger({ filePath: null });
  let ctrlRef;
  const external = new AbortController();
  const client = makeClient({
    ledger,
    fetchImpl: async (_url, init) => {
      const ctl = controllableStream(init.signal);
      ctrlRef = ctl;
      return { ok: true, status: 200, body: ctl.stream };
    },
  });
  const partial = toolCallEvent(0, "run_desktop_task", '{"task":"Открой кал');
  const p = client.runTurn({ wavBase64: WAV_B64, signal: external.signal });
  await macrotask();
  ctrlRef.push(partial);
  await macrotask();
  external.abort();
  const res = await p;
  assert.equal(res.type, "aborted");
  assert.ok(res.cost.usdMicros > 0);
  const day = ledger.readDay();
  assert.equal(day.turns, 1);
  assert.equal(day.estimatedTurns, 1);
  assert.ok(day.usdMicros >= 1500);
});
test("abort: supersede case", async () => {
  const controllers = [];
  let call = 0;
  const client = makeClient({
    fetchImpl: async (_url, init) => {
      const idx = call++;
      const ctl = controllableStream(init.signal);
      controllers.push(ctl);
      if (idx === 1) {
        queueMicrotask(() => {
          for (const ev of speechChunks("new answer")) ctl.push(ev);
          ctl.close();
        });
      }
      return { ok: true, status: 200, body: ctl.stream };
    },
  });
  const p1 = client.runTurn({ wavBase64: WAV_B64 });
  await macrotask();
  const p2 = client.runTurn({ wavBase64: WAV_B64 });
  const r1 = await p1;
  const r2 = await p2;
  assert.equal(r1.type, "aborted");
  assert.equal(r2.type, "speech");
  assert.equal(r2.transcript, "new answer");
  assert.equal(controllers.length, 2);
});
test("guards: budget exceeded blocks before fetch; invalid wav blocks too", async () => {
  const dir = mkdtempSync(join(tmpdir(), "speech-budget-"));
  try {
    const ledger = createSpeechSpendLedger({ filePath: join(dir, "s.json") });
    ledger.addSpend({ usdMicros: 10000 });
    let calls = 0;
    const client = makeClient({
      ledger,
      dailyBudgetUsd: 0.01,
      fetchImpl: async () => {
        calls++;
        return okStreamResponse(speechChunks("x"));
      },
    });
    const res = await client.runTurn({ wavBase64: WAV_B64 });
    assert.deepEqual(res, { type: "fallback", reason: "daily_budget" });
    assert.equal(calls, 0);
    assert.deepEqual(await client.runTurn({ wavBase64: "bm90IHdhdg==" }), {
      type: "fallback",
      reason: "invalid_wav_input",
    });
    assert.deepEqual(await client.runTurn({ wavBase64: "" }), {
      type: "fallback",
      reason: "invalid_wav_input",
    });
    assert.equal(calls, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("guards: rate window allows maxTurnsPerMinute and recovers after 60s", async () => {
  const clock = createFakeClock();
  let fetches = 0;
  const client = makeClient({
    maxTurnsPerMinute: 2,
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
    now: clock.now,
    fetchImpl: async () => {
      fetches++;
      return okStreamResponse(speechChunks("ok"));
    },
  });
  assert.equal((await client.runTurn({ wavBase64: WAV_B64 })).type, "speech");
  clock.advance(10);
  assert.equal((await client.runTurn({ wavBase64: WAV_B64 })).type, "speech");
  clock.advance(10);
  const third = await client.runTurn({ wavBase64: WAV_B64 });
  assert.deepEqual(third, { type: "fallback", reason: "rate_limit_window" });
  assert.equal(fetches, 2);
  clock.advance(60_001);
  assert.equal((await client.runTurn({ wavBase64: WAV_B64 })).type, "speech");
  assert.equal(fetches, 3);
  assert.equal(clock.pending(), 0);
});
test("http: 402/401/400 never retry and never add ledger spend; key redacted", async () => {
  for (const status of [400, 401, 402, 403, 404]) {
    const ledger = createSpeechSpendLedger({ filePath: null });
    let calls = 0;
    const client = makeClient({
      ledger,
      fetchImpl: async () => {
        calls++;
        const body = `err ${API_KEY} ${"x".repeat(600)}`;
        return { ok: false, status, text: async () => body };
      },
    });
    const res = await client.runTurn({ wavBase64: WAV_B64 });
    assert.equal(res.type, "fallback");
    assert.equal(res.reason, `http_${status}`);
    assert.equal(res.httpStatus, status);
    assert.equal(calls, 1);
    assert.equal(ledger.readDay().turns, 0);
    assert.equal(res.detail.length <= 512, true);
    assert.equal(JSON.stringify(res).includes(API_KEY), false);
    assert.ok(res.detail.includes("[redacted]"));
  }
});
test("http: retry edge", async () => {
  for (const succeedSecond of [true, false]) {
    const clock = createFakeClock();
    let calls = 0;
    const client = makeClient({
      setTimeoutImpl: clock.setTimeoutImpl,
      clearTimeoutImpl: clock.clearTimeoutImpl,
      now: clock.now,
      fetchImpl: async () => {
        calls++;
        if (calls === 1 || !succeedSecond) {
          return { ok: false, status: 429, text: async () => "rate" };
        }
        return okStreamResponse(speechChunks("after retry"));
      },
    });
    const p = client.runTurn({ wavBase64: WAV_B64 });
    await macrotask();
    assert.equal(calls, 1);
    clock.advance(800);
    const res = await p;
    assert.equal(calls, 2);
    assert.equal(clock.pending(), 0);
    if (succeedSecond) {
      assert.equal(res.type, "speech");
      assert.equal(res.transcript, "after retry");
    } else {
      assert.equal(res.reason, "http_429");
      assert.equal(res.httpStatus, 429);
    }
  }
});
test("http: 503 retries once and succeeds; backoff cancelled on caller abort", async () => {
  const clock = createFakeClock();
  let calls = 0;
  const client = makeClient({
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
    now: clock.now,
    fetchImpl: async () => {
      calls++;
      if (calls === 1)
        return { ok: false, status: 503, text: async () => "down" };
      return okStreamResponse(speechChunks("ok503"));
    },
  });
  const p = client.runTurn({ wavBase64: WAV_B64 });
  await macrotask();
  clock.advance(800);
  const res = await p;
  assert.equal(res.type, "speech");
  assert.equal(calls, 2);
  const abortClock = createFakeClock();
  const abortCtl = new AbortController();
  let abortCalls = 0;
  const backoffClient = makeClient({
    setTimeoutImpl: abortClock.setTimeoutImpl,
    clearTimeoutImpl: abortClock.clearTimeoutImpl,
    now: abortClock.now,
    fetchImpl: async () => {
      abortCalls++;
      return { ok: false, status: 503, text: async () => "down" };
    },
  });
  const p2 = backoffClient.runTurn({
    wavBase64: WAV_B64,
    signal: abortCtl.signal,
  });
  await macrotask();
  abortCtl.abort();
  const r2 = await p2;
  assert.equal(r2.type, "aborted");
  assert.equal(abortCalls, 1);
  assert.equal(abortClock.pending(), 0);
});
test("timeout: keep-alive comments every 15s reset idle watchdog over 60s", async () => {
  const clock = createFakeClock();
  let streamCtl = null;
  const client = makeClient({
    idleTimeoutMs: 20000,
    maxRequestMs: 120000,
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
    now: clock.now,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: new globalThis.ReadableStream({
        start(c) {
          streamCtl = c;
        },
      }),
    }),
  });
  const p = client.runTurn({ wavBase64: WAV_B64 });
  await macrotask();
  for (let i = 0; i < 4; i++) {
    streamCtl.enqueue(Buffer.from(": keep-alive\n\n", "utf8"));
    await macrotask();
    clock.advance(15_000);
    await macrotask();
  }
  for (const chunk of speechChunks("Проснулась")) streamCtl.enqueue(chunk);
  streamCtl.close();
  const res = await p;
  assert.equal(res.type, "speech");
  assert.equal(res.transcript, "Проснулась");
  assert.equal(clock.pending(), 0);
});
test("timeout: silent idle case", async () => {
  const clock = createFakeClock();
  const ledger = createSpeechSpendLedger({ filePath: null });
  const client = makeClient({
    idleTimeoutMs: 20000,
    ledger,
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
    now: clock.now,
    fetchImpl: async (_url, init) => ({
      ok: true,
      status: 200,
      body: controllableStream(init.signal).stream,
    }),
  });
  const p = client.runTurn({ wavBase64: WAV_B64 });
  await macrotask();
  clock.advance(20_001);
  const res = await p;
  assert.equal(res.type, "fallback");
  assert.equal(res.reason, "stream_idle_timeout");
  assert.ok(res.cost.estimated);
  assert.equal(ledger.readDay().estimatedTurns, 1);
  assert.equal(clock.pending(), 0);
});
test("timeout: overall maxRequestMs aborts active stream even with keep-alives", async () => {
  const clock = createFakeClock();
  let streamCtl = null;
  const client = makeClient({
    maxRequestMs: 45_000,
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
    now: clock.now,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: new globalThis.ReadableStream({
        start(c) {
          streamCtl = c;
        },
      }),
    }),
  });
  const p = client.runTurn({ wavBase64: WAV_B64 });
  await macrotask();
  for (let i = 0; i < 3; i++) {
    clock.advance(14_000);
    streamCtl.enqueue(Buffer.from(": keep-alive\n\n"));
    await macrotask();
  }
  clock.advance(4_000);
  const res = await p;
  assert.equal(res.type, "fallback");
  assert.equal(res.reason, "stream_idle_timeout");
  assert.equal(clock.pending(), 0);
});
test("errors: network failure never leaks apiKey and records no pre-generation spend", async () => {
  const ledger = createSpeechSpendLedger({ filePath: null });
  let calls = 0;
  const client = makeClient({
    ledger,
    fetchImpl: async () => {
      calls++;
      throw new Error(`connect failed with ${API_KEY}`);
    },
  });
  const res = await client.runTurn({ wavBase64: WAV_B64 });
  assert.equal(res.type, "fallback");
  assert.equal(res.reason, "network_error");
  assert.equal(calls, 1);
  assert.equal(ledger.readDay().turns, 0);
  assert.equal(JSON.stringify(res).includes(API_KEY), false);
});
