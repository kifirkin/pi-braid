/**
 * Task registry, concurrency semaphore and background completion delivery for
 * the `subagent` tool. All state lives inside the manager closure created per
 * extension registration; no module-level mutable state.
 */

import { formatWakeMessage } from "./protocol.js";
import type { HerdrExecutor } from "./herdr.js";
import type { WorkerHandle, SubagentRunnerDeps } from "./runner.js";
import { startWorkerProcess } from "./runner.js";
import type {
  InteractiveTaskRecord,
  SubagentStatus,
  WorkerRunOptions,
  WorkerRunResult,
} from "./types.js";

export interface ManagerDeps extends SubagentRunnerDeps {
  maxConcurrent?: number;
  slotWaitMs?: number;
  nextTaskId?: () => string;
  notifier?: (wakeText: string, result: WorkerRunResult) => void;
  spawnWorker?: (options: WorkerRunOptions, deps?: SubagentRunnerDeps) => WorkerHandle;
  execHerdr?: HerdrExecutor;
}

export interface TaskRecord {
  taskId: string;
  model: string;
  background: boolean;
  status: "queued" | SubagentStatus;
  result?: WorkerRunResult;
  handle?: WorkerHandle;
  done: Promise<WorkerRunResult>;
  resolveDone: (result: WorkerRunResult) => void;
  waiters: Array<(result: WorkerRunResult) => void>;
}

export interface AcquireResult {
  release: () => void;
}

export interface SubagentManager {
  maxConcurrent: number;
  execHerdr?: HerdrExecutor;
  getTask(taskId: string): TaskRecord | undefined;
  listTasks(): TaskRecord[];
  allocateTaskId(): string;
  registerInteractive(record: InteractiveTaskRecord): void;
  getInteractive(taskId: string): InteractiveTaskRecord | undefined;
  listInteractive(): InteractiveTaskRecord[];
  deleteInteractive(taskId: string): boolean;
  runForeground(
    options: WorkerRunOptions,
  ): Promise<{ kind: "busy"; active: number } | { kind: "done"; record: TaskRecord }>;
  startBackground(options: WorkerRunOptions): TaskRecord;
  waitForTask(record: TaskRecord, waitMs: number): Promise<TaskRecord>;
  shutdown(): void;
}

interface Waiter {
  grant: (slot: AcquireResult) => void;
  cancel: () => void;
  cancelled: boolean;
}

export function parseMaxConcurrency(raw: string | undefined): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 4;
  return Math.min(16, Math.max(1, Math.trunc(parsed)));
}

export function createSubagentManager(deps: ManagerDeps = {}): SubagentManager {
  const runnerDeps: SubagentRunnerDeps = {
    ...(deps.spawnImpl ? { spawnImpl: deps.spawnImpl } : {}),
    ...(deps.env ? { env: deps.env } : {}),
    ...(deps.platform ? { platform: deps.platform } : {}),
    ...(deps.resolveProviders ? { resolveProviders: deps.resolveProviders } : {}),
    ...(deps.resolvePi ? { resolvePi: deps.resolvePi } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  };
  const spawnWorker = deps.spawnWorker ?? startWorkerProcess;
  const maxConcurrent = deps.maxConcurrent ?? 4;
  const slotWaitMs = deps.slotWaitMs ?? 1000;
  let active = 0;
  let seq = 0;
  let closed = false;
  const tasks = new Map<string, TaskRecord>();
  const interactiveTasks = new Map<string, InteractiveTaskRecord>();
  const waiters: Waiter[] = [];

  const nextId = (): string => {
    if (deps.nextTaskId) return deps.nextTaskId();
    seq += 1;
    return `subagent-${seq}`;
  };

  const makeRelease = (): AcquireResult => {
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        active = Math.max(0, active - 1);
        while (waiters.length > 0) {
          const waiter = waiters.shift()!;
          if (waiter.cancelled) continue;
          active += 1;
          waiter.grant(makeRelease());
          return;
        }
      },
    };
  };

  const acquire = (waitMs: number): Promise<AcquireResult | null> => {
    if (closed) return Promise.resolve(null);
    if (active < maxConcurrent) {
      active += 1;
      return Promise.resolve(makeRelease());
    }
    if (waitMs <= 0) return Promise.resolve(null);
    return new Promise<AcquireResult | null>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter: Waiter = {
        cancelled: false,
        grant: (slot) => {
          if (timer) clearTimeout(timer);
          resolve(slot);
        },
        cancel: () => {
          if (waiter.cancelled) return;
          waiter.cancelled = true;
          if (timer) clearTimeout(timer);
          resolve(null);
        },
      };
      waiters.push(waiter);
      if (Number.isFinite(waitMs)) {
        timer = setTimeout(() => waiter.cancel(), waitMs);
      }
    });
  };

  const createRecord = (options: WorkerRunOptions, background: boolean): TaskRecord => {
    const taskId = options.taskId || nextId();
    let resolveDone!: (result: WorkerRunResult) => void;
    const done = new Promise<WorkerRunResult>((resolve) => {
      resolveDone = resolve;
    });
    const record: TaskRecord = {
      taskId,
      model: options.model,
      background,
      status: "queued",
      done,
      resolveDone,
      waiters: [],
    };
    tasks.set(taskId, record);
    return record;
  };

  const finishRecord = (record: TaskRecord, result: WorkerRunResult): void => {
    record.result = result;
    record.status = result.status;
    record.handle = undefined;
    record.resolveDone(result);
    for (const waiter of record.waiters.splice(0)) waiter(result);
    if (record.background && !closed && deps.notifier) {
      const wake = formatWakeMessage({
        taskId: record.taskId,
        status: result.status,
        model: result.model,
        durationMs: result.durationMs,
        summary: result.text,
      });
      deps.notifier(wake, result);
    }
  };

  const executeRecord = async (
    record: TaskRecord,
    options: WorkerRunOptions,
    signal?: AbortSignal,
  ): Promise<WorkerRunResult> => {
    if (closed) {
      const result: WorkerRunResult = {
        taskId: record.taskId,
        status: "error",
        model: options.model,
        exitCode: null,
        durationMs: 0,
        text: "subagent cancelled: session is shutting down",
        providersExtension: null,
        leanProvidersExtension: false,
        fullExtensions: options.fullExtensions,
      };
      finishRecord(record, result);
      return result;
    }
    record.status = "running";
    const handle = spawnWorker(
      { ...options, taskId: record.taskId, ...(signal ? { signal } : {}) },
      runnerDeps,
    );
    record.handle = handle;
    const result = await handle.promise;
    finishRecord(record, result);
    return result;
  };

  const runForeground: SubagentManager["runForeground"] = async (options) => {
    const slot = await acquire(slotWaitMs);
    if (!slot) return { kind: "busy", active };
    const record = createRecord(options, false);
    try {
      await executeRecord(record, options);
    } finally {
      slot.release();
    }
    return { kind: "done", record };
  };

  const startBackground: SubagentManager["startBackground"] = (options) => {
    const record = createRecord(options, true);
    void (async () => {
      const slot = await acquire(Number.POSITIVE_INFINITY);
      if (!slot) return;
      try {
        await executeRecord(record, options);
      } finally {
        slot.release();
      }
    })();
    return record;
  };

  const waitForTask: SubagentManager["waitForTask"] = (record, waitMs) => {
    if (record.status !== "queued" && record.status !== "running") {
      return Promise.resolve(record);
    }
    const bound = Math.min(Math.max(0, waitMs), 120_000);
    if (bound <= 0) return Promise.resolve(record);
    return new Promise<TaskRecord>((resolve) => {
      const timer = setTimeout(() => {
        const index = record.waiters.indexOf(onDone);
        if (index !== -1) record.waiters.splice(index, 1);
        resolve(record);
      }, bound);
      const onDone = (): void => {
        clearTimeout(timer);
        resolve(record);
      };
      record.waiters.push(onDone);
    });
  };

  const shutdown = (): void => {
    closed = true;
    for (const waiter of waiters.splice(0)) waiter.cancel();
    for (const record of tasks.values()) {
      record.handle?.kill();
      if (record.status === "queued") {
        const result: WorkerRunResult = {
          taskId: record.taskId,
          status: "error",
          model: record.model,
          exitCode: null,
          durationMs: 0,
          text: "subagent cancelled: session shutting down",
          providersExtension: null,
          leanProvidersExtension: false,
          fullExtensions: false,
        };
        finishRecord(record, result);
      }
    }
  };

  const manager: SubagentManager = {
    maxConcurrent,
    ...(deps.execHerdr ? { execHerdr: deps.execHerdr } : {}),
    getTask: (taskId) => tasks.get(taskId),
    listTasks: () => [...tasks.values()],
    allocateTaskId: () => nextId(),
    registerInteractive: (record) => {
      interactiveTasks.set(record.taskId, record);
    },
    getInteractive: (taskId) => interactiveTasks.get(taskId),
    listInteractive: () => [...interactiveTasks.values()],
    deleteInteractive: (taskId) => interactiveTasks.delete(taskId),
    runForeground,
    startBackground,
    waitForTask,
    shutdown,
  };
  return manager;
}
