import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  EVENTS_FILE,
  EVENTS_ROTATED_FILE,
  createEventBus,
  RESYNC_EVENT_TYPE,
} from "../events.mjs";

function tempDir(t, prefix = "jev-events-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readLog(dir) {
  const current = join(dir, EVENTS_FILE);
  if (!existsSync(current)) return [];
  return readFileSync(current, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

test("emit builds fixed-key envelopes with a monotonic sequence and appends the log", (t) => {
  const dir = tempDir(t);
  let clock = 1000;
  const bus = createEventBus({ stateDir: dir, now: () => clock++ });
  const first = bus.emit("daemon.started", { pid: 42, port: 8792 });
  const second = bus.emit(
    "run.started",
    { runId: "run-1", goal: "g" },
    { runId: "run-1" },
  );

  assert.deepEqual(Object.keys(first), [
    "v",
    "seq",
    "at",
    "runId",
    "type",
    "payload",
  ]);
  assert.equal(first.v, 1);
  assert.equal(first.seq, 1);
  assert.equal(first.at, 1000);
  assert.equal(first.runId, null);
  assert.equal(first.type, "daemon.started");
  assert.deepEqual(first.payload, { pid: 42, port: 8792 });
  assert.equal(second.seq, 2);
  assert.equal(second.runId, "run-1");
  assert.equal(bus.lastSeq, 2);

  const lines = readLog(dir);
  assert.equal(lines.length, 2);
  assert.equal(lines[1].seq, 2);
  assert.equal(statSync(join(dir, EVENTS_FILE)).mode & 0o777, 0o600);
  bus.close();
});

test("reopening recovers lastSeq and the ring from disk so numbering stays monotonic", (t) => {
  const dir = tempDir(t);
  const bus = createEventBus({ stateDir: dir, ringSize: 2, now: () => 5 });
  bus.emit("a", { n: 1 });
  bus.emit("b", { n: 2 });
  bus.emit("c", { n: 3 });
  bus.close();

  const reopened = createEventBus({ stateDir: dir, ringSize: 2, now: () => 6 });
  assert.equal(reopened.lastSeq, 3);
  assert.deepEqual(
    reopened.ring.map((event) => event.seq),
    [2, 3],
  );
  const next = reopened.emit("d", { n: 4 });
  assert.equal(next.seq, 4);
  assert.deepEqual(
    reopened.ring.map((event) => event.seq),
    [3, 4],
  );

  const replay = reopened.replay(1);
  assert.equal(replay.resync, null);
  assert.deepEqual(
    replay.events.map((event) => event.seq),
    [2, 3, 4],
  );
  reopened.close();
});

test("replay returns a non-consuming resync notice when the cursor fell behind retention", (t) => {
  const dir = tempDir(t);
  const bus = createEventBus({ stateDir: dir, ringSize: 2, now: () => 10 });
  bus.emit("a", { n: 1 });
  bus.emit("b", { n: 2 });
  bus.emit("c", { n: 3 });
  // Drop the older log lines so the retention floor is the oldest event left.
  writeFileSync(
    join(dir, EVENTS_FILE),
    bus.ring.map((event) => JSON.stringify(event)).join("\n") + "\n",
  );
  const lastBefore = bus.lastSeq;
  const replay = bus.replay(0);
  assert.deepEqual(replay.events, []);
  assert.ok(replay.resync);
  assert.equal(replay.resync.v, 1);
  assert.equal(replay.resync.type, RESYNC_EVENT_TYPE);
  assert.equal(replay.resync.seq, lastBefore);
  assert.equal(replay.resync.runId, null);
  assert.equal(replay.resync.payload.reason, "replay_gap");
  assert.equal(replay.resync.payload.oldestSeq, 2);
  assert.equal(
    bus.lastSeq,
    lastBefore,
    "resync must not consume a sequence number",
  );
  assert.equal(
    readLog(dir).length,
    2,
    "resync must not be appended to the log",
  );
  bus.close();
});

test("replay rejects a cursor ahead of the daemon with a resync notice", (t) => {
  const dir = tempDir(t);
  const bus = createEventBus({ stateDir: dir, now: () => 1 });
  bus.emit("a", { n: 1 });
  const replay = bus.replay(99);
  assert.deepEqual(replay.events, []);
  assert.equal(replay.resync.type, RESYNC_EVENT_TYPE);
  assert.equal(replay.resync.payload.reason, "replay_gap");
  assert.equal(replay.resync.seq, 1);
  assert.equal(bus.replay(1).resync, null);
  assert.deepEqual(bus.replay(1).events, []);
  bus.close();
});

test("log rotation keeps one previous generation and removes older files", (t) => {
  const dir = tempDir(t);
  const bus = createEventBus({ stateDir: dir, maxBytes: 300, now: () => 1 });
  for (let i = 0; i < 8; i++) {
    bus.emit("tick", { i, pad: "x".repeat(50) });
  }
  assert.equal(existsSync(join(dir, EVENTS_ROTATED_FILE)), true);
  assert.equal(existsSync(join(dir, `${EVENTS_FILE}.2`)), false);
  assert.ok(statSync(join(dir, EVENTS_FILE)).size <= 300);
  assert.ok(statSync(join(dir, EVENTS_ROTATED_FILE)).size <= 300);
  const current = readLog(dir);
  assert.equal(current.length > 0, true);
  const rotated = readFileSync(join(dir, EVENTS_ROTATED_FILE), "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
  assert.equal(bus.lastSeq, 8);
  assert.equal(current[current.length - 1].seq, 8);
  assert.ok(rotated[rotated.length - 1].seq <= current[0].seq);
  bus.close();
});

test("oversized payloads are bounded and marked truncated inside the payload", (t) => {
  const dir = tempDir(t);
  const bus = createEventBus({
    stateDir: dir,
    maxEventBytes: 1024,
    now: () => 7,
  });
  const envelope = bus.emit("big", { text: "y".repeat(50000) });
  const serialized = JSON.stringify(envelope);
  assert.ok(Buffer.byteLength(serialized, "utf8") <= 1024);
  assert.equal(envelope.v, 1);
  assert.equal(envelope.seq, 1);
  assert.equal(envelope.type, "big");
  assert.equal(envelope.payload.truncated, true);
  assert.equal(typeof envelope.payload.preview, "string");
  const logLine = readFileSync(join(dir, EVENTS_FILE), "utf8").trim();
  assert.ok(Buffer.byteLength(logLine, "utf8") <= 1024);
  bus.close();
});

test("slow subscriber overflow queues one resync marker and counts dropped events", (t) => {
  const dir = tempDir(t);
  const bus = createEventBus({ stateDir: dir, now: () => 3 });
  const overflows = [];
  const subscriber = bus.subscribe({
    queue: 2,
    onOverflow: (info) => overflows.push(info),
  });
  const first = bus.emit("a", { n: 1 });
  const second = bus.emit("b", { n: 2 });
  assert.equal(subscriber.size, 2);
  const third = bus.emit("c", { n: 3 });
  assert.deepEqual(overflows, [{ dropped: 3, seq: third.seq }]);
  assert.equal(subscriber.slow, true);
  assert.equal(subscriber.size, 1);
  const fourth = bus.emit("d", { n: 4 });
  assert.equal(subscriber.dropped, 4);
  assert.equal(subscriber.size, 1);
  assert.ok(
    first.seq < second.seq && second.seq < third.seq && third.seq < fourth.seq,
  );

  return subscriber.next().then((item) => {
    assert.equal(item.type, RESYNC_EVENT_TYPE);
    assert.equal(item.payload.reason, "slow_client");
    assert.equal(item.payload.dropped, 3);
    assert.equal(item.seq, third.seq);
    assert.equal(subscriber.slow, false);
    assert.equal(subscriber.dropped, 0);

    const fifth = bus.emit("e", { n: 5 });
    return subscriber.next().then((next) => {
      assert.equal(next.type, "e");
      assert.equal(next.seq, fifth.seq);
      subscriber.close();
      assert.equal(bus.clientCount, 0);
      bus.close();
    });
  });
});

test("subscribers receive every emitted envelope in order and close resolves pending waits", async (t) => {
  const dir = tempDir(t);
  const bus = createEventBus({ stateDir: dir, now: () => 2 });
  const subscriber = bus.subscribe({ queue: 16 });
  const waiting = subscriber.next();
  bus.emit("x", { n: 1 });
  const heard = await waiting;
  assert.equal(heard.type, "x");
  subscriber.close();
  assert.equal(await subscriber.next(), null);
  bus.close();
});
