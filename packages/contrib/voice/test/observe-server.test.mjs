// Transport and demo-session contract for the voice UI server: the bounded
// event ring, JSON state, SSE ordering, slow-client loss accounting, loopback
// binding, clean close, and the demo session against the event table.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startServer } from "../observe-server.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEMO_FILE = join(HERE, "..", "ui", "demo-session.json");

const EVENT_TYPES = [
  "state",
  "audio",
  "speaker",
  "turn",
  "jev",
  "ask",
  "answer",
  "followup",
  "playback",
  "log",
];

// Every field the event contract names, with its type or enum, split into
// required and optional so a rename fails validation in either direction.
const CONTRACT = {
  state: {
    required: ["mode", "connection", "replyHold", "systemOne", "version"],
    types: {
      mode: ["enum", ["manual", "auto"]],
      connection: ["enum", ["connecting", "open", "closed"]],
      replyHold: "boolean",
      systemOne: ["enum", ["off", "shadow", "on"]],
      version: "string",
    },
  },
  audio: {
    required: ["level", "speech", "silenceMs"],
    types: {
      level: "number",
      speech: "boolean",
      silenceMs: "number",
    },
  },
  speaker: {
    required: ["personId", "name", "confidence", "margin", "gateOk", "reason"],
    types: {
      personId: ["string", "null"],
      name: ["string", "null"],
      confidence: ["number", "null"],
      margin: ["number", "null"],
      gateOk: "boolean",
      reason: "string",
    },
  },
  turn: {
    required: ["phase", "speechMs"],
    optional: ["reason"],
    types: {
      phase: ["enum", ["open", "commit", "committed", "cleared", "skipped"]],
      speechMs: "number",
      reason: "string",
    },
  },
  jev: {
    required: ["action", "p", "latencyMs"],
    optional: ["kind", "itemId"],
    types: {
      action: ["enum", ["ask", "skip", "defer", "error"]],
      p: ["number", "null"],
      kind: "string",
      latencyMs: "number",
      itemId: "string",
    },
  },
  ask: {
    required: ["id", "text", "speaker", "source"],
    types: {
      id: "string",
      text: "string",
      speaker: ["string", "null"],
      source: ["enum", ["jev", "model", "fallback"]],
    },
  },
  answer: {
    required: ["id", "text", "latencyMs"],
    types: {
      id: "string",
      text: "string",
      latencyMs: "number",
    },
  },
  followup: {
    required: ["id", "text", "state"],
    types: {
      id: "string",
      text: "string",
      state: ["enum", ["queued", "spoken", "deleted"]],
    },
  },
  playback: {
    required: ["state"],
    optional: ["id"],
    types: {
      state: ["enum", ["start", "end"]],
      id: "string",
    },
  },
  log: {
    required: ["level", "event", "data"],
    types: {
      level: ["enum", ["info", "warn", "error"]],
      event: "string",
      data: "object",
    },
  },
};

function matchesType(value, spec) {
  if (Array.isArray(spec)) {
    if (spec[0] === "enum") return spec[1].includes(value);
    return spec.some((entry) => matchesType(value, entry));
  }
  if (spec === "null") return value === null;
  if (spec === "object") {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }
  return typeof value === spec;
}

function validateRow(row, index) {
  assert.ok(
    row && typeof row === "object" && !Array.isArray(row),
    `row ${index} is not an object`,
  );
  assert.ok(
    Number.isFinite(row.delayMs) && row.delayMs >= 0,
    `row ${index} delayMs must be a non-negative number`,
  );
  const spec = CONTRACT[row.type];
  assert.ok(spec, `row ${index} has unknown type ${JSON.stringify(row.type)}`);
  assert.deepEqual(
    Object.keys(row).sort(),
    ["delayMs", "payload", "type"],
    `row ${index} must carry exactly delayMs, type and payload`,
  );
  const payload = row.payload;
  assert.ok(
    payload && typeof payload === "object" && !Array.isArray(payload),
    `row ${index} payload is not an object`,
  );
  const allowed = new Set([...spec.required, ...(spec.optional ?? [])]);
  for (const field of spec.required) {
    assert.ok(
      Object.hasOwn(payload, field),
      `row ${index} (${row.type}) is missing required field ${field}`,
    );
  }
  for (const field of Object.keys(payload)) {
    assert.ok(
      allowed.has(field),
      `row ${index} (${row.type}) has unknown field ${field}`,
    );
    const typeSpec = spec.types[field];
    assert.ok(
      typeSpec && matchesType(payload[field], typeSpec),
      `row ${index} (${row.type}).${field} has the wrong type: ${JSON.stringify(payload[field])}`,
    );
  }
  if (row.type === "audio") {
    assert.ok(
      payload.level >= 0 && payload.level <= 1,
      `row ${index} audio.level out of range`,
    );
    assert.ok(payload.silenceMs >= 0, `row ${index} audio.silenceMs negative`);
  }
}

async function start(extra = {}) {
  const handle = startServer({ port: 0, ring: 500, demo: false, ...extra });
  await handle.ready;
  return handle;
}

async function getJson(url) {
  const response = await fetch(url);
  const body = await response.json();
  return { response, body };
}

function parseSseFrames(text) {
  const frames = [];
  for (const block of text.split("\n\n")) {
    if (!block.trim()) continue;
    let event = null;
    const dataLines = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (event || dataLines.length > 0) {
      frames.push({
        event,
        data: dataLines.length ? JSON.parse(dataLines.join("\n")) : null,
      });
    }
  }
  return frames;
}

async function readFrames(reader, count, timeoutMs = 2000) {
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise((resolve) =>
        setTimeout(() => resolve({ timeout: true }), 200),
      ),
    ]);
    if (chunk.timeout) continue;
    if (chunk.done) break;
    text += decoder.decode(chunk.value, { stream: true });
    const frames = parseSseFrames(text);
    if (frames.length >= count) return frames;
  }
  return parseSseFrames(text);
}

test("ring keeps the last 500 events and /state returns them as JSON", async () => {
  const handle = await start({ ring: 500 });
  try {
    for (let i = 0; i < 600; i += 1) {
      handle.publish({
        type: "log",
        payload: {
          level: "info",
          event: "ring_fill",
          data: { index: i },
        },
      });
    }
    const { response, body } = await getJson(`${handle.url}state`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /application\/json/);
    assert.ok(Array.isArray(body));
    assert.equal(body.length, 500);
    assert.equal(body[0].seq, 101);
    assert.equal(body[0].data.index, 100);
    assert.equal(body[499].seq, 600);
    assert.equal(body[499].data.index, 599);
    assert.equal(body[0].type, "log");
    assert.ok(Number.isFinite(body[0].ts));
  } finally {
    await handle.close();
  }
});

test("SSE clients receive events in order with the matching event name", async () => {
  const handle = await start();
  const controller = new AbortController();
  try {
    const response = await fetch(`${handle.url}events`, {
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    const reader = response.body.getReader();
    handle.emit("state", {
      mode: "manual",
      connection: "open",
      replyHold: false,
      systemOne: "on",
      version: "0.6.0",
    });
    handle.emit("ask", {
      id: "call_1",
      text: "What is the status?",
      speaker: "Kifir",
      source: "jev",
    });
    handle.emit("answer", {
      id: "call_1",
      text: "Everything is live.",
      latencyMs: 1234,
    });
    const frames = await readFrames(reader, 3);
    assert.deepEqual(
      frames.slice(0, 3).map((frame) => frame.event),
      ["state", "ask", "answer"],
    );
    assert.equal(frames[0].data.connection, "open");
    assert.equal(frames[1].data.id, "call_1");
    assert.equal(frames[2].data.latencyMs, 1234);
    assert.ok(
      frames[0].data.seq < frames[1].data.seq &&
        frames[1].data.seq < frames[2].data.seq,
      "seq increases across frames",
    );
    controller.abort();
  } finally {
    controller.abort();
    await handle.close();
  }
});

test("a client that never reads loses events and /health counts the loss", async () => {
  const handle = await start();
  const socket = connect({ host: "127.0.0.1", port: handle.port });
  socket.on("error", () => {});
  try {
    socket.pause();
    socket.write(
      "GET /events HTTP/1.1\r\n" +
        `Host: 127.0.0.1:${handle.port}\r\n` +
        "Accept: text/event-stream\r\n" +
        "Connection: keep-alive\r\n\r\n",
    );
    const deadline = Date.now() + 2000;
    let clients = 0;
    while (Date.now() < deadline) {
      const { body } = await getJson(`${handle.url}health`);
      clients = body.clients;
      if (clients === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(clients, 1, "the paused client is registered on /events");

    const filler = "x".repeat(2048);
    for (let i = 0; i < 4000; i += 1) {
      handle.emit("log", {
        level: "info",
        event: "flood",
        data: { index: i, filler },
      });
    }
    const { body } = await getJson(`${handle.url}health`);
    assert.equal(body.ok, true);
    assert.ok(body.dropped > 0, `expected dropped events, got ${body.dropped}`);
    assert.equal(body.clients, 1);
    const state = await getJson(`${handle.url}state`);
    assert.equal(state.body.length, 500, "the ring stays bounded under flood");
  } finally {
    socket.destroy();
    await handle.close();
  }
});

test("the server binds loopback only and closes cleanly", async () => {
  const handle = await start();
  const address = handle.server.address();
  assert.equal(address.address, "127.0.0.1");
  assert.ok(handle.port > 0);
  assert.equal(handle.url, `http://127.0.0.1:${handle.port}/`);

  const page = await fetch(handle.url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /text\/html/);
  const html = await page.text();
  assert.match(html, /<html/i);

  const health = await getJson(`${handle.url}health`);
  assert.deepEqual(
    {
      ok: health.body.ok,
      clients: health.body.clients,
      dropped: health.body.dropped,
    },
    { ok: true, clients: 0, dropped: 0 },
  );

  const eventStream = await fetch(`${handle.url}events`);
  const reader = eventStream.body.getReader();
  handle.emit("log", { level: "info", event: "before_close", data: {} });
  await reader.read();
  await reader.cancel().catch(() => {});

  await handle.close();
  await handle.close();
  assert.equal(handle.server.listening, false);
  await assert.rejects(fetch(`${handle.url}health`));
});

test("demo session is valid against the event contract", () => {
  const rows = JSON.parse(readFileSync(DEMO_FILE, "utf8"));
  assert.ok(Array.isArray(rows));
  assert.ok(rows.length > 0);
  for (let index = 0; index < rows.length; index += 1) {
    validateRow(rows[index], index);
  }
  const seen = new Set(rows.map((row) => row.type));
  for (const type of EVENT_TYPES) {
    assert.ok(seen.has(type), `demo session never emits ${type}`);
  }

  let elapsed = 0;
  const audioTimes = [];
  for (const row of rows) {
    elapsed += row.delayMs;
    if (row.type === "audio") audioTimes.push(elapsed);
  }
  for (let i = 0; i < audioTimes.length; i += 1) {
    const inWindow = audioTimes.filter(
      (at) => at >= audioTimes[i] && at < audioTimes[i] + 1000,
    ).length;
    assert.ok(
      inWindow <= 20,
      `audio events exceed 20 per second at ${audioTimes[i]} ms (${inWindow})`,
    );
  }
});

test("FISH_VOICE_UI_DEMO=1 replays the scripted session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-ui-demo-"));
  const demoFile = join(dir, "session.json");
  const rows = [
    {
      delayMs: 5,
      type: "state",
      payload: {
        mode: "manual",
        connection: "connecting",
        replyHold: false,
        systemOne: "off",
        version: "0.6.0",
      },
    },
    {
      delayMs: 5,
      type: "log",
      payload: { level: "info", event: "demo_row", data: { ok: true } },
    },
  ];
  writeFileSync(demoFile, JSON.stringify(rows));
  const previous = process.env.FISH_VOICE_UI_DEMO;
  process.env.FISH_VOICE_UI_DEMO = "1";
  let handle;
  try {
    handle = startServer({ port: 0, ring: 500, demoFile });
    await handle.ready;
    const deadline = Date.now() + 2000;
    let state = [];
    while (Date.now() < deadline) {
      state = (await getJson(`${handle.url}state`)).body;
      if (state.length >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(state.length, 2);
    assert.deepEqual(
      state.map((record) => record.type),
      ["state", "log"],
    );
    assert.ok(state[0].seq < state[1].seq);
    assert.equal(state[1].data.ok, true);
    const health = await getJson(`${handle.url}health`);
    assert.equal(health.body.demo, true);
    assert.equal(health.body.replaying, false);
  } finally {
    await handle?.close();
    if (previous === undefined) delete process.env.FISH_VOICE_UI_DEMO;
    else process.env.FISH_VOICE_UI_DEMO = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
