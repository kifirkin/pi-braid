// Turn traces: span writer and off switch, the HTTP routes over trace files,
// and the span set/parents/attrs of one scripted manual turn with no text in
// any span.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { test } from "node:test";

import { startServer } from "../observe-server.mjs";
import { createTraceRecorder, traceDay } from "../traces.mjs";

const require = createRequire(import.meta.url);
const { WebSocketServer } = require("ws");

const VOICE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT = join(VOICE_DIR, "fish-realtime-voice.mjs");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function emptyEnv(extra = {}) {
  const env = { ...process.env };
  for (const name of [
    "FISH_VOICE_ADDRESSEE",
    "FISH_VOICE_ADDRESSEE_ARM",
    "FISH_VOICE_CALIBRATION",
    "FISH_VOICE_SPK_OVERRIDE",
    "FISH_VOICE_SPK",
    "FISH_VOICE_TRACE",
  ])
    delete env[name];
  return { ...env, ...extra };
}

function parseLog(file) {
  try {
    return readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const match = /^\S+ (\S+)(?: (.*))?$/.exec(line);
        if (!match) return null;
        let data = null;
        try {
          data = match[2] ? JSON.parse(match[2]) : null;
        } catch {
          data = match[2];
        }
        return { kind: match[1], data };
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function readLog(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

test("trace recorder writes the span schema and the off switch writes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-traces-writer-"));
  try {
    const recorder = createTraceRecorder({ dir, now: () => 1000 });
    const traceId = recorder.newTraceId(1700000000000);
    const row = recorder.write({
      traceId,
      parent: null,
      name: "turn",
      t0: 1700000000000,
      t1: 1700000001000,
      attrs: { speech_ms: 500 },
    });
    assert.deepEqual(Object.keys(row).sort(), [
      "attrs",
      "name",
      "parent",
      "span_id",
      "t0",
      "t1",
      "trace_id",
    ]);
    assert.equal(row.trace_id, traceId);
    assert.equal(row.name, "turn");
    const file = join(dir, `${traceDay(1700000000000)}.jsonl`);
    assert.ok(existsSync(file));
    const lines = readFileSync(file, "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(lines.length, 1);
    assert.deepEqual(lines[0], row);

    const offDir = join(dir, "off");
    const disabled = createTraceRecorder({ dir: offDir, enabled: false });
    const result = disabled.write({
      traceId: "turn_off",
      name: "turn",
      t0: 10,
      t1: 20,
      attrs: {},
    });
    assert.equal(result, null);
    assert.equal(existsSync(offDir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP routes serve /traces newest first with limit and cap, and /trace in time order with 404", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-traces-http-"));
  const tracesDir = join(dir, "traces");
  mkdirSync(tracesDir, { recursive: true });
  const day = "2026-12-23";
  const row = (traceId, spanId, parent, name, t0) =>
    JSON.stringify({
      trace_id: traceId,
      span_id: spanId,
      parent,
      name,
      t0,
      t1: t0 + 1,
      attrs: {},
    });
  writeFileSync(
    join(tracesDir, `${day}.jsonl`),
    [
      row("traceA", "s_a1", null, "turn", 100),
      row("traceB", "s_b1", null, "turn", 150),
      row("traceA", "s_a2", "s_a1", "speaker", 110),
      row("traceA", "s_a3", "s_a2", "answer", 120),
    ].join("\n") + "\n",
  );
  const capDay = "2026-12-24";
  const capLines = [];
  for (let i = 0; i < 2005; i += 1) {
    capLines.push(row("traceC", `s_c${i}`, null, "turn", i));
  }
  writeFileSync(join(tracesDir, `${capDay}.jsonl`), capLines.join("\n") + "\n");
  const handle = startServer({
    port: 0,
    ring: 10,
    demo: false,
    tracesDir,
  });
  await handle.ready;
  try {
    let response = await fetch(`${handle.url}traces?day=${day}`);
    assert.equal(response.status, 200);
    let body = await response.json();
    assert.equal(body.length, 4);
    assert.deepEqual(
      body.map((entry) => entry.span_id),
      ["s_a3", "s_a2", "s_b1", "s_a1"],
      "newest (last written) first",
    );

    response = await fetch(`${handle.url}traces?day=${day}&limit=2`);
    body = await response.json();
    assert.deepEqual(
      body.map((entry) => entry.span_id),
      ["s_a3", "s_a2"],
    );

    response = await fetch(`${handle.url}traces?day=${capDay}&limit=5000`);
    body = await response.json();
    assert.equal(body.length, 2000, "limit is capped at 2000");
    assert.equal(body[0].span_id, "s_c2004");

    response = await fetch(`${handle.url}trace/traceA`);
    assert.equal(response.status, 200);
    body = await response.json();
    assert.deepEqual(
      body.map((entry) => entry.span_id),
      ["s_a1", "s_a2", "s_a3"],
      "spans are in time order",
    );

    response = await fetch(`${handle.url}trace/missing_trace`);
    assert.equal(response.status, 404);
    body = await response.json();
    assert.equal(typeof body.error, "string");

    response = await fetch(`${handle.url}traces?day=not-a-day`);
    assert.equal(response.status, 400);

    response = await fetch(`${handle.url}traces?day=2026-01-01`);
    assert.equal(response.status, 200);
    body = await response.json();
    assert.deepEqual(body, []);
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeInputFile(file) {
  const tone = Buffer.alloc(Math.round(24000 * 2 * 0.6));
  for (let i = 0; i < tone.length / 2; i += 1) tone.writeInt16LE(4000, i * 2);
  writeFileSync(
    file,
    Buffer.concat([Buffer.alloc(Math.round(24000 * 2 * 0.2)), tone]),
  );
}

async function runScriptedTurn(traceEnabled) {
  const dir = mkdtempSync(join(tmpdir(), "voice-traces-turn-"));
  const inputFile = join(dir, "input.raw");
  makeInputFile(inputFile);
  const logFile = join(dir, "fish-voice.log");
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => wss.once("listening", resolve));
  const port = wss.address().port;
  const sockets = [];
  let responses = 0;
  wss.on("connection", (sock) => {
    sockets.push(sock);
    sock.on("message", (raw) => {
      const event = JSON.parse(raw.toString());
      if (event.type === "session.update") {
        sock.send(
          JSON.stringify({
            type: "session.created",
            session: { id: "s_trace" },
          }),
        );
        sock.send(
          JSON.stringify({
            type: "session.updated",
            session: {
              tools: [],
              fish: {},
              audio: {
                input: {
                  turn_detection: event.session.audio.input.turn_detection,
                  transcription: {},
                },
              },
            },
          }),
        );
      } else if (event.type === "input_audio_buffer.commit") {
        sock.send(
          JSON.stringify({
            type: "input_audio_buffer.committed",
            item_id: "item_trace_1",
          }),
        );
      } else if (event.type === "input_audio_buffer.clear") {
        sock.send(JSON.stringify({ type: "input_audio_buffer.cleared" }));
      } else if (event.type === "response.create") {
        responses += 1;
        if (responses === 1) {
          sock.send(
            JSON.stringify({
              type: "response.created",
              response: { id: "r_turn" },
            }),
          );
          sock.send(
            JSON.stringify({
              type: "response.output_audio.delta",
              response_id: "r_turn",
              delta: Buffer.alloc(960).toString("base64"),
            }),
          );
          sock.send(
            JSON.stringify({
              type: "conversation.item.input_audio_transcription.completed",
              item_id: "item_trace_1",
              transcript: "Braid, please check the build",
            }),
          );
          sock.send(
            JSON.stringify({
              type: "response.function_call_arguments.done",
              response_id: "r_turn",
              name: "ask_braid",
              call_id: "call_trace_1",
              arguments: JSON.stringify({
                request: "Braid, please check the build",
              }),
            }),
          );
        } else {
          sock.send(
            JSON.stringify({
              type: "response.created",
              response: { id: "r_follow" },
            }),
          );
          sock.send(
            JSON.stringify({
              type: "response.done",
              response: {
                id: "r_follow",
                status: "completed",
                output: [],
                usage: { total_tokens: 2 },
              },
            }),
          );
        }
      }
    });
  });
  const child = spawn(process.execPath, [CLIENT], {
    env: emptyEnv({
      FISH_VOICE_DIR: dir,
      FISH_VOICE_URL: `ws://127.0.0.1:${port}/v1/realtime?model=realtime-1-mini`,
      FISH_VOICE_LOG: logFile,
      FISH_VOICE_TRANSCRIPT: join(dir, "transcript.jsonl"),
      FISH_VOICE_TURN_MODE: "manual",
      FISH_VOICE_INPUT_FILE: inputFile,
      FISH_VOICE_INPUT_SPEED: "4",
      FISH_VOICE_NO_AUDIO: "1",
      FISH_VOICE_SPK: "0",
      FISH_VOICE_SPK_OVERRIDE: "owner",
      FISH_VOICE_ADDRESSEE: "shadow",
      FISH_VOICE_ADDRESSEE_ARM: "rule",
      FISH_VOICE_UI: "off",
      FISH_VOICE_UI_PORT: "0",
      FISH_API_KEY: "test-key",
      ...(traceEnabled ? {} : { FISH_VOICE_TRACE: "off" }),
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d.toString()));
  const ipc = [];
  let buffer = "";
  child.stdout.on("data", (d) => {
    buffer += d.toString();
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) {
        try {
          ipc.push(JSON.parse(line));
        } catch {
          /* only JSON IPC lines are expected */
        }
      }
    }
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  async function waitFor(predicate, what, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await sleep(20);
    }
    throw new Error(
      `timeout waiting for ${what}\nstderr: ${stderr}\nlog:\n${readLog(logFile)}`,
    );
  }
  let spans = null;
  try {
    await waitFor(
      () =>
        ipc.some(
          (message) => message.type === "ask" && message.id === "call_trace_1",
        ),
      "ask IPC",
    );
    child.stdin.write(
      JSON.stringify({ type: "notice", id: "call_trace_1" }) + "\n",
    );
    child.stdin.write(
      JSON.stringify({
        type: "answer",
        id: "call_trace_1",
        text: "Everything is green.",
      }) + "\n",
    );
    await waitFor(
      () => parseLog(logFile).some((row) => row.kind === "addressee_decision"),
      "addressee decision",
    );
    sockets[0].send(
      JSON.stringify({
        type: "response.done",
        response: {
          id: "r_turn",
          status: "completed",
          output: [{ type: "function_call", name: "ask_braid" }],
          usage: { input_tokens: 10, output_tokens: 3 },
        },
      }),
    );
    await waitFor(
      () =>
        parseLog(logFile).some(
          (row) =>
            row.kind === "response_done" && row.data.response_id === "r_follow",
        ),
      "follow-up response done",
    );
    await sleep(100);
    child.stdin.write(JSON.stringify({ type: "stop" }) + "\n");
    const code = await Promise.race([
      exited,
      sleep(3000).then(() => "timeout"),
    ]);
    assert.equal(code, 0, `clean exit\nstderr: ${stderr}`);
  } finally {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already exited */
    }
    for (const sock of sockets) {
      try {
        sock.terminate();
      } catch {
        /* closed */
      }
    }
    wss.close();
  }
  const tracesDir = join(dir, "traces");
  if (existsSync(tracesDir)) {
    const files = readdirSync(tracesDir).filter((name) =>
      name.endsWith(".jsonl"),
    );
    if (files.length > 0) {
      spans = readFileSync(join(tracesDir, files[0]), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(JSON.parse);
    }
  }
  return { dir, tracesDir, spans, log: readLog(logFile) };
}

test("scripted manual turn writes all trace spans with parents, attrs and no text", async () => {
  const result = await runScriptedTurn(true);
  try {
    assert.ok(result.spans, "trace spans written");
    const spans = result.spans;
    const names = spans.map((span) => span.name).sort();
    assert.deepEqual(names, [
      "addressee",
      "answer",
      "ask",
      "model",
      "model",
      "notice",
      "playback",
      "speaker",
      "turn",
    ]);
    const traceId = spans[0].trace_id;
    assert.ok(
      spans.every((span) => span.trace_id === traceId && traceId.length > 0),
    );

    const turn = spans.find((span) => span.name === "turn");
    assert.equal(turn.parent, null);
    assert.equal(typeof turn.attrs.vad_open, "number");
    assert.equal(typeof turn.attrs.vad_close, "number");
    assert.equal(typeof turn.attrs.speech_ms, "number");

    const speaker = spans.find((span) => span.name === "speaker");
    assert.equal(speaker.parent, turn.span_id);
    assert.deepEqual(Object.keys(speaker.attrs).sort(), [
      "bestScore",
      "decision",
      "durSec",
      "margin",
      "personId",
      "reason",
      "rmsDb",
      "secondScore",
    ]);
    assert.equal(speaker.attrs.decision, "commit");
    assert.equal(speaker.attrs.reason, "speaker_permitted");
    assert.equal(speaker.attrs.personId, "owner");

    const addressee = spans.find((span) => span.name === "addressee");
    assert.equal(addressee.parent, turn.span_id);
    assert.equal(addressee.attrs.mode, "shadow");
    assert.equal(addressee.attrs.arm, "rule");
    assert.equal(typeof addressee.attrs.decision, "string");
    assert.equal(typeof addressee.attrs.latency_ms, "number");

    const ask = spans.find((span) => span.name === "ask");
    assert.equal(ask.parent, turn.span_id);
    assert.equal(ask.attrs.path, "tool");
    assert.equal(ask.attrs.id, "call_trace_1");
    assert.equal(
      ask.attrs.request_chars,
      "Braid, please check the build".length,
    );
    assert.equal(typeof ask.attrs.context_chars, "number");

    const answer = spans.find((span) => span.name === "answer");
    assert.equal(answer.parent, ask.span_id);
    assert.equal(answer.attrs.id, "call_trace_1");
    assert.equal(answer.attrs.chars, "Everything is green.".length);
    assert.equal(typeof answer.attrs.latency_ms, "number");

    const turnModel = spans.find(
      (span) => span.name === "model" && span.attrs.response_id === "r_turn",
    );
    assert.ok(turnModel);
    assert.equal(turnModel.parent, turn.span_id);
    assert.equal(turnModel.attrs.status, "completed");
    assert.equal(typeof turnModel.attrs.ttft_ms, "number");
    assert.deepEqual(turnModel.attrs.usage, {
      input_tokens: 10,
      output_tokens: 3,
    });

    const notice = spans.find((span) => span.name === "notice");
    assert.equal(notice.parent, turn.span_id);
    assert.equal(notice.attrs.count, 1);

    const playback = spans.find((span) => span.name === "playback");
    assert.equal(playback.parent, turn.span_id);
    assert.equal(typeof playback.attrs.start, "number");
    assert.equal(typeof playback.attrs.stop, "number");
    assert.ok(playback.attrs.stop >= playback.attrs.start);

    for (const span of spans) {
      assert.equal(Object.hasOwn(span.attrs, "text"), false);
      assert.equal(
        JSON.stringify(span).includes("please check the build"),
        false,
      );
      assert.equal(
        JSON.stringify(span).includes("Everything is green."),
        false,
      );
      assert.equal(JSON.stringify(span).includes("embedding"), false);
    }
  } finally {
    rmSync(result.dir, { recursive: true, force: true });
  }
});

test("FISH_VOICE_TRACE=off leaves no trace files", async () => {
  const result = await runScriptedTurn(false);
  try {
    assert.equal(existsSync(result.tracesDir), false);
    assert.equal(result.spans, null);
    assert.match(result.log, /turn_commit/);
  } finally {
    rmSync(result.dir, { recursive: true, force: true });
  }
});
