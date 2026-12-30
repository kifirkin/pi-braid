/**
 * Tools callable from inside codemode scripts. Every tool is async and returns
 * plain JSON-serializable values so the worker-thread sandbox can receive them.
 */
import { spawn } from "node:child_process";
import { capturePreferences, recallMemories, saveMemory } from "./memory.mjs";

const OUTPUT_LIMIT = 100_000;

export function runBash({ command, timeoutMs = 30_000, cwd = null } = {}) {
  return new Promise((resolve) => {
    if (!command || typeof command !== "string") {
      resolve({
        exitCode: 1,
        output: "bash requires a command string",
        truncated: false,
      });
      return;
    }
    const child = spawn("/bin/bash", ["-lc", command], {
      cwd: cwd || process.cwd(),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let truncated = false;
    let timedOut = false;
    const append = (chunk) => {
      output += chunk;
      if (output.length > OUTPUT_LIMIT) {
        output = output.slice(output.length - OUTPUT_LIMIT);
        truncated = true;
      }
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const kill = () => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }
    };
    const timer = setTimeout(
      () => {
        timedOut = true;
        kill();
      },
      Math.max(100, Number(timeoutMs) || 30_000),
    );
    const finish = (exitCode) => {
      clearTimeout(timer);
      resolve({ exitCode, output, truncated, timedOut });
    };
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({
        exitCode: 1,
        output: String(error.message),
        truncated: false,
        timedOut,
      });
    });
    child.on("close", (code) => finish(timedOut ? -1 : (code ?? -1)));
  });
}

export function createTools({
  store,
  workerManager,
  bashRunner = runBash,
  cwd = null,
}) {
  return {
    bash: async (args = {}) => bashRunner({ ...args, cwd: args.cwd || cwd }),
    task_spawn: async (args = {}) =>
      workerManager.spawn({
        task: args.task,
        cwd: args.cwd || cwd,
        model: args.model || null,
        requestId: args.requestId || null,
      }),
    task_status: async ({ taskId } = {}) => {
      if (!taskId) return { tasks: store.listTasks({ limit: 12 }) };
      const row = store.getTask(taskId);
      if (!row) return { error: "task not found", taskId };
      return {
        taskId: row.task_id,
        status: row.status,
        task: row.task_text,
        resultTail: row.result_text ? row.result_text.slice(-600) : "",
        error: row.error_text || "",
        createdAt: row.created_at,
        startedAt: row.started_at,
        endedAt: row.ended_at,
      };
    },
    task_list: async ({ status = null, limit = 20 } = {}) => ({
      tasks: store.listTasks({ status, limit }).map((row) => ({
        taskId: row.task_id,
        status: row.status,
        task: row.task_text,
        resultTail: row.result_text ? row.result_text.slice(-200) : "",
      })),
    }),
    task_cancel: async ({ taskId } = {}) => workerManager.cancel(taskId),
    memory_save: async (args = {}) => saveMemory(store, args),
    memory_recall: async ({ query = "", limit = 8, kind = null } = {}) => ({
      memories: recallMemories(store, { query, limit, kind }),
    }),
    preferences_get: async () => ({
      pinned: Object.fromEntries(
        store
          .allPinned()
          .filter((row) => row.key !== "conversation_summary")
          .map((row) => [row.key, row.value]),
      ),
      preferences: store
        .listMemories({ kind: "preference", limit: 20 })
        .map((row) => row.content),
    }),
    preferences_set: async ({ key, value } = {}) => {
      if (!key) return { ok: false, error: "preferences_set requires a key" };
      store.setPinned(String(key), String(value ?? ""));
      return { ok: true, key: String(key) };
    },
    _capturePreferences: (text) => capturePreferences(store, text),
  };
}
