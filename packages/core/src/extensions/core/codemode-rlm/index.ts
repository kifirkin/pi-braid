/**
 * `rlm` - a script over declared source files: paged reads, host-side search
 * and budgeted leaf model calls.
 *
 * The tool owns one QuickJS sandbox per call (`@earendil-works/pi-codemode`'s
 * `CodemodeSandbox`, built with an empty tool table) and gives the script one
 * capability: the host globals in `globals.ts`. There is no file system, no
 * network, no process and no nested tool inside the VM; the corpus a call
 * declares is reached through byte paging and a host-side literal search, and
 * the only model call is the host's own leaf request through
 * `lib/ai/model-resolver.ts`. That is what lets an 82 MB session file or a
 * 19 MB index be worked over without either entering the VM's heap.
 *
 * The pieces:
 *   - `limits.ts`   the bounds, the parameter refusals, the per-call budget
 *   - `sources.ts`  the root check, the source walk, byte paging, the search
 *   - `leaf.ts`     the host-owned leaf prompt and the model chain
 *   - `sandbox.ts`  slot admission, the one-line `ctx` prelude, the sandbox
 *   - `globals.ts`  the `rlm.*` globals, budget checks and call rows
 *   - `result.ts`   the header, the output layout, the token bound, `details`
 *
 * The module is opt-in (`disabledByDefault` in the manifest) and depends on no
 * other extension. Nothing about it replaces or wraps pi's `codemode`: a
 * script here cannot call tools, and `codemode` scripts cannot call `rlm`.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AgentToolUpdateCallback,
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { CodemodeResult } from "@earendil-works/pi-codemode";
import { parseCodemodeSource } from "@earendil-works/pi-codemode";
import { Type } from "typebox";
import type { Static } from "typebox";
import { createRlmGlobals, createUsageTotals } from "./globals.js";
import type { RlmUsageTotals } from "./globals.js";
import { createLeafCaller, parseLeafModel } from "./leaf.js";
import type { LeafCaller, LeafModelPattern } from "./leaf.js";
import {
  DEFAULT_MAX_LEAF_CALLS,
  DEFAULT_MAX_LEAF_INPUT_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_MAX_PAGE_BYTES,
  DEFAULT_MAX_PAGES,
  DEFAULT_TIMEOUT_MS,
  MAX_LEAF_CALLS,
  MAX_LEAF_INPUT_TOKENS,
  MAX_MAX_OUTPUT_TOKENS,
  MAX_PAGE_BYTES,
  MAX_PAGES,
  MAX_TIMEOUT_MS,
  MEMORY_LIMIT_BYTES,
  MIN_PAGE_BYTES,
  SANDBOX_SLOT_WAIT_MS,
  budgetView,
  createBudget,
  readLimit,
} from "./limits.js";
import type { RlmLimits } from "./limits.js";
import { boundOutput, errorText, formatOutput, headerLine, valueText } from "./result.js";
import type { RlmCallRow, RlmToolDetails } from "./result.js";
import {
  composeScript,
  createRlmSandbox,
  releaseRlmSlot,
  reserveRlmSlot,
  slotRefusal,
} from "./sandbox.js";
import { collectSources, messageOf, resolveBaseDir } from "./sources.js";
import type { RlmSourceSet } from "./sources.js";

/** The reference the tool description points at, beside this package's other docs. */
const RLM_DOCS_PATH = join(dirname(fileURLToPath(import.meta.url)), "../../../../docs/RLM.md");

const RLM_DESCRIPTION =
  "Run a JavaScript script over declared source files: page their bytes, search them on the host, and call a leaf model " +
  "on chosen items, all under host-enforced budgets. The script runs as the body of an async function in a QuickJS " +
  "sandbox with no file system, no network, no process and no tools; its only capability is the `ctx` object the host " +
  "binds (the same functions are on `rlm.`): `sources()`, `pages(path, {offset, limit})`, `search(query, {paths, " +
  "limit, window, case_insensitive, max_scan_bytes})`, `sub(question, items, {max_tokens})`, `budget()`, and the " +
  "VM-side helpers `chunk(path, size)`, `filter`, `map`, `reduce`. Paths resolve inside `base_dir`. An optional " +
  'first line `// @options: {"max_output_tokens": N, "timeout_ms": N}` sets the output budget and deadline for the ' +
  "call. The result starts with `Script completed` or `Script failed` and only the script's output reaches you; " +
  `the full reference is ${RLM_DOCS_PATH}.`;

const rlmParameters = Type.Object({
  code: Type.String({
    description:
      'Raw JavaScript source. It runs as the body of an async function in a QuickJS sandbox, so top-level await and return work. An optional first line `// @options: {"max_output_tokens": N, "timeout_ms": N}` sets this call\'s output budget and deadline.',
  }),
  paths: Type.Array(Type.String(), {
    description:
      "Files or directories to expose as sources. Each resolves against base_dir and must stay inside the root; a directory is walked recursively.",
  }),
  base_dir: Type.Optional(
    Type.String({
      description:
        "The root directory. Defaults to the session cwd. Every path this call reads or searches must resolve inside it.",
    }),
  ),
  max_pages: Type.Optional(
    Type.Number({
      description: `Byte pages the script may read in this call. Default ${DEFAULT_MAX_PAGES}, at most ${MAX_PAGES}.`,
    }),
  ),
  max_page_bytes: Type.Optional(
    Type.Number({
      description: `The largest page the script may ask for, in bytes. Default ${DEFAULT_MAX_PAGE_BYTES}, at most ${MAX_PAGE_BYTES}.`,
    }),
  ),
  max_leaf_calls: Type.Optional(
    Type.Number({
      description: `Leaf model calls the script may make in this call. Default ${DEFAULT_MAX_LEAF_CALLS}, at most ${MAX_LEAF_CALLS}.`,
    }),
  ),
  max_leaf_input_tokens: Type.Optional(
    Type.Number({
      description: `Leaf input tokens the script may spend in this call (characters / 4). Default ${DEFAULT_MAX_LEAF_INPUT_TOKENS}, at most ${MAX_LEAF_INPUT_TOKENS}.`,
    }),
  ),
  leaf_model: Type.Optional(
    Type.String({
      description:
        'The leaf model as "provider/model". Defaults to the utility model when one is configured, then the session model.',
    }),
  ),
  timeout_ms: Type.Optional(
    Type.Number({
      description: `The call's deadline in milliseconds. Default ${DEFAULT_TIMEOUT_MS}, at most ${MAX_TIMEOUT_MS}; an @options line's timeout_ms overrides it inside that cap.`,
    }),
  ),
});

export type RlmParameters = Static<typeof rlmParameters>;

/** Injectable seams and bounds; a fixture sets them, a session leaves them at their defaults. */
export interface RlmToolOptions {
  /** The leaf model caller. A fixture injects one that records the request and reaches no provider. */
  leafCaller?: LeafCaller;
  /** Heap ceiling for one script's VM; defaults to `MEMORY_LIMIT_BYTES`. */
  memoryLimitBytes?: number;
  /** How long a call waits for a free sandbox slot; defaults to `SANDBOX_SLOT_WAIT_MS`. */
  slotWaitMs?: number;
  /** The most sources one call exposes; defaults to `MAX_SOURCES`. */
  maxSources?: number;
}

type LimitRead = { ok: true; limits: RlmLimits } | { ok: false; kind: string; refusal: string };

/** Every bound checked, refused with its bound named rather than clamped. */
function readLimits(params: RlmParameters): LimitRead {
  const checks = [
    ["max_pages", params.max_pages, DEFAULT_MAX_PAGES, 1, MAX_PAGES],
    [
      "max_page_bytes",
      params.max_page_bytes,
      DEFAULT_MAX_PAGE_BYTES,
      MIN_PAGE_BYTES,
      MAX_PAGE_BYTES,
    ],
    ["max_leaf_calls", params.max_leaf_calls, DEFAULT_MAX_LEAF_CALLS, 0, MAX_LEAF_CALLS],
    [
      "max_leaf_input_tokens",
      params.max_leaf_input_tokens,
      DEFAULT_MAX_LEAF_INPUT_TOKENS,
      0,
      MAX_LEAF_INPUT_TOKENS,
    ],
    ["timeout_ms", params.timeout_ms, DEFAULT_TIMEOUT_MS, 1, MAX_TIMEOUT_MS],
  ] as const;
  const values: number[] = [];
  for (const [name, raw, fallback, min, max] of checks) {
    const read = readLimit(name, raw, fallback, min, max);
    if (!read.ok) return { ok: false, kind: read.kind, refusal: read.refusal };
    values.push(read.value);
  }
  const [maxPages, maxPageBytes, maxLeafCalls, maxLeafInputTokens, timeoutMs] = values as [
    number,
    number,
    number,
    number,
    number,
  ];
  let leafModel: string | undefined;
  if (params.leaf_model !== undefined && params.leaf_model !== null) {
    if (typeof params.leaf_model !== "string" || params.leaf_model.trim() === "") {
      return {
        ok: false,
        kind: "leaf_model",
        refusal: "leaf_model must be a provider/model string",
      };
    }
    leafModel = params.leaf_model;
  }
  return {
    ok: true,
    limits: {
      maxPages,
      maxPageBytes,
      maxLeafCalls,
      maxLeafInputTokens,
      timeoutMs,
      ...(leafModel === undefined ? {} : { leafModel }),
    },
  };
}

/** A refusal before the script runs: one line, an error result, no sandbox. */
function refused(kind: string, message: string) {
  return {
    content: [{ type: "text" as const, text: `rlm refused: ${message}` }],
    details: { refused: kind, calls: [] } satisfies RlmToolDetails,
    isError: true,
  };
}

export function createRlmTool(
  options: RlmToolOptions = {},
): ToolDefinition<typeof rlmParameters, RlmToolDetails> {
  const memoryLimitBytes = options.memoryLimitBytes ?? MEMORY_LIMIT_BYTES;
  const slotWaitMs = options.slotWaitMs ?? SANDBOX_SLOT_WAIT_MS;

  return {
    name: "rlm",
    label: "rlm",
    description: RLM_DESCRIPTION,
    parameters: rlmParameters,
    async execute(
      _toolCallId: string,
      params: RlmParameters,
      signal: AbortSignal | undefined,
      _onUpdate: AgentToolUpdateCallback<RlmToolDetails> | undefined,
      ctx: ExtensionToolContext,
    ) {
      const startedAt = performance.now();

      const limitsRead = readLimits(params);
      if (!limitsRead.ok) return refused(limitsRead.kind, limitsRead.refusal);
      const limits = limitsRead.limits;

      let parsed: ReturnType<typeof parseCodemodeSource>;
      try {
        parsed = parseCodemodeSource(params.code);
      } catch (error) {
        return refused("code", `code could not be parsed: ${messageOf(error)}`);
      }
      if (parsed.code.trim() === "") {
        return refused("code", "code is empty: a script needs at least one statement");
      }
      const requested = parsed.options.timeoutMs;
      if (requested !== undefined && requested > MAX_TIMEOUT_MS) {
        return refused(
          "timeout_ms",
          `the @options timeout_ms ${requested} is outside the bound: timeout_ms runs from 1 to ${MAX_TIMEOUT_MS}`,
        );
      }
      const outputRead = readLimit(
        "max_output_tokens",
        parsed.options.maxOutputTokens,
        DEFAULT_MAX_OUTPUT_TOKENS,
        1,
        MAX_MAX_OUTPUT_TOKENS,
      );
      if (!outputRead.ok) return refused(outputRead.kind, outputRead.refusal);
      const deadlineMs = requested ?? limits.timeoutMs;

      const base = resolveBaseDir(params.base_dir, ctx.cwd ?? process.cwd());
      if (!base.ok) return refused("base_dir", base.refusal);
      if (!Array.isArray(params.paths)) {
        return refused("paths", "paths must be an array of path strings");
      }
      const collected = collectSources(base.baseDir, params.paths, options.maxSources);
      if (!collected.ok) return refused("paths", collected.refusal);
      const sources: RlmSourceSet = collected.set;

      let pattern: LeafModelPattern | undefined;
      if (limits.leafModel !== undefined) {
        const parsedModel = parseLeafModel(limits.leafModel);
        if ("refusal" in parsedModel) return refused("leaf_model", parsedModel.refusal);
        pattern = parsedModel;
      }
      const leafCaller = options.leafCaller ?? createLeafCaller(pattern);

      const budget = createBudget(limits);
      const rows: RlmCallRow[] = [];
      const usage: RlmUsageTotals = createUsageTotals();
      const deadlineAt = Date.now() + deadlineMs;
      const msLeft = () => Math.max(0, deadlineAt - Date.now());
      const globals = createRlmGlobals({
        limits,
        sources,
        budget,
        msLeft,
        rows,
        leafCaller,
        usage,
        ...(signal === undefined ? {} : { signal }),
        ctx,
      });

      const waitedFrom = performance.now();
      const admission = await reserveRlmSlot(signal, slotWaitMs);
      const waitedMs = performance.now() - waitedFrom;
      const wallSeconds = () => ((performance.now() - startedAt) / 1000).toFixed(1);
      if (admission !== "reserved") {
        const message =
          admission === "aborted"
            ? "the call was aborted while waiting for a free rlm sandbox slot"
            : slotRefusal(slotWaitMs);
        const wall = wallSeconds();
        return {
          content: [
            { type: "text" as const, text: headerLine(false, wall) },
            { type: "text" as const, text: `Script error:\n${message}` },
          ],
          details: {
            ok: false,
            refused: "slot",
            error: message,
            wall_time_seconds: Number(wall),
            calls: rows,
            budget: budgetView(budget, msLeft()),
          } satisfies RlmToolDetails,
          isError: true,
        };
      }

      let slotReserved = true;
      let sandbox: ReturnType<typeof createRlmSandbox> | undefined;
      let result: CodemodeResult;
      try {
        sandbox = createRlmSandbox({
          globals,
          timeoutMs: Math.max(1, Math.round(deadlineMs - waitedMs)),
          memoryLimitBytes,
          acquireSlot: () => {
            if (!slotReserved) throw new Error("the rlm sandbox already took its slot");
            slotReserved = false;
            return releaseRlmSlot;
          },
        });
        result = await sandbox.execute(composeScript(parsed.code), {
          ...(signal === undefined ? {} : { signal }),
        });
      } finally {
        // close() aborts anything still running; a teardown failure cannot change a result that is already decided.
        await sandbox?.close().catch(() => undefined);
        if (slotReserved) {
          slotReserved = false;
          releaseRlmSlot();
        }
      }

      const ok = result.ok;
      const items = [...result.output];
      if (ok && result.value !== undefined) {
        items.push({ type: "text", text: valueText(result.value) });
      }
      const formatted = formatOutput(items);
      const texts = [...formatted.texts];
      if (formatted.images > 0) {
        texts.push(
          `[rlm: ${formatted.images} image item${formatted.images === 1 ? "" : "s"} dropped; this tool returns text only]`,
        );
      }
      let body = texts.join("\n");
      if (!ok) {
        const tail = `Script error:\n${errorText(result.error)}`;
        body = body === "" ? tail : `${body}\n\n${tail}`;
      }
      const bounded = boundOutput(body, outputRead.value);
      const wall = wallSeconds();
      const details: RlmToolDetails = {
        ok,
        wall_time_seconds: Number(wall),
        calls: rows,
        budget: budgetView(budget, msLeft()),
        sources: {
          count: sources.sources.length,
          bytes: sources.sources.reduce((sum, source) => sum + source.bytes, 0),
          skipped: sources.skipped,
          sources_truncated: sources.truncated,
        },
        ...(ok ? {} : { error: result.error.message }),
        ...(bounded.dropped > 0 ? { dropped_characters: bounded.dropped } : {}),
      };
      const content: { type: "text"; text: string }[] = [
        { type: "text", text: headerLine(ok, wall) },
      ];
      if (bounded.text !== "") content.push({ type: "text", text: bounded.text });
      return {
        content,
        details,
        ...(usage.recorded ? { usage } : {}),
        ...(ok ? {} : { isError: true }),
      };
    },
  };
}

export default function codemodeRlmExtension(pi: ExtensionAPI): void {
  pi.registerTool(createRlmTool());
}
