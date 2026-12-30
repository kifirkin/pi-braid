import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.mjs";
import {
  capturePreferences,
  recallMemories,
  saveMemory,
} from "../src/memory.mjs";
import { buildContext } from "../src/context.mjs";

test("store task transitions and requestId idempotency", () => {
  const store = new Store({ dbPath: ":memory:" });
  const first = store.createTask({
    taskId: "task_a",
    requestId: "req-1",
    taskText: "do work",
    status: "queued",
  });
  assert.equal(first.status, "queued");
  const existing = store.findTaskByRequestId("req-1");
  assert.equal(existing.task_id, "task_a");
  const updated = store.updateTask("task_a", {
    status: "running",
    pid: 1234,
    started_at: 10,
  });
  assert.equal(updated.status, "running");
  assert.equal(updated.pid, 1234);
  const done = store.updateTask("task_a", {
    status: "completed",
    result_text: "42",
    ended_at: 20,
  });
  assert.equal(done.result_text, "42");
  assert.deepEqual(store.taskCounts(), { completed: 1 });
  assert.throws(() =>
    store.createTask({ taskId: "task_b", requestId: "req-1", taskText: "dup" }),
  );
  store.close();
});

test("memory save, ranking and recall counter", () => {
  const store = new Store({ dbPath: ":memory:" });
  saveMemory(store, {
    kind: "semantic",
    content: "The deploy region is eu-west",
    salience: 0.4,
  });
  saveMemory(store, {
    kind: "preference",
    content: "My secret codename is QUASAR-77",
    salience: 0.9,
  });
  saveMemory(store, {
    kind: "episodic",
    content: "Worker computed 17*23 yesterday",
    salience: 0.3,
  });
  const recalled = recallMemories(store, {
    query: "what is my secret codename",
    limit: 2,
  });
  assert.equal(recalled.length, 2);
  assert.match(recalled[0].content, /QUASAR-77/);
  const row = store.listMemories({ kind: "preference" })[0];
  assert.equal(row.recall_count, 1);
  assert.ok(row.last_recalled_at > 0);
  const empty = recallMemories(store, {
    query: "unrelated zebra topic",
    limit: 5,
  });
  assert.equal(empty.length, 0);
  store.close();
});

test("deterministic preference capture stores plain language facts", () => {
  const store = new Store({ dbPath: ":memory:" });
  const saved = capturePreferences(
    store,
    "Remember that my secret codename is QUASAR-77.",
  );
  assert.equal(saved.length, 1);
  assert.equal(saved[0].kind, "preference");
  const again = capturePreferences(store, "I prefer concise answers");
  assert.equal(again.length, 1);
  const recalled = recallMemories(store, { query: "codename" });
  assert.ok(recalled.some((row) => row.content.includes("QUASAR-77")));
  store.close();
});

test("pinned sections and rolling summary survive history truncation", () => {
  const store = new Store({ dbPath: ":memory:" });
  store.setPinned("goal_primary", "Ship the Bridget planner");
  saveMemory(store, {
    kind: "preference",
    content: "Always answer in one short sentence",
  });
  store.createTask({
    taskId: "task_live",
    taskText: "sleep and compute",
    status: "running",
  });
  for (let i = 0; i < 12; i++) {
    store.addMessage(
      i % 2 === 0 ? "user" : "assistant",
      `message ${i} ${"x".repeat(400)}`,
    );
  }
  const context = buildContext({
    store,
    historyBudgetChars: 1200,
    maxMessages: 50,
  });
  assert.match(context.systemPrompt, /## Active Goals/);
  assert.match(context.systemPrompt, /Ship the Bridget planner/);
  assert.match(context.systemPrompt, /## User Preferences & Pinned Facts/);
  assert.match(context.systemPrompt, /Always answer in one short sentence/);
  assert.match(context.systemPrompt, /## Task Ledger Summary/);
  assert.match(context.systemPrompt, /task_live \[running\]/);
  assert.ok(context.droppedCount > 0);
  const summary = store.getPinned("conversation_summary");
  assert.ok(summary && summary.includes("message 0"));
  assert.match(context.systemPrompt, /## Conversation Summary/);
  assert.ok(context.messages.length > 0);
  store.close();
});

test("restart recovery marks dead-pid running tasks interrupted and requeues queued", () => {
  const dir = mkdtempSync(join(tmpdir(), "bridget-store-"));
  const dbPath = join(dir, "bridget.sqlite");
  try {
    const first = new Store({ dbPath });
    first.createTask({
      taskId: "task_running",
      taskText: "was running",
      status: "running",
    });
    first.updateTask("task_running", { pid: 424242 });
    first.createTask({
      taskId: "task_queued",
      taskText: "waiting",
      status: "queued",
    });
    first.close();

    const second = new Store({ dbPath });
    const recovery = second.recoverTasks({ isPidAlive: () => false });
    assert.deepEqual(recovery.interrupted, ["task_running"]);
    assert.equal(recovery.queued.length, 1);
    assert.equal(recovery.queued[0].task_id, "task_queued");
    assert.equal(second.getTask("task_running").status, "interrupted");
    assert.equal(second.getTask("task_queued").status, "queued");

    second.createTask({
      taskId: "task_alive",
      taskText: "alive",
      status: "running",
    });
    second.updateTask("task_alive", { pid: 515151 });
    const recovery2 = second.recoverTasks({
      isPidAlive: (pid) => pid === 515151,
    });
    assert.equal(recovery2.interrupted.includes("task_alive"), false);
    assert.equal(second.getTask("task_alive").status, "running");
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
