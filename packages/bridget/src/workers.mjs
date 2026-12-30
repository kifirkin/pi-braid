/**
 * Fire-and-forget worker runner. Spawns a lean headless pi subprocess per task
 * behind a bounded concurrency semaphore; excess tasks stay queued in SQLite
 * and start automatically as slots free. Task state is durable across daemon
 * restarts.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULT_WORKER_MODEL = "commandcode/deepseek/deepseek-v4.1-flash";
const DEFAULT_WORKER_TOOLS = "read,bash,edit,write,grep,find,ls";

export function resolveProvidersExtensionPath({ env = process.env } = {}) {
  if (env.BRIDGET_PROVIDERS_EXTENSION) return env.BRIDGET_PROVIDERS_EXTENSION;
  const agentDir = env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  const candidates = [
    join(agentDir, "npm", "node_modules", "pi-braid-providers", "index.ts"),
    join(
      homedir(),
      ".pi",
      "agent",
      "npm",
      "node_modules",
      "pi-braid-providers",
      "index.ts",
    ),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

export function buildWorkerArgs({ task, model, providersPath }) {
  const args = [
    "-p",
    "--no-session",
    "--no-skills",
    "--model",
    model,
    "--thinking",
    "low",
    "--tools",
    DEFAULT_WORKER_TOOLS,
    "--mode",
    "json",
  ];
  if (providersPath) args.push("--no-extensions", "-e", providersPath);
  args.push(task.task_text);
  return args;
}

/**
 * Real worker spawn: one headless pi process, NDJSON progress parsed
 * incrementally, output bounded, timeout kills the whole process group.
 */
export function spawnPiWorker(
  task,
  { timeoutMs = 600_000, onProgress = () => {} } = {},
) {
  const model = task.model || DEFAULT_WORKER_MODEL;
  const providersPath = resolveProvidersExtensionPath();
  const piBin = process.env.BRIDGET_PI_BIN || "pi";
  const args = buildWorkerArgs({ task, model, providersPath });
  const child = spawn(piBin, args, {
    cwd: task.cwd || process.cwd(),
    env: { ...process.env, BRAID_SESSION_ROLE: "worker" },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let lastAssistantText = "";
  let lastError = "";
  let stderrTail = "";
  let stdoutBuffer = "";
  let timedOut = false;
  let lastProgressAt = 0;

  const progress = (text) => {
    const now = Date.now();
    if (now - lastProgressAt < 500) return;
    lastProgressAt = now;
    try {
      onProgress(text);
    } catch {
      // Progress listeners are advisory and must never break the worker.
    }
  };

  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (event.type === "message_end" && event.message?.role === "assistant") {
      const blocks = Array.isArray(event.message.content)
        ? event.message.content
        : [];
      const text = blocks
        .filter((block) => block?.type === "text")
        .map((block) => block.text)
        .join("");
      if (text.trim()) lastAssistantText = text.trim();
      if (event.message.stopReason === "error") {
        lastError = event.message.errorMessage || "assistant error";
      }
    } else if (event.type === "tool_execution_start") {
      progress(`running ${event.toolName ?? "tool"}`);
    } else if (event.type === "tool_execution_end") {
      progress(
        `${event.isError ? "failed" : "finished"} ${event.toolName ?? "tool"}`,
      );
    }
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk;
    let newline = stdoutBuffer.indexOf("\n");
    while (newline !== -1) {
      handleLine(stdoutBuffer.slice(0, newline).replace(/\r$/, ""));
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      newline = stdoutBuffer.indexOf("\n");
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk).slice(-8000);
  });

  const kill = () => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // The process already exited; nothing left to terminate.
      }
    }
  };

  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, timeoutMs);

  const promise = new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    child.on("error", (error) => {
      finish({
        resultText: lastAssistantText,
        errorText: `worker spawn failed: ${error.message}`,
        exitCode: 1,
      });
    });
    child.on("close", (code, signal) => {
      if (stdoutBuffer.trim()) handleLine(stdoutBuffer);
      let errorText = "";
      if (timedOut) errorText = `worker timed out after ${timeoutMs}ms`;
      else if (lastError) errorText = lastError;
      else if (code !== 0 && code !== null && !lastAssistantText)
        errorText = stderrTail.slice(-2000) || `exit code ${code}`;
      finish({
        resultText: lastAssistantText,
        errorText,
        exitCode: code ?? (signal ? 1 : 0),
        usage: null,
      });
    });
  });

  return { pid: child.pid, promise, kill };
}

export function defaultSpawnTask(task, hooks = {}) {
  return spawnPiWorker(task, hooks);
}

export class WorkerManager {
  constructor({
    store,
    maxWorkers = 3,
    spawnTask = defaultSpawnTask,
    onCompleted = () => {},
    onEvent = () => {},
    now = () => Date.now(),
  }) {
    this.store = store;
    this.maxWorkers = Math.max(1, Number(maxWorkers) || 3);
    this.spawnTask = spawnTask;
    this.onCompleted = onCompleted;
    this.onEvent = onEvent;
    this.now = now;
    this.running = new Map();
    this.cancelled = new Set();
  }

  spawn({ task, cwd = null, model = null, requestId = null } = {}) {
    const taskText = String(task ?? "").trim();
    if (!taskText)
      throw new Error("task_spawn requires a non-empty task string");
    if (requestId) {
      const existing = this.store.findTaskByRequestId(requestId);
      if (existing) {
        return {
          taskId: existing.task_id,
          status: existing.status,
          deduplicated: true,
        };
      }
    }
    const taskId = `task_${randomUUID().slice(0, 8)}`;
    this.store.createTask({
      taskId,
      requestId,
      taskText,
      cwd,
      model,
      status: "queued",
    });
    this.onEvent("task_spawned", { taskId, status: "queued", task: taskText });
    this.pump();
    const row = this.store.getTask(taskId);
    return { taskId, status: row.status };
  }

  /** Start any queued tasks left by a previous process. */
  resumeQueued() {
    this.pump();
  }

  pump() {
    if (this.running.size >= this.maxWorkers) return;
    const queued = this.store
      .listTasks({ status: "queued", limit: 200 })
      .sort((a, b) => a.created_at - b.created_at);
    for (const row of queued) {
      if (this.running.size >= this.maxWorkers) break;
      if (this.running.has(row.task_id)) continue;
      this.start(row);
    }
  }

  start(task) {
    this.store.updateTask(task.task_id, {
      status: "running",
      started_at: this.now(),
    });
    let handle;
    try {
      handle = this.spawnTask(task, {
        onProgress: (text) =>
          this.onEvent("task_progress", { taskId: task.task_id, text }),
      });
    } catch (error) {
      this.finalize(task.task_id, {
        status: "failed",
        errorText: String(error?.message ?? error),
      });
      return;
    }
    this.running.set(task.task_id, handle);
    if (handle.pid) this.store.updateTask(task.task_id, { pid: handle.pid });
    this.onEvent("task_progress", { taskId: task.task_id, text: "started" });
    Promise.resolve(handle.promise)
      .then((result) => {
        if (this.cancelled.has(task.task_id)) {
          this.finalize(task.task_id, {
            status: "cancelled",
            resultText: result?.resultText || "",
            errorText: result?.errorText || "cancelled by request",
          });
        } else if (result?.errorText) {
          this.finalize(task.task_id, {
            status: "failed",
            resultText: result?.resultText || "",
            errorText: result.errorText,
          });
        } else {
          this.finalize(task.task_id, {
            status: "completed",
            resultText: result?.resultText || "",
            errorText: "",
          });
        }
      })
      .catch((error) => {
        this.finalize(task.task_id, {
          status: "failed",
          errorText: String(error?.message ?? error),
        });
      });
  }

  finalize(taskId, { status, resultText = "", errorText = "" }) {
    this.running.delete(taskId);
    this.cancelled.delete(taskId);
    const row = this.store.updateTask(taskId, {
      status,
      result_text: resultText || null,
      error_text: errorText || null,
      ended_at: this.now(),
    });
    this.onEvent(status === "completed" ? "task_completed" : "task_failed", {
      taskId,
      status,
      result: resultText,
      error: errorText,
    });
    try {
      this.onCompleted(row);
    } catch {
      // Completion notification listeners are best effort; the durable task
      // row is already committed and remains the source of truth.
    }
    this.pump();
  }

  cancel(taskId) {
    const row = this.store.getTask(taskId);
    if (!row) return { ok: false, error: "task not found" };
    if (row.status === "queued") {
      const updated = this.store.updateTask(taskId, {
        status: "cancelled",
        error_text: "cancelled before start",
        ended_at: this.now(),
      });
      this.onEvent("task_failed", {
        taskId,
        status: "cancelled",
        error: "cancelled before start",
      });
      return { ok: true, status: updated.status };
    }
    if (row.status === "running") {
      this.cancelled.add(taskId);
      const handle = this.running.get(taskId);
      try {
        handle?.kill?.();
      } catch {
        // Process may have exited between the status read and the kill call.
      }
      return { ok: true, status: "cancelling" };
    }
    return {
      ok: false,
      status: row.status,
      error: `task is already ${row.status}`,
    };
  }

  shutdown() {
    for (const [taskId, handle] of this.running) {
      try {
        handle?.kill?.();
      } catch {
        // Shutdown is best effort; dead processes need no further action.
      }
      this.store.updateTask(taskId, {
        status: "interrupted",
        error_text: "daemon stopped while task was running",
        ended_at: this.now(),
      });
    }
    this.running.clear();
  }

  activeCount() {
    return this.running.size;
  }
}
