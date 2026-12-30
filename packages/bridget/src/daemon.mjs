/**
 * Resident Bridget daemon lifecycle: single-instance lock, durable store,
 * worker recovery, HTTP/SSE server and graceful shutdown.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Store, defaultIsPidAlive } from "./store.mjs";
import { EventBus } from "./events.mjs";
import { WorkerManager } from "./workers.mjs";
import { createTools } from "./tools.mjs";
import { Planner } from "./planner.mjs";
import { createPiAiClient, resolveCommandCodeKey } from "./model.mjs";
import { createServer } from "./server.mjs";

export const DEFAULT_PORT = 8793;
export const DEFAULT_MODEL = "commandcode/deepseek/deepseek-v4.1-flash";

export function resolveHome({ home = null, env = process.env } = {}) {
  if (home) return home;
  if (env.BRIDGET_HOME) return env.BRIDGET_HOME;
  return join(homedir(), ".pi", "agent", "braid", "bridget");
}

export function readLock(home) {
  const lockPath = join(home, "daemon.lock");
  if (!existsSync(lockPath)) return null;
  try {
    return JSON.parse(readFileSync(lockPath, "utf8"));
  } catch {
    return null;
  }
}

function acquireLock(home, { isPidAlive = defaultIsPidAlive } = {}) {
  mkdirSync(home, { recursive: true });
  const lockPath = join(home, "daemon.lock");
  const existing = readLock(home);
  if (
    existing &&
    Number.isInteger(existing.pid) &&
    existing.pid !== process.pid &&
    isPidAlive(existing.pid)
  ) {
    throw new Error(
      `bridget daemon already running (pid ${existing.pid}, port ${existing.port})`,
    );
  }
  writeFileSync(
    lockPath,
    JSON.stringify(
      { pid: process.pid, port: null, startedAt: Date.now() },
      null,
      2,
    ),
  );
  return lockPath;
}

function writeLock(lockPath, data) {
  writeFileSync(lockPath, JSON.stringify(data, null, 2));
}

export async function startDaemon(options = {}) {
  const env = options.env || process.env;
  const home = resolveHome({ home: options.home, env });
  const port = Number(options.port ?? env.BRIDGET_PORT ?? DEFAULT_PORT);
  const model = options.model || env.BRIDGET_MODEL || DEFAULT_MODEL;
  const maxWorkers = Number(options.maxWorkers ?? env.BRIDGET_MAX_WORKERS ?? 3);
  const dbPath = options.dbPath || join(home, "bridget.sqlite");
  const lockPath = acquireLock(home);

  let store;
  let serverHandle;
  let planner;
  let workerManager;
  let stopped = false;
  const events = new EventBus();

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    planner?.stop();
    workerManager?.shutdown();
    try {
      await serverHandle?.close();
    } catch {
      // Server may already be closed by a concurrent stop call.
    }
    try {
      store?.close();
    } catch {
      // Closing an already-closed store is harmless during shutdown.
    }
    try {
      rmSync(lockPath, { force: true });
    } catch {
      // Lock cleanup is best effort after a failed shutdown.
    }
    if (options.handleSignals) {
      process.removeListener("SIGTERM", onSignal);
      process.removeListener("SIGINT", onSignal);
    }
  };

  const onSignal = () => {
    stop().finally(() => process.exit(0));
  };

  try {
    store = new Store({ dbPath });
    const client =
      options.client ||
      createPiAiClient({
        modelRef: model,
        apiKey: options.apiKey || resolveCommandCodeKey(env),
        sessionId: `bridget-${createHash("sha1").update(dbPath).digest("hex").slice(0, 16)}`,
        maxTokens: Number(options.maxTokens ?? 2048),
        thinkingLevel: options.thinkingLevel || "off",
      });
    workerManager = new WorkerManager({
      store,
      maxWorkers,
      spawnTask: options.spawnTask,
      now: options.now,
      onEvent: (type, payload) => events.emit(type, payload),
      onCompleted: (row) => planner?.notifyTaskCompleted(row),
    });
    const tools = createTools({ store, workerManager });
    planner = new Planner({
      store,
      client,
      tools,
      events,
      historyBudgetChars: Number(options.historyBudgetChars ?? 24_000),
      maxTurns: Number(options.maxTurns ?? 6),
      codemodeTimeoutMs: Number(options.codemodeTimeoutMs ?? 10_000),
    });

    const recovery = store.recoverTasks({
      isPidAlive: options.isPidAlive || defaultIsPidAlive,
    });
    for (const taskId of recovery.interrupted) {
      events.emit("task_failed", {
        taskId,
        status: "interrupted",
        error: "daemon restarted while task was running",
      });
    }
    workerManager.resumeQueued();

    serverHandle = createServer({
      planner,
      workerManager,
      store,
      events,
      meta: {
        model,
        onStop: () => {
          stop().finally(() => {
            if (options.exitOnStop) process.exit(0);
          });
        },
      },
    });
    await new Promise((resolve, reject) => {
      serverHandle.server.once("error", reject);
      serverHandle.server.listen(port, "127.0.0.1", resolve);
    });
    const actualPort = serverHandle.server.address().port;
    const lockData = {
      pid: process.pid,
      port: actualPort,
      dbPath,
      model,
      startedAt: Date.now(),
    };
    writeLock(lockPath, lockData);
    if (options.handleSignals) {
      process.on("SIGTERM", onSignal);
      process.on("SIGINT", onSignal);
    }
    return {
      home,
      dbPath,
      lockPath,
      port: actualPort,
      model,
      server: serverHandle.server,
      store,
      planner,
      workerManager,
      events,
      stop,
      lockData,
    };
  } catch (error) {
    try {
      await serverHandle?.close();
    } catch {
      // Ignore cleanup errors while propagating the startup failure.
    }
    try {
      store?.close();
    } catch {
      // Ignore secondary close errors.
    }
    try {
      rmSync(lockPath, { force: true });
    } catch {
      // Ignore lock removal failure.
    }
    throw error;
  }
}
