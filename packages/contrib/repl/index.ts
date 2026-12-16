/**
 * REPL Extension — persistent JavaScript execution for the agent.
 *
 * Provides a `repl` tool that runs JavaScript and returns the value of the
 * last expression. State (`lastResult`, `rlmHistory`, `rlmContext`) persists
 * across calls in the same session.
 *
 * Auto-return: a top-level ExpressionStatement at the end of `code` is
 * wrapped in `return (...)` so the value flows back to the model. Existing
 * `return`/declaration/control-flow statements are left untouched.
 *
 *   const a = 1; const b = 2; a + b   →  returns 3
 *   Math.sqrt(16)                     →  returns 4
 *   const x = 5                       →  returns undefined (declaration, no value)
 *   if (cond) { ... }                 →  returns undefined
 *
 * Errors: thrown on parse/eval failure. The framework surfaces them to the
 * model. We do NOT encode errors in `content` — see AgentToolResult docs.
 *
 * `import`/`export` are not supported; use `require()` for Node builtins.
 *
 * The implementation lives in the sibling modules: `shared.ts` owns the
 * session state (`replState`, `resetReplState`), the ESM require bridge
 * (`_require`) and the `ReplCallable` type; `auto-return.ts` owns `autoReturn`;
 * `data-loading.ts` owns context parsing and glob/file loading;
 * `rlm-context.ts` owns `createRlmContext`; `format.ts` owns the result
 * formatters. This file owns the tool schema, the handler and the extension
 * registration.
 */

import type {
  ExtensionAPI,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { createLogger } from "../logger.js";
import { readToggleVerdict } from "../module-toggle.js";
import { autoReturn } from "./auto-return.js";
import { resolveContext } from "./data-loading.js";
import { formatForDetails, formatResult, formatVerbose } from "./format.js";
import { createRlmContext } from "./rlm-context.js";
import {
  _require,
  type ReplCallable,
  replState,
  resetReplState,
} from "./shared.js";
import { resolveMaxCalls, resolveTimeoutMs } from "./tool-inputs.js";

const log = createLogger("repl");

// StringEnum polyfill (avoid depending on pi-ai internal helpers)

function StringEnum<T extends readonly string[]>(
  values: T,
  options?: { description?: string; default?: T[number] },
) {
  return Type.Unsafe<T[number]>({
    type: "string",
    enum: [...values],
    ...(options?.description && { description: options.description }),
    ...(options?.default && { default: options.default }),
  });
}

const replSchema = Type.Object({
  code: Type.String({
    description:
      "JavaScript code to execute. The value of the last expression statement " +
      "is auto-returned — no need to write `return` for simple cases. Statements " +
      "(const, if, for) work as-is. For explicit returns, use `return expr`. " +
      "Note: `await` is not supported — use `.then()` chains for async work. " +
      "In RLM mode, use 'ctx' to access context data. Use `lastResult` to access " +
      "the previous call's result. Note: `import` and `export` statements are " +
      "not supported — use `require()` for Node builtins or load data via the " +
      "`context` parameter.",
  }),
  reset: Type.Optional(
    Type.Boolean({
      description:
        "Reset all REPL state (lastResult, rlmHistory) before executing. Default: false.",
      default: false,
    }),
  ),
  context: Type.Optional(
    Type.Any({
      description:
        "Context data for RLM mode. Can be: inline data (array/object), file path (string - auto-detects JSON/JSONL/text), or { pattern, baseDir } for glob patterns.",
    }),
  ),
  cwd: Type.Optional(
    Type.String({ description: "Working directory for relative file paths" }),
  ),
  baseDir: Type.Optional(
    Type.String({ description: "Base directory for glob patterns" }),
  ),
  mode: Type.Optional(
    StringEnum(["simple", "rlm", "auto"], {
      description:
        "Execution mode: 'simple' = direct eval, 'rlm' = context-aware, 'auto' = auto-detect (default: auto)",
      default: "auto",
    }),
  ),
  max_calls: Type.Optional(
    Type.Number({
      description: "Max recursive sub-calls per RLM invocation (default: 10)",
      default: 10,
    }),
  ),
  timeout_ms: Type.Optional(
    Type.Number({
      description: "Timeout in milliseconds (default: 30000)",
      default: 30000,
    }),
  ),
});

function createReplTool() {
  const tool: ToolDefinition<any, any, any> = {
    name: "repl",
    exposure: "deferred",
    label: "REPL",
    promptSnippet:
      "Execute JS; auto-returns last expression. Add trailing expr for value (const x=5; x returns 5)",
    description:
      "Execute JavaScript code. The value of the last expression statement is auto-returned " +
      "(so `const a = 1; a + 1` returns 2). Use `return expr` for explicit early returns. " +
      "RLM mode provides ctx helpers (chunk, search, filter, map, reduce). " +
      "Context: inline data, file path (auto-detects JSON/JSONL/text), or { pattern, baseDir } for glob. " +
      "Note: `await`/`import`/`export` not supported — use `.then()` for async, " +
      "require() for Node builtins, or load data via context. " +
      "IMPORTANT: if the last statement is NOT an expression (e.g. a const/let/var declaration or " +
      "if/for/while block), the result is undefined. Add a trailing expression to return a value.",
    parameters: replSchema,
    execute: async (_toolCallId: string, params: any) => {
      if (typeof params.code !== "string" || params.code.trim() === "") {
        throw new Error(
          "repl: `code` parameter is required and must be a non-empty string",
        );
      }
      if (params.reset) resetReplState();
      replState.executionCount++;
      const mode =
        params.mode === "auto"
          ? params.context !== undefined
            ? "rlm"
            : "simple"
          : (params.mode ?? "simple");
      // Blank keys arrive as 0 (see tool-inputs.ts), so the resolvers own the
      // default and the handler never reads a limit off `??`.
      const maxCalls = resolveMaxCalls(params.max_calls);
      const timeout = resolveTimeoutMs(params.timeout_ms);
      if (mode === "rlm") {
        replState.rlmDepth = 0;
        replState.rlmMaxCalls = maxCalls;
      }

      const resolvedData = await resolveContext(
        params.context,
        params.cwd,
        params.baseDir,
      );
      if (mode === "rlm") replState.rlmContext = resolvedData;

      const evalKeys = [
        ...Object.keys(replState.context),
        "lastResult",
        "require",
      ];
      const evalValues = [
        ...Object.values(replState.context),
        replState.lastResult,
        _require,
      ];
      let ctxObj: ReturnType<typeof createRlmContext> | undefined;
      if (mode === "rlm" && resolvedData !== undefined) {
        ctxObj = createRlmContext(resolvedData, 0, maxCalls);
        evalKeys.push("ctx");
        evalValues.push(ctxObj);
      }

      // Auto-return: wrap the last expression statement in `return (...)`
      // so `const a = 1; a + 1` returns 2 instead of undefined. This is the
      // single most common "the REPL ate my result" footgun.
      const code = autoReturn(params.code);

      // Note: `await` is NOT supported because `new Function` produces a
      // non-async function. Wrapping in an async IIFE would support `await`
      // but leaks the event loop if the user code never resolves (e.g. an
      // infinite async loop). Stick with sync semantics; users can chain
      // `.then()` if they need async.
      let evalFn: ReplCallable;
      try {
        evalFn = new Function(...evalKeys, code) as unknown as ReplCallable;
      } catch (err: unknown) {
        if (err instanceof SyntaxError && /import|export/.test(err.message)) {
          throw new Error(
            "The REPL tool does not support `import` or `export` statements. " +
              "Use `require()` (CommonJS) for Node.js builtin modules, or load data via the `context` parameter. " +
              "Node.js builtins (fs, path, os) are always available via require(). " +
              "Third-party modules are not available in the REPL — load their output via context instead.",
            { cause: err },
          );
        }
        throw new Error(`Failed to parse code: ${(err as Error).message}`, {
          cause: err,
        });
      }

      const codePreview =
        params.code.length > 40
          ? params.code.slice(0, 40) + "..."
          : params.code;
      log.info(
        `#${replState.executionCount} ${mode}: ${codePreview.replace(/\s+/g, " ")}`,
      );

      let result: unknown;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(
          () => reject(new Error(`Execution timed out after ${timeout}ms`)),
          timeout,
        );
      });
      const evalPromise = (async () => {
        try {
          result = await evalFn(...evalValues);
          return result;
        } catch (err: unknown) {
          if (
            err &&
            typeof err === "object" &&
            (err as { code?: string }).code ===
              "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING"
          ) {
            throw new Error(
              "Dynamic import() is not supported in the REPL tool. " +
                "Use require() for Node.js builtin modules or load data via the context parameter.",
              { cause: err },
            );
          }
          throw err;
        }
      })();
      try {
        await Promise.race([evalPromise, timeoutPromise]);
      } finally {
        // Clear the timer so we don't keep the event loop alive for a
        // no-op reject after the eval has already completed.
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      }

      if (mode === "rlm") {
        replState.rlmHistory.push({ code: params.code, result });
        if (replState.rlmHistory.length > 500)
          replState.rlmHistory = replState.rlmHistory.slice(-500);
      }
      replState.lastResult = result;

      return {
        content: [
          {
            type: "text" as const,
            text: formatVerbose(
              result,
              replState.executionCount,
              params.code,
              mode,
            ),
          },
        ],
        details: {
          execution: replState.executionCount,
          mode,
          code: params.code,
          result: formatForDetails(result),
          resultPreview: formatResult(result),
          ...(ctxObj ? { contextSummary: ctxObj.summary() } : {}),
        },
      };
    },
  };
  return tool;
}

export default function replExtension(pi: ExtensionAPI): void {
  const toggle = readToggleVerdict(["repl"]);
  if (toggle.disabled) {
    log.info(
      `[repl] disabled via settings (braid.contrib.${toggle.key}: false).`,
    );
    return;
  }

  const replTool = createReplTool();
  pi.registerTool(replTool);
  log.info("REPL extension registered.");
}
