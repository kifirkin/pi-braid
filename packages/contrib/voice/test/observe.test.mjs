// Observer emitter: no-op when disabled or when the server module is absent,
// seq/ts stamping, the 20 Hz audio cap, total emit, and IPC forwarding to the
// parent extension over process.send.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createObserver,
  AUDIO_MIN_INTERVAL_MS,
  DEFAULT_RING,
} from "../observe.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeServer({ async = false, throws = false } = {}) {
  const events = [];
  let closed = 0;
  const start = ({ port, ring }) => {
    assert.equal(ring, DEFAULT_RING);
    assert.equal(typeof port, "number");
    const handle = {
      events,
      publish(event) {
        if (throws) throw new Error("server exploded");
        events.push(event);
      },
      close() {
        closed += 1;
      },
    };
    return async ? new Promise((r) => setTimeout(() => r(handle), 20)) : handle;
  };
  return { start, events, closedCount: () => closed };
}

function withProcessSend(fn) {
  const original = process.send;
  const sent = [];
  process.send = (msg) => {
    sent.push(msg);
  };
  return Promise.resolve()
    .then(() => fn(sent))
    .finally(() => {
      process.send = original;
    });
}

test("disabled observer is a no-op: no server, no IPC, nothing thrown", async () => {
  const server = fakeServer();
  const observer = await withProcessSend(async (sent) => {
    const o = createObserver({ enabled: false, server: server.start });
    o.emit("state", { mode: "manual" });
    o.emit("audio", { level: 0.1, speech: false, silenceMs: 10 });
    o.close();
    await sleep(30);
    assert.equal(server.events.length, 0);
    assert.equal(sent.length, 0);
    assert.equal(o.enabled, false);
  });
  assert.equal(observer, undefined);
});

test("enabled observer stamps seq and ts and forwards to the server handle", async () => {
  const server = fakeServer();
  await withProcessSend(async () => {
    const o = createObserver({ server: server.start, port: 0 });
    o.emit("state", { connection: "connecting" });
    o.emit("turn", { phase: "open", speechMs: 0 });
    o.close();
    await sleep(10);
  });
  assert.equal(server.events.length, 2);
  assert.equal(server.events[0].seq, 1);
  assert.equal(server.events[1].seq, 2);
  assert.equal(typeof server.events[0].ts, "number");
  assert.ok(server.events[1].ts >= server.events[0].ts);
  assert.equal(server.events[0].type, "state");
  assert.deepEqual(server.events[1].payload, { phase: "open", speechMs: 0 });
  assert.equal(server.closedCount(), 1);
});

test("emit forwards every event over process.send with the contract shape", async () => {
  const server = fakeServer();
  await withProcessSend(async (sent) => {
    const o = createObserver({ server: server.start });
    o.emit("jev", { action: "ask", p: 0.9, latencyMs: 120, itemId: "i1" });
    o.emit("ask", { id: "jev_i1", text: "hi", speaker: null, source: "jev" });
    o.emit("log", { level: "info", event: "started", data: {} });
    await sleep(10);
    assert.equal(sent.length, 3);
    for (const msg of sent) {
      assert.deepEqual(Object.keys(msg).sort(), ["event", "payload", "type"]);
      assert.equal(msg.type, "voice-event");
      assert.equal(typeof msg.event, "string");
      assert.equal(typeof msg.payload, "object");
    }
    assert.deepEqual(sent[0], {
      type: "voice-event",
      event: "jev",
      payload: { action: "ask", p: 0.9, latencyMs: 120, itemId: "i1" },
    });
    assert.equal(sent[1].event, "ask");
    assert.equal(sent[2].payload.level, "info");
    o.close();
  });
});

test("nothing throws when there is no process.send channel", async () => {
  const original = process.send;
  process.send = undefined;
  try {
    assert.notEqual(typeof process.send, "function");
    const server = fakeServer();
    const o = createObserver({ server: server.start });
    o.emit("state", { connection: "open" });
    o.close();
    await sleep(10);
    assert.equal(server.events.length, 1);
  } finally {
    process.send = original;
  }
});

test("a throwing process.send does not reach the voice path", async () => {
  const original = process.send;
  process.send = () => {
    throw new Error("channel closed");
  };
  try {
    const server = fakeServer();
    const o = createObserver({ server: server.start });
    o.emit("state", { connection: "open" });
    o.emit("log", { level: "info", event: "x", data: {} });
    await sleep(10);
    assert.equal(server.events.length, 2);
    o.close();
  } finally {
    process.send = original;
  }
});

test("audio is capped at 20 events per second", async () => {
  const server = fakeServer();
  await withProcessSend(async () => {
    const o = createObserver({ server: server.start });
    const started = Date.now();
    for (let i = 0; i < 200; i++) {
      o.emit("audio", { level: 0.2, speech: false, silenceMs: i });
    }
    const elapsed = Date.now() - started;
    await sleep(10);
    const audio = server.events.filter((e) => e.type === "audio");
    const budget = Math.floor(elapsed / AUDIO_MIN_INTERVAL_MS) + 1;
    assert.ok(audio.length >= 1, "the first audio event is always delivered");
    assert.ok(
      audio.length <= budget,
      `audio events ${audio.length} exceed the ${budget} the elapsed window allows`,
    );
    o.close();
  });
});

test("a server that throws or a bad payload never escapes emit", async () => {
  const server = fakeServer({ throws: true });
  await withProcessSend(async () => {
    const o = createObserver({ server: server.start });
    assert.doesNotThrow(() => o.emit("state", { mode: "manual" }));
    assert.doesNotThrow(() => o.emit("weird", null));
    assert.doesNotThrow(() => o.emit(undefined, undefined));
    o.close();
    assert.doesNotThrow(() => o.emit("state", {}));
  });
});

test("events emitted while the server handle resolves are delivered in order", async () => {
  const server = fakeServer({ async: true });
  await withProcessSend(async () => {
    const o = createObserver({ server: server.start });
    o.emit("state", { connection: "connecting" });
    o.emit("turn", { phase: "open", speechMs: 0 });
    await sleep(60);
    assert.equal(server.events.length, 2);
    assert.deepEqual(
      server.events.map((e) => e.seq),
      [1, 2],
    );
    o.close();
  });
});

test("no server module: enabled observer emits without throwing and closes", async () => {
  // The companion observe-server.mjs may or may not exist on this tree; either
  // way the observer must stay silent and total.
  await withProcessSend(async (sent) => {
    const o = createObserver({ enabled: true, port: 0 });
    assert.doesNotThrow(() => {
      o.emit("state", { connection: "connecting" });
      o.emit("audio", { level: 0.1, speech: false, silenceMs: 0 });
      o.close();
    });
    await sleep(30);
    assert.equal(sent.length, 2);
  });
});

test("a module-like server without a start function is the absent path", async () => {
  await withProcessSend(async () => {
    const o = createObserver({ enabled: true, server: {} });
    assert.doesNotThrow(() => o.emit("state", { connection: "connecting" }));
    o.close();
  });
});
