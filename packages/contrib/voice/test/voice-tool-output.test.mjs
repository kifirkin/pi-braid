// Bounded tool-output queue: a function_call_output that cannot be sent is kept
// in order and flushed once the socket is back; the oldest entry is dropped
// when the bound is reached; logs carry call_id and reason, never output text.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createToolOutputQueue,
  TOOL_OUTPUT_QUEUE_LIMIT,
} from "../tool-output-queue.mjs";

const OUTPUT_MARKER = "PRIVATE_OUTPUT_TEXT_MARKER";

test("a sendable output is sent directly and not logged as queued", () => {
  const sent = [];
  const logs = [];
  const queue = createToolOutputQueue({
    send: (event) => {
      sent.push(event);
      return true;
    },
    log: (kind, data) => logs.push({ kind, data }),
  });
  assert.equal(queue.enqueue("call_1", "hello"), true);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    type: "conversation.item.create",
    item: { type: "function_call_output", call_id: "call_1", output: "hello" },
  });
  assert.equal(logs.length, 0);
  assert.equal(queue.size(), 0);
});

test("a failed send is queued with call_id and reason, never the output text", () => {
  const logs = [];
  const queue = createToolOutputQueue({
    send: () => false,
    log: (kind, data) => logs.push({ kind, data }),
  });
  assert.equal(queue.enqueue("call_2", OUTPUT_MARKER), false);
  assert.equal(queue.size(), 1);
  assert.deepEqual(logs, [
    {
      kind: "tool_output_queued",
      data: { call_id: "call_2", reason: "socket_not_open", pending: 1 },
    },
  ]);
  assert.equal(JSON.stringify(logs).includes(OUTPUT_MARKER), false);
});

test("flush sends queued outputs in order and stops at the first failure", () => {
  let online = false;
  const sent = [];
  const logs = [];
  const queue = createToolOutputQueue({
    send: (event) => {
      if (!online) return false;
      sent.push(event.item.call_id);
      return true;
    },
    log: (kind, data) => logs.push({ kind, data }),
  });
  queue.enqueue("call_a", "a");
  queue.enqueue("call_b", "b");
  assert.equal(queue.flush(), 0);
  assert.equal(queue.size(), 2);
  online = true;
  assert.equal(queue.flush(), 2);
  assert.deepEqual(sent, ["call_a", "call_b"]);
  assert.equal(queue.size(), 0);

  online = false;
  queue.enqueue("call_c", "c");
  online = true;
  let allow = false;
  let calls = 0;
  const partial = createToolOutputQueue({
    send: () => {
      if (!allow) return false;
      calls++;
      return calls <= 1;
    },
    log: () => {},
  });
  partial.enqueue("call_d", "d");
  partial.enqueue("call_e", "e");
  allow = true;
  assert.equal(partial.flush(), 1);
  assert.equal(partial.size(), 1);
});

test("the queue is bounded and drops the oldest entry with a skip log", () => {
  const logs = [];
  const queue = createToolOutputQueue({
    send: () => false,
    log: (kind, data) => logs.push({ kind, data }),
    limit: 3,
  });
  for (const id of ["c1", "c2", "c3", "c4", "c5"]) {
    queue.enqueue(id, OUTPUT_MARKER);
  }
  assert.equal(queue.size(), 3);
  const skipped = logs.filter((e) => e.kind === "tool_output_skipped");
  assert.deepEqual(
    skipped.map((e) => e.data),
    [
      { call_id: "c1", reason: "queue_full" },
      { call_id: "c2", reason: "queue_full" },
    ],
  );
  assert.equal(JSON.stringify(logs).includes(OUTPUT_MARKER), false);

  let online = false;
  const sent = [];
  const backend = createToolOutputQueue({
    send: (event) => {
      if (!online) return false;
      sent.push(event.item.call_id);
      return true;
    },
    log: () => {},
  });
  // Default limit is 20: 25 failures keep the last 20.
  for (let i = 0; i < 25; i++) backend.enqueue(`call_${i}`, "x");
  assert.equal(backend.size(), TOOL_OUTPUT_QUEUE_LIMIT);
  online = true;
  assert.equal(backend.flush(), TOOL_OUTPUT_QUEUE_LIMIT);
  assert.deepEqual(
    sent,
    Array.from({ length: TOOL_OUTPUT_QUEUE_LIMIT }, (_, i) => `call_${5 + i}`),
  );
});
