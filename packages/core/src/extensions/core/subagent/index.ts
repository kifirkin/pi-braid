/**
 * Subagent extension - registers the born-visible `subagent` tool for one-call
 * isolated task execution plus `subagent_control` for visible Herdr panes, and
 * owns the process-wide runtime that survives a session reload. Reload keeps
 * live children and task records, queues wakes that finish during the reload
 * gap, and delivers them once to the new pi handle. Every other shutdown reason
 * tears the headless runtime down; interactive panes are visible human
 * terminals and are never closed automatically on shutdown.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../lib/core/logger.js";
import { SESSION_SHUTDOWN, SESSION_START } from "../../../lib/core/event-names.js";
import { sendTrackedMessage } from "../../../lib/utils/injection-tracker.js";
import { BRAID_INJECTED, BRAID_SOURCE } from "../../../lib/constants/injection-details.js";
import { createSubagentManager, parseMaxConcurrency } from "./manager.js";
import type { SubagentManager } from "./manager.js";
import { createSubagentTool } from "./tool.js";
import { createSubagentControlTool } from "./control.js";
import type { WorkerRunResult } from "./types.js";

const log = createLogger("subagent");

const RUNTIME_SLOT = Symbol.for("pi-braid/subagent-runtime/v1");
const MAX_PENDING_WAKES = 64;

interface PendingWake {
  wakeText: string;
  result: WorkerRunResult;
}

interface SubagentRuntime {
  manager: SubagentManager;
  piRef: { current: ExtensionAPI | null };
  active: boolean;
  reloading: boolean;
  generation: number;
  pendingWakes: PendingWake[];
}

type GlobalWithRuntime = { [key: symbol]: SubagentRuntime | undefined };

function globalStore(): GlobalWithRuntime {
  return globalThis as unknown as GlobalWithRuntime;
}

function deliverWake(pi: ExtensionAPI | null, wakeText: string, result: WorkerRunResult): void {
  if (!pi) {
    log.warn("[subagent] completion wake not delivered: no live pi handle bound");
    return;
  }
  try {
    sendTrackedMessage(
      pi,
      {
        customType: "subagent-done",
        content: [{ type: "text" as const, text: wakeText }],
        display: true,
        details: {
          [BRAID_INJECTED]: true,
          [BRAID_SOURCE]: "subagent/done",
          taskId: result.taskId,
          status: result.status,
          model: result.model,
          durationMs: result.durationMs,
        },
      },
      { triggerTurn: true },
      { type: "heartbeat", source: "subagent/done" },
      { bypassFloodCap: true },
    );
  } catch (err) {
    log.warn(`[subagent] completion wake delivery failed: ${String(err)}`);
  }
}

function enqueuePendingWake(
  runtime: SubagentRuntime,
  wakeText: string,
  result: WorkerRunResult,
): void {
  if (runtime.pendingWakes.length >= MAX_PENDING_WAKES) {
    const dropped = runtime.pendingWakes.shift();
    log.warn(
      `[subagent] pending wake queue full (${MAX_PENDING_WAKES}); dropped completion for ${dropped?.result.taskId ?? "unknown"}`,
    );
  }
  runtime.pendingWakes.push({ wakeText, result });
}

function handleWake(runtime: SubagentRuntime, wakeText: string, result: WorkerRunResult): void {
  if (runtime.reloading) {
    enqueuePendingWake(runtime, wakeText, result);
    return;
  }
  if (!runtime.active) return;
  deliverWake(runtime.piRef.current, wakeText, result);
}

function createRuntime(): SubagentRuntime {
  const runtime: SubagentRuntime = {
    manager: undefined as unknown as SubagentManager,
    piRef: { current: null },
    active: true,
    reloading: false,
    generation: 0,
    pendingWakes: [],
  };
  runtime.manager = createSubagentManager({
    maxConcurrent: parseMaxConcurrency(process.env.BRAID_SUBAGENT_MAX_CONCURRENCY),
    notifier: (wakeText, result) => handleWake(runtime, wakeText, result),
  });
  return runtime;
}

function getOrCreateRuntime(): SubagentRuntime {
  const store = globalStore();
  const existing = store[RUNTIME_SLOT];
  if (existing) return existing;
  const runtime = createRuntime();
  store[RUNTIME_SLOT] = runtime;
  return runtime;
}

function clearRuntime(runtime: SubagentRuntime): void {
  const store = globalStore();
  if (store[RUNTIME_SLOT] === runtime) delete store[RUNTIME_SLOT];
}

function drainPendingWakes(runtime: SubagentRuntime, pi: ExtensionAPI): void {
  if (runtime.pendingWakes.length === 0) return;
  const pending = runtime.pendingWakes.splice(0);
  for (const wake of pending) deliverWake(pi, wake.wakeText, wake.result);
}

export default function subagentExtension(pi: ExtensionAPI): void {
  const runtime = getOrCreateRuntime();
  const myGen = ++runtime.generation;
  runtime.active = true;
  runtime.piRef.current = pi;

  pi.registerTool(createSubagentTool({ manager: runtime.manager }));
  pi.registerTool(createSubagentControlTool({ manager: runtime.manager }));
  log.info("[subagent] registered subagent and subagent_control tools");

  pi.on(SESSION_START, () => {
    if (runtime.generation !== myGen) return;
    runtime.piRef.current = pi;
    runtime.reloading = false;
    drainPendingWakes(runtime, pi);
  });

  pi.on(SESSION_SHUTDOWN, (event) => {
    if (runtime.generation !== myGen) return;
    const reason = (event as { reason?: string } | undefined)?.reason;
    if (reason === "reload") {
      // Keep the manager, task records, live children and their pipes intact.
      // Wakes that land before the new factory binds are queued for the new pi.
      runtime.reloading = true;
      return;
    }
    runtime.reloading = false;
    runtime.active = false;
    // Only headless children are torn down here; interactive Herdr panes are
    // visible terminals and are left running for the human to inspect.
    runtime.manager.shutdown();
    runtime.pendingWakes.length = 0;
    runtime.piRef.current = null;
    clearRuntime(runtime);
  });
}

export { createSubagentManager, parseMaxConcurrency } from "./manager.js";
export { createSubagentTool, subagentParameters } from "./tool.js";
export { createSubagentControlTool, subagentControlParameters } from "./control.js";
export {
  buildPiArgs,
  buildInteractivePiArgs,
  resolveProvidersExtension,
  resolvePiExecutable,
} from "./runner.js";
