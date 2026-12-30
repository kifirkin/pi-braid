/**
 * Codemode tool runner. Executes model-written JavaScript inside a worker
 * thread so a runaway script (synchronous loop or stray timers) can always be
 * terminated on the wall-clock budget. Tool calls are proxied back to this
 * thread where async implementations await normally.
 */
import { Worker } from "node:worker_threads";

const WORKER_URL = new URL("./codemode-sandbox-worker.mjs", import.meta.url);

export function codemodeToolDefinition() {
  return {
    name: "codemode",
    description:
      "Run JavaScript in the codemode sandbox. The script body is an async function; call tools via await tools.<name>(args) and return a short string. Tools: task_spawn({task, cwd?, model?, requestId?}), task_status({taskId}), task_list(), task_cancel({taskId}), bash({command, timeoutMs?}), memory_save({kind, content, tags?, salience?}), memory_recall({query, limit?}), preferences_get(), preferences_set({key, value}). Example: const r = await tools.task_spawn({ task: 'sleep 3 and compute 7*6' }); return `Spawned ${r.taskId} (${r.status})`;",
    parameters: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description: "JavaScript body of an async function",
        },
      },
      required: ["code"],
    },
  };
}

export function runCodemode({
  code,
  tools = {},
  timeoutMs = 10_000,
  callTimeoutMs = 8_000,
} = {}) {
  return new Promise((resolve) => {
    if (typeof code !== "string" || code.trim().length === 0) {
      resolve({
        ok: false,
        error: "codemode requires a non-empty code string",
        output: "",
      });
      return;
    }
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.removeAllListeners();
      worker.terminate().catch(() => {
        // The worker may already be gone; termination is best-effort cleanup.
      });
      resolve(value);
    };

    const worker = new Worker(WORKER_URL, {
      workerData: { code, toolNames: Object.keys(tools), timeoutMs },
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });

    const timer = setTimeout(() => {
      finish({
        ok: false,
        error: `codemode timed out after ${timeoutMs}ms`,
        output: "",
      });
    }, timeoutMs + 250);

    worker.on("message", async (msg) => {
      if (msg.type === "result") {
        finish({ ok: true, output: msg.output ?? "", logs: msg.logs ?? [] });
        return;
      }
      if (msg.type === "error") {
        finish({
          ok: false,
          error: msg.error ?? "codemode script error",
          output: "",
          logs: msg.logs ?? [],
        });
        return;
      }
      if (msg.type === "toolCall") {
        const fn = tools[msg.name];
        if (typeof fn !== "function") {
          worker.postMessage({
            type: "toolResult",
            id: msg.id,
            error: `unknown tool: ${msg.name}`,
          });
          return;
        }
        try {
          const result = await Promise.race([
            Promise.resolve(fn(msg.args ?? {})),
            new Promise((_, reject) =>
              setTimeout(
                () => reject(new Error(`tool ${msg.name} timed out`)),
                callTimeoutMs,
              ),
            ),
          ]);
          if (!settled)
            worker.postMessage({
              type: "toolResult",
              id: msg.id,
              result: result ?? null,
            });
        } catch (error) {
          if (!settled) {
            worker.postMessage({
              type: "toolResult",
              id: msg.id,
              error: String(error?.message ?? error),
            });
          }
        }
      }
    });

    worker.on("error", (error) => {
      finish({
        ok: false,
        error: `codemode worker error: ${error?.message ?? error}`,
        output: "",
      });
    });

    worker.on("exit", (code) => {
      if (!settled && code !== 0) {
        finish({
          ok: false,
          error: `codemode worker exited with code ${code}`,
          output: "",
        });
      }
    });
  });
}
