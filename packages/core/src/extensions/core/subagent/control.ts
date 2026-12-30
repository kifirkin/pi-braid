/**
 * The `subagent_control` tool: drive one interactive subagent running in a
 * visible Herdr pane (list/status/prompt/wait/read/keys/focus/rename/close).
 */

import type { ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Static } from "typebox";
import type { SubagentManager } from "./manager.js";
import type { HerdrExecutor } from "./herdr.js";
import { runControlAction } from "./control-actions.js";
import { MAX_HERDR_TIMEOUT_MS, resolveHerdrExecutor } from "./interactive.js";
import type { SubagentControlDetails, SubagentControlParams } from "./types.js";

const statusLiteral = Type.Union([
  Type.Literal("idle"),
  Type.Literal("working"),
  Type.Literal("blocked"),
  Type.Literal("done"),
  Type.Literal("unknown"),
]);

export const subagentControlParameters = Type.Object({
  action: Type.Union(
    [
      Type.Literal("list"),
      Type.Literal("status"),
      Type.Literal("prompt"),
      Type.Literal("wait"),
      Type.Literal("read"),
      Type.Literal("keys"),
      Type.Literal("focus"),
      Type.Literal("close"),
      Type.Literal("rename"),
    ],
    {
      description:
        "Control action for an interactive subagent: list, status, prompt, wait, read, keys, focus, close, rename.",
    },
  ),
  task_id: Type.Optional(
    Type.String({
      description:
        "Interactive subagent task id returned by subagent interactive:true. Required for every action except list.",
    }),
  ),
  text: Type.Optional(
    Type.String({
      description: "Prompt text for prompt, or the new agent name for rename.",
    }),
  ),
  wait: Type.Optional(
    Type.Boolean({
      description: "For prompt: wait for lifecycle settlement (--wait); default false.",
    }),
  ),
  until: Type.Optional(
    Type.Array(statusLiteral, {
      description: "Lifecycle states to accept for wait or prompt with wait; repeatable.",
    }),
  ),
  timeout_ms: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_HERDR_TIMEOUT_MS,
      description: `Wait/prompt-wait timeout in ms (max ${MAX_HERDR_TIMEOUT_MS}).`,
    }),
  ),
  source: Type.Optional(
    Type.Union(
      [Type.Literal("visible"), Type.Literal("recent"), Type.Literal("recent-unwrapped")],
      {
        description: "Read source for read; default recent-unwrapped.",
      },
    ),
  ),
  lines: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 2000,
      description: "Rendered terminal rows to read (max 2000).",
    }),
  ),
  keys: Type.Optional(
    Type.Array(Type.String(), {
      description: "Logical keys for keys, such as esc, enter, up, or ctrl+c.",
    }),
  ),
  format: Type.Optional(
    Type.Union([Type.Literal("text"), Type.Literal("ansi")], {
      description: "Read output format; default text.",
    }),
  ),
});

export interface SubagentControlToolOptions {
  manager: SubagentManager;
  env?: NodeJS.ProcessEnv;
  execHerdr?: HerdrExecutor;
  now?: () => number;
}

export function createSubagentControlTool(
  options: SubagentControlToolOptions,
): ToolDefinition<typeof subagentControlParameters, SubagentControlDetails> {
  const manager = options.manager;
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;

  return {
    name: "subagent_control",
    label: "Subagent Control",
    description:
      "Control an interactive subagent running in a visible Herdr terminal pane: list, status, prompt follow-up text, wait for lifecycle state, read terminal output, send keys, focus, rename or close its pane. Use the task_id returned by subagent with interactive:true; headless background tasks have no pane and are queried through subagent task_id instead.",
    parameters: subagentControlParameters,
    async execute(
      _toolCallId: string,
      params: SubagentControlParams,
      signal: AbortSignal | undefined,
      _onUpdate: unknown,
      _ctx: ExtensionToolContext,
    ) {
      const exec = resolveHerdrExecutor(manager, options.execHerdr);
      const result = await runControlAction(params, {
        manager,
        env,
        exec,
        now,
        ...(signal ? { signal } : {}),
      });
      return {
        content: [{ type: "text" as const, text: result.text }],
        details: result.details,
        isError: result.isError,
      };
    },
  };
}

export type SubagentControlParameterStatic = Static<typeof subagentControlParameters>;
