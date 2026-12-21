// End-to-end seam: a real observer with no injected server must deliver its
// events to a real observe-server, so the monitor page and /state can see
// them alongside the parent-process IPC stream.
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import { createObserver } from "../observe.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function waitForState(url, count, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let last = [];
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}state`);
      if (response.ok) {
        last = await response.json();
        if (last.length >= count) return last;
      }
    } catch {
      /* server not listening yet */
    }
    await sleep(25);
  }
  return last;
}

test("a real observer delivers state, turn and jev into the real server's /state and IPC", async () => {
  const previousSend = process.send;
  const previousDemo = process.env.FISH_VOICE_UI_DEMO;
  delete process.env.FISH_VOICE_UI_DEMO;
  const sent = [];
  process.send = (msg) => {
    sent.push(msg);
  };
  const port = await freePort();
  const url = `http://127.0.0.1:${port}/`;
  const observer = createObserver({ enabled: true, port });
  try {
    observer.emit("state", {
      mode: "manual",
      connection: "open",
      replyHold: false,
      systemOne: "off",
      version: "0.6.0",
    });
    observer.emit("turn", { phase: "open", speechMs: 0 });
    observer.emit("jev", {
      action: "ask",
      p: 0.9,
      latencyMs: 120,
      itemId: "i1",
    });

    const state = await waitForState(url, 3);
    assert.equal(state.length, 3, "all three events reach /state");
    assert.deepEqual(
      state.map((record) => record.type),
      ["state", "turn", "jev"],
    );
    for (const record of state) {
      assert.equal(typeof record.type, "string");
      assert.ok(Number.isFinite(record.ts));
      assert.ok(Number.isInteger(record.seq));
    }
    assert.ok(state[0].seq < state[1].seq && state[1].seq < state[2].seq);
    assert.equal(state[0].connection, "open");
    assert.equal(state[0].version, "0.6.0");
    assert.equal(state[1].phase, "open");
    assert.equal(state[1].speechMs, 0);
    assert.equal(state[2].action, "ask");
    assert.equal(state[2].itemId, "i1");

    assert.equal(sent.length, 3);
    assert.deepEqual(
      sent.map((msg) => msg.event),
      ["state", "turn", "jev"],
    );
    for (const msg of sent) {
      assert.equal(msg.type, "voice-event");
      assert.equal(typeof msg.payload, "object");
    }
  } finally {
    observer.close();
    process.send = previousSend;
    if (previousDemo === undefined) delete process.env.FISH_VOICE_UI_DEMO;
    else process.env.FISH_VOICE_UI_DEMO = previousDemo;
  }
});
