import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.mjs";
import { EventBus } from "../src/events.mjs";
import { WorkerManager } from "../src/workers.mjs";
import { createTools } from "../src/tools.mjs";
import { Planner } from "../src/planner.mjs";
import { createServer } from "../src/server.mjs";

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

function lastText(req) {
  const last = req.messages[req.messages.length - 1];
  if (!last) return "";
  if (typeof last.content === "string") return last.content;
  return (last.content || []).map((block) => block.text || "").join("");
}

test("planner spawns a task without blocking, answers while worker runs, and wakes on completion", async () => {
  const store = new Store({ dbPath: ":memory:" });
  const events = new EventBus();
  const handles = [];
  const manager = new WorkerManager({
    store,
    maxWorkers: 2,
    spawnTask: (task) => {
      const d = deferred();
      const handle = {
        pid: 500 + handles.length,
        promise: d.promise,
        kill: () => d.resolve({ errorText: "killed" }),
      };
      handles.push({ task, d, handle });
      return handle;
    },
    onEvent: (type, payload) => events.emit(type, payload),
    onCompleted: (row) => planner.notifyTaskCompleted(row),
  });
  const tools = createTools({ store, workerManager: manager });
  const client = {
    modelInfo: { id: "fake", provider: "fake", api: "fake" },
    async stream(req) {
      const text = lastText(req);
      const last = req.messages[req.messages.length - 1];
      if (text.includes("spawn slow work")) {
        return {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            {
              type: "toolCall",
              id: "call-1",
              name: "codemode",
              arguments: {
                code: 'const r = await tools.task_spawn({ task: "slow job" }); return JSON.stringify(r);',
              },
            },
          ],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        };
      }
      if (last?.role === "toolResult") {
        return {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "Started in background." }],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        };
      }
      if (text.includes("quick question")) {
        return {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "Second reply." }],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        };
      }
      if (text.includes("Task ")) {
        return {
          role: "assistant",
          stopReason: "stop",
          content: [
            { type: "text", text: "Background task finished with 42." },
          ],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        };
      }
      return {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "ok" }],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
    },
  };
  const planner = new Planner({ store, client, tools, events });
  events.emit("turn_ack", { turnId: "t1" });
  planner.submitUser({ text: "please spawn slow work", turnId: "t1" });
  await planner.idle();

  const reply = events.history.find(
    (e) => e.type === "planner_message" && e.turnId === "t1",
  );
  assert.ok(reply);
  assert.equal(reply.text, "Started in background.");
  assert.equal(handles.length, 1);
  const taskRow = store.listTasks()[0];
  assert.equal(taskRow.status, "running");

  planner.submitUser({ text: "quick question", turnId: "t2" });
  await planner.idle();
  const second = events.history.find(
    (e) => e.type === "planner_message" && e.turnId === "t2",
  );
  assert.equal(second.text, "Second reply.");
  assert.equal(store.getTask(taskRow.task_id).status, "running");

  handles[0].d.resolve({ resultText: "42", exitCode: 0 });
  await flush();
  await planner.idle();
  assert.equal(store.getTask(taskRow.task_id).status, "completed");
  const wake = events.history.find(
    (e) => e.type === "planner_message" && e.kind === "task_notification",
  );
  assert.ok(wake);
  assert.match(wake.text, /42/);
  assert.equal(wake.taskId, taskRow.task_id);
  const assistantRows = store
    .recentMessages(50)
    .filter((m) => m.role === "assistant");
  assert.ok(
    assistantRows.some((m) => m.turn_id === `notify_${taskRow.task_id}`),
  );
  const eventRow = store.recentMessages(50).find((m) => m.role === "event");
  assert.ok(eventRow && eventRow.text.includes("42"));
  store.close();
});

test("HTTP message endpoint acknowledges immediately while the model stream is pending", async () => {
  const store = new Store({ dbPath: ":memory:" });
  const events = new EventBus();
  const gate = deferred();
  const manager = new WorkerManager({
    store,
    maxWorkers: 1,
    spawnTask: () => ({
      promise: Promise.resolve({ resultText: "", exitCode: 0 }),
    }),
  });
  const tools = createTools({ store, workerManager: manager });
  const client = {
    modelInfo: { id: "fake", provider: "fake", api: "fake" },
    async stream() {
      await gate.promise;
      return {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "late reply" }],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
    },
  };
  const planner = new Planner({ store, client, tools, events });
  const handle = createServer({
    planner,
    workerManager: manager,
    store,
    events,
    meta: { model: "fake" },
  });
  await new Promise((resolve) => handle.server.listen(0, "127.0.0.1", resolve));
  const port = handle.server.address().port;
  try {
    const started = Date.now();
    const response = await fetch(`http://127.0.0.1:${port}/v1/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello", turnId: "turn-http" }),
    });
    const body = await response.json();
    const elapsed = Date.now() - started;
    assert.equal(body.ok, true);
    assert.equal(body.turnId, "turn-http");
    assert.ok(elapsed < 500, `ack took ${elapsed}ms`);
    const ack = events.history.find(
      (e) => e.type === "turn_ack" && e.turnId === "turn-http",
    );
    assert.ok(ack, "turn_ack should be emitted before the model responds");
    assert.ok(Date.now() - ack.ts < 1000);
    gate.resolve();
    await planner.idle();
    const reply = events.history.find(
      (e) => e.type === "planner_message" && e.turnId === "turn-http",
    );
    assert.equal(reply.text, "late reply");
    const status = await (
      await fetch(`http://127.0.0.1:${port}/v1/status`)
    ).json();
    assert.equal(status.ok, true);
    assert.equal(status.model, "fake");
  } finally {
    await handle.close();
    store.close();
  }
});
