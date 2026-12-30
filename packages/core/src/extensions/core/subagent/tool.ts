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
import {
  DEFAULT_MODEL,
  DEFAULT_THINKING,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TOOLS,
  MAX_TIMEOUT_MS,
} from "./protocol.js";
import type { SubagentParams, SubagentToolDetails, WorkerRunResult } from "./types.js";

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
});

export interface SubagentToolOptions {
  manager: SubagentManager;
  env?: NodeJS.ProcessEnv;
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
      "Run a self-contained task in an isolated subagent context and return only its concise result. The subagent gets its own context window and a cheap model, so bulk reading, multi-file searches, review and separable implementation stay out of your context. Pass task for a new subagent, or task_id to query or wait on an earlier background task. The default runner is lean headless pi with the providers extension and model commandcode/deepseek/deepseek-v4.1-flash. Set background:true to get a taskId immediately and receive a compact completion wake message.",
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
