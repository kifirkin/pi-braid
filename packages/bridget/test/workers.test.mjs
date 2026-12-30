import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.mjs";
import { WorkerManager } from "../src/workers.mjs";

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

test("semaphore caps concurrency and starts queued tasks as slots free", async () => {
  const store = new Store({ dbPath: ":memory:" });
  const handles = [];
  const started = [];
  const manager = new WorkerManager({
    store,
    maxWorkers: 2,
    spawnTask: (task) => {
      const d = deferred();
      const handle = {
        pid: 1000 + handles.length,
        promise: d.promise,
        kill: () => d.resolve({ errorText: "killed" }),
      };
      handles.push({ task, d, handle });
      started.push(task.task_id);
      return handle;
    },
  });
  const ids = [];
  for (let i = 0; i < 4; i++)
    ids.push(manager.spawn({ task: `job ${i}` }).taskId);
  assert.equal(started.length, 2);
  assert.equal(store.getTask(ids[0]).status, "running");
  assert.equal(store.getTask(ids[1]).status, "running");
  assert.equal(store.getTask(ids[2]).status, "queued");
  assert.equal(store.getTask(ids[3]).status, "queued");

  handles[0].d.resolve({ resultText: "first done", exitCode: 0 });
  await flush();
  assert.equal(store.getTask(ids[0]).status, "completed");
  assert.equal(store.getTask(ids[2]).status, "running");
  assert.equal(started.length, 3);
  assert.equal(store.getTask(ids[3]).status, "queued");

  handles[1].d.resolve({ errorText: "boom", exitCode: 1 });
  await flush();
  assert.equal(store.getTask(ids[1]).status, "failed");
  assert.equal(store.getTask(ids[3]).status, "running");

  handles[2].d.resolve({ resultText: "third", exitCode: 0 });
  handles[3].d.resolve({ resultText: "fourth", exitCode: 0 });
  await flush();
  await flush();
  assert.equal(store.getTask(ids[2]).status, "completed");
  assert.equal(store.getTask(ids[3]).status, "completed");
  store.close();
});

test("completion callback receives result and completion event fires", async () => {
  const store = new Store({ dbPath: ":memory:" });
  const completed = [];
  const events = [];
  const manager = new WorkerManager({
    store,
    maxWorkers: 1,
    spawnTask: () => ({
      pid: 22,
      promise: Promise.resolve({ resultText: "391", exitCode: 0 }),
      kill: () => {},
    }),
    onCompleted: (row) => completed.push(row),
    onEvent: (type, payload) => events.push({ type, payload }),
  });
  const { taskId } = manager.spawn({ task: "compute 17*23" });
  await flush();
  await flush();
  assert.equal(completed.length, 1);
  assert.equal(completed[0].status, "completed");
  assert.equal(completed[0].result_text, "391");
  assert.ok(
    events.some(
      (e) => e.type === "task_completed" && e.payload.taskId === taskId,
    ),
  );
  store.close();
});

test("requestId deduplicates spawns and cancel kills a running worker", async () => {
  const store = new Store({ dbPath: ":memory:" });
  let spawned = 0;
  let killed = 0;
  const d = deferred();
  const manager = new WorkerManager({
    store,
    maxWorkers: 2,
    spawnTask: () => {
      spawned++;
      return {
        pid: 33,
        promise: d.promise,
        kill: () => {
          killed++;
          d.resolve({ errorText: "killed" });
        },
      };
    },
  });
  const first = manager.spawn({ task: "job", requestId: "req-abc" });
  const second = manager.spawn({ task: "job", requestId: "req-abc" });
  assert.equal(first.taskId, second.taskId);
  assert.equal(second.deduplicated, true);
  assert.equal(spawned, 1);
  assert.equal(store.listTasks().length, 1);

  const cancel = manager.cancel(first.taskId);
  assert.equal(cancel.ok, true);
  await flush();
  await flush();
  assert.ok(killed >= 1);
  assert.equal(store.getTask(first.taskId).status, "cancelled");

  const queued = (() => {
    const blocker = deferred();
    const m = new WorkerManager({
      store: new Store({ dbPath: ":memory:" }),
      maxWorkers: 1,
      spawnTask: (task) =>
        task.task_text === "block"
          ? {
              pid: 44,
              promise: blocker.promise,
              kill: () => blocker.resolve({ errorText: "killed" }),
            }
          : { pid: 45, promise: new Promise(() => {}), kill: () => {} },
    });
    m.spawn({ task: "block" });
    const second = m.spawn({ task: "queued job" });
    const result = m.cancel(second.taskId);
    assert.equal(result.status, "cancelled");
    return m;
  })();
  assert.ok(queued);
  store.close();
});
