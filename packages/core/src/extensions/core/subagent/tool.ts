/**
 * The `subagent` tool definition: one-call isolated subagent execution
 * (foreground or background) plus task_id query/wait.
 */

import { statSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Static } from "typebox";
import type { SubagentManager, TaskRecord } from "./manager.js";
import { isHerdrNotFoundError } from "./herdr.js";
import type { HerdrExecutor } from "./herdr.js";
import {
  agentState,
  getAgentInfo,
  readAgentExcerpt,
  resolveHerdrExecutor,
  spawnInteractiveTask,
} from "./interactive.js";
import {
  DEFAULT_MODEL,
  DEFAULT_THINKING,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TOOLS,
  MAX_TIMEOUT_MS,
} from "./protocol.js";
import type {
  InteractiveLayout,
  SubagentParams,
  SubagentToolDetails,
  WorkerRunResult,
} from "./types.js";

const modelParam = Type.Optional(
  Type.String({
    description: `Model id for the subagent. Default BRAID_SUBAGENT_MODEL or ${DEFAULT_MODEL}.`,
  }),
);

export const subagentParameters = Type.Object({
  task: Type.Optional(
    Type.String({
      description:
        "Self-contained task statement; the subagent starts with zero parent context. Required when starting a new task.",
    }),
  ),
  task_id: Type.Optional(
    Type.String({
      description: "Query or wait on an existing task started earlier in this process.",
    }),
  ),
  model: modelParam,
  cwd: Type.Optional(
    Type.String({
      description: "Working directory for the subagent; defaults to the caller cwd. Must exist.",
    }),
  ),
  tools: Type.Optional(
    Type.String({
      description: `Comma-separated tool allowlist passed to the subagent (default ${DEFAULT_TOOLS}).`,
    }),
  ),
  thinking: Type.Optional(
    Type.Union(
      [Type.Literal("off"), Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")],
      {
        description: `Subagent thinking level (default ${DEFAULT_THINKING}).`,
      },
    ),
  ),
  background: Type.Optional(
    Type.Boolean({
      description:
        "Return taskId immediately and deliver a compact completion wake message; default false.",
    }),
  ),
  wait_ms: Type.Optional(
    Type.Integer({
      minimum: 0,
      maximum: 120_000,
      description:
        "When task_id is still running, wait up to min(wait_ms, 120000) ms before returning status.",
    }),
  ),
  timeout_ms: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_TIMEOUT_MS,
      description: `Subagent process lifetime cap in ms (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}).`,
    }),
  ),
  full_extensions: Type.Optional(
    Type.Boolean({
      description:
        "Load the full Braid extension set in the subagent instead of the lean providers-only runner; default false.",
    }),
  ),
  interactive: Type.Optional(
    Type.Boolean({
      description:
        "Spawn a visible interactive pi TUI agent in a Herdr pane instead of the headless runner; requires a Herdr session; default false.",
    }),
  ),
  layout: Type.Optional(
    Type.Union([Type.Literal("right"), Type.Literal("down"), Type.Literal("tab")], {
      description:
        "Herdr pane placement for interactive mode: right/down split the caller pane or tab creates a new tab; default right.",
    }),
  ),
  focus: Type.Optional(
    Type.Boolean({
      description: "Focus the new Herdr pane/tab in interactive mode; default false (--no-focus).",
    }),
  ),
  name: Type.Optional(
    Type.String({
      pattern: "^[a-z][a-z0-9_-]{0,31}$",
      description:
        "Optional Herdr agent name for interactive mode; defaults to a sanitized unique name derived from task_id.",
    }),
  ),
  wait: Type.Optional(
    Type.Boolean({
      description:
        "Interactive mode only: wait for the initial task prompt to settle (--wait); default false (return after submission).",
    }),
  ),
});

export interface SubagentToolOptions {
  manager: SubagentManager;
  env?: NodeJS.ProcessEnv;
  execHerdr?: HerdrExecutor;
  resolveProviders?: (env: NodeJS.ProcessEnv, home: string) => string | null;
  now?: () => number;
}

function textResult(
  text: string,
  details: SubagentToolDetails,
  isError = false,
): {
  content: Array<{ type: "text"; text: string }>;
  details: SubagentToolDetails;
  isError: boolean;
} {
  return { content: [{ type: "text", text }], details, isError };
}

function detailsForResult(result: WorkerRunResult): SubagentToolDetails {
  return {
    taskId: result.taskId,
    status: result.status,
    model: result.model,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    ...(result.inputTokens !== undefined ? { inputTokens: result.inputTokens } : {}),
    ...(result.outputTokens !== undefined ? { outputTokens: result.outputTokens } : {}),
    ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
    leanProvidersExtension: result.leanProvidersExtension,
    fullExtensions: result.fullExtensions,
  };
}

function resultFromRecord(record: TaskRecord): WorkerRunResult {
  if (record.result) return record.result;
  return {
    taskId: record.taskId,
    status: "error",
    model: record.model,
    exitCode: null,
    durationMs: 0,
    text: "subagent task has no result",
    providersExtension: null,
    leanProvidersExtension: false,
    fullExtensions: false,
  };
}

function cwdIsDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function createSubagentTool(
  options: SubagentToolOptions,
): ToolDefinition<typeof subagentParameters, SubagentToolDetails> {
  const env = options.env ?? process.env;
  const manager = options.manager;

  return {
    name: "subagent",
    label: "Subagent",
    description:
      "Run a self-contained task in an isolated subagent context and return only its concise result. The subagent gets its own context window and a cheap model, so bulk reading, multi-file searches, review and separable implementation stay out of your context. Pass task for a new subagent, or task_id to query or wait on an earlier background task. The default runner is lean headless pi with the providers extension and model commandcode/deepseek/deepseek-v4.1-flash. Set background:true to get a taskId immediately and receive a compact completion wake message. Set interactive:true to start a visible interactive pi TUI in a Herdr pane and control it with subagent_control.",
    parameters: subagentParameters,
    async execute(
      _toolCallId: string,
      params: SubagentParams,
      signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: ExtensionToolContext,
    ) {
      const taskId = params.task_id?.trim();
      if (taskId) {
        const interactive = manager.getInteractive(taskId);
        if (interactive) {
          const exec = resolveHerdrExecutor(manager, options.execHerdr);
          let state = interactive.lastKnownState ?? "unknown";
          let unavailable = false;
          let unavailableReason = "";
          try {
            const info = await getAgentInfo(exec, env, interactive.name, signal);
            if (info) {
              state = agentState(info);
              interactive.lastKnownState = state;
            }
          } catch (err) {
            if (isHerdrNotFoundError(err)) {
              interactive.status = "closed";
              interactive.lastKnownState = "closed";
              state = "closed";
              unavailable = true;
              unavailableReason = err instanceof Error ? err.message : String(err);
            }
          }
          let excerpt = "";
          if (!unavailable) {
            try {
              const read = await readAgentExcerpt(exec, env, interactive.name, 20, signal);
              excerpt = read.text.trim();
            } catch (err) {
              if (isHerdrNotFoundError(err)) {
                unavailable = true;
                unavailableReason = err instanceof Error ? err.message : String(err);
              }
            }
          }
          const lines = [
            `interactive subagent ${interactive.taskId}`,
            `name=${interactive.name}`,
            `pane=${interactive.paneId}`,
            `state=${state}`,
            `model=${interactive.model}`,
            `cwd=${interactive.cwd}`,
          ];
          if (unavailable) {
            lines.push(`pane unavailable: ${unavailableReason}`);
          } else if (excerpt) {
            lines.push(`latest output:\n${excerpt}`);
          } else {
            lines.push('latest output: (none read; use subagent_control action="read")');
          }
          lines.push(
            `Use subagent_control with task_id="${interactive.taskId}" for status, prompt, wait, read, keys, focus, rename, or close.`,
          );
          return textResult(
            lines.join("\n"),
            {
              taskId: interactive.taskId,
              status: unavailable ? "closed" : "interactive",
              model: interactive.model,
              interactive: true,
              paneId: interactive.paneId,
              agentName: interactive.name,
              state,
            },
            false,
          );
        }
        const record = manager.getTask(taskId);
        if (!record) {
          return textResult(
            `subagent error: unknown task_id "${taskId}". Pass task to start a new subagent.`,
            { taskId, status: "error" },
            true,
          );
        }
        const waited =
          params.wait_ms && params.wait_ms > 0
            ? await manager.waitForTask(record, params.wait_ms)
            : record;
        if (waited.status === "queued" || waited.status === "running") {
          return textResult(JSON.stringify({ taskId: waited.taskId, status: "running" }), {
            taskId: waited.taskId,
            status: "running",
            model: waited.model,
          });
        }
        const result = resultFromRecord(waited);
        return textResult(
          result.text,
          detailsForResult(result),
          result.status === "error" || result.status === "timeout",
        );
      }

      const task = params.task?.trim();
      if (!task) {
        return textResult(
          "subagent error: provide task (to start a subagent) or task_id (to query or wait on a background task).",
          { status: "error" },
          true,
        );
      }

      const baseCwd = ctx?.cwd ?? process.cwd();
      const cwd = resolve(baseCwd, params.cwd ?? ".");
      if (!cwdIsDirectory(cwd)) {
        return textResult(
          `subagent error: cwd ${cwd} does not exist or is not a directory.`,
          { status: "error" },
          true,
        );
      }

      const model = params.model?.trim() || env.BRAID_SUBAGENT_MODEL?.trim() || DEFAULT_MODEL;
      const timeoutMs = Math.min(
        MAX_TIMEOUT_MS,
        Math.max(1, Math.trunc(params.timeout_ms ?? DEFAULT_TIMEOUT_MS)),
      );
      const runOptions = {
        taskId: "",
        task,
        cwd,
        model,
        tools: params.tools?.trim() || DEFAULT_TOOLS,
        thinking: params.thinking ?? DEFAULT_THINKING,
        fullExtensions: params.full_extensions === true,
        timeoutMs,
      };

      if (params.interactive === true) {
        const layout: InteractiveLayout = params.layout ?? "right";
        if (layout !== "right" && layout !== "down" && layout !== "tab") {
          return textResult(
            `subagent error: invalid interactive layout "${String(layout)}"; use right, down, or tab.`,
            { status: "error", model, interactive: true },
            true,
          );
        }
        const focus = params.focus === true;
        const exec = resolveHerdrExecutor(manager, options.execHerdr);
        try {
          const spawned = await spawnInteractiveTask(
            {
              task,
              cwd,
              model,
              tools: runOptions.tools,
              thinking: runOptions.thinking,
              fullExtensions: runOptions.fullExtensions,
              layout,
              focus,
              ...(params.name !== undefined ? { name: params.name } : {}),
              ...(params.wait === true ? { wait: true } : {}),
              ...(signal ? { signal } : {}),
            },
            {
              manager,
              env,
              execHerdr: exec,
              ...(options.resolveProviders ? { resolveProviders: options.resolveProviders } : {}),
              ...(options.now ? { now: options.now } : {}),
            },
          );
          const record = spawned.record;
          return textResult(
            JSON.stringify({
              task_id: record.taskId,
              pane_id: record.paneId,
              agent_name: record.name,
              layout,
              status: "interactive",
              next: `Use subagent_control with task_id="${record.taskId}" to prompt, wait, read, send keys, focus, rename, or close this pane.`,
            }),
            {
              taskId: record.taskId,
              status: "interactive",
              model: record.model,
              interactive: true,
              paneId: record.paneId,
              agentName: record.name,
              state: record.lastKnownState,
              layout,
            },
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return textResult(
            `subagent error: interactive spawn failed: ${message}`,
            { status: "error", model, interactive: true, layout },
            true,
          );
        }
      }

      if (params.background === true) {
        const record = manager.startBackground(runOptions);
        return textResult(JSON.stringify({ taskId: record.taskId, status: "running" }), {
          taskId: record.taskId,
          status: "running",
          model,
        });
      }

      const outcome = await manager.runForeground(runOptions);
      if (outcome.kind === "busy") {
        return textResult(JSON.stringify({ status: "busy", active: outcome.active }), {
          status: "busy",
          active: outcome.active,
          model,
        });
      }
      const result = resultFromRecord(outcome.record);
      return textResult(
        result.text,
        detailsForResult(result),
        result.status === "error" || result.status === "timeout",
      );
    },
  };
}

export type SubagentParameterStatic = Static<typeof subagentParameters>;
