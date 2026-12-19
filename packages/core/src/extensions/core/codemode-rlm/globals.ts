/**
 * The host globals an `rlm` script calls: `rlm.sources`, `rlm.pages`,
 * `rlm.search`, `rlm.sub` and `rlm.budget`, injected as one frozen `rlm`
 * namespace. Every one is a host function that answers over pi-codemode's
 * JSON bridge, so the script holds no file descriptor, no search and no model
 * of its own.
 *
 * Each call is checked before it acts: the path resolves inside the root, the
 * limit is inside its bound, and the budget has what the call asks for. A
 * refusal throws an Error into the script with the limit and what is left of
 * it; nothing is silently clamped. Every host call leaves one row in `rows`
 * (`kind`, `path`, `bytes`, `durationMs`, `status`, and the leaf's `model` and
 * `usage`), which the tool result's `details` carries.
 */

import { statSync } from "node:fs";
import type { CodemodeTool, CodemodeToolContext } from "@earendil-works/pi-codemode";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_LEAF_MAX_TOKENS,
  DEFAULT_MAX_SCAN_BYTES,
  DEFAULT_SEARCH_LIMIT,
  DEFAULT_SEARCH_WINDOW,
  LEAF_CALL_INPUT_CAP_TOKENS,
  MAX_LEAF_MAX_TOKENS,
  MAX_MAX_SCAN_BYTES,
  MAX_SEARCH_LIMIT,
  MAX_SEARCH_WINDOW,
  MIN_PAGE_BYTES,
  budgetView,
  describeValue,
  estimateTokens,
  readLimit,
} from "./limits.js";
import type { RlmBudget, RlmLimits } from "./limits.js";
import { LEAF_SYSTEM_PROMPT, buildLeafPrompt, firstJsonObject } from "./leaf.js";
import type { LeafCaller, LeafUsage } from "./leaf.js";
import type { RlmCallRow } from "./result.js";
import { messageOf, readPage, resolveRootPath, searchSources } from "./sources.js";
import type { RlmPage, RlmSource, RlmSourceSet } from "./sources.js";

/** The tool result's `usage`: a pi-ai `Usage` shape, with zero-filled cost the auxiliary path does not report. */
export interface RlmUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  /** True once any leaf call ran, so the result carries `usage` only when there is one. */
  recorded: boolean;
}

export function createUsageTotals(): RlmUsageTotals {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    recorded: false,
  };
}

/** Add one leaf call's reported usage. `inputTokens` is the input count to record (the report or the estimate). */
export function addLeafUsage(
  totals: RlmUsageTotals,
  usage: LeafUsage | undefined,
  inputTokens: number,
): void {
  totals.recorded = true;
  const output = typeof usage?.output === "number" ? usage.output : 0;
  const reportedTotal = typeof usage?.totalTokens === "number" ? usage.totalTokens : undefined;
  totals.input += inputTokens;
  totals.output += output;
  totals.totalTokens += reportedTotal ?? inputTokens + output;
}

/** Everything the globals close over for one tool call. */
export interface RlmGlobalState {
  limits: RlmLimits;
  sources: RlmSourceSet;
  budget: RlmBudget;
  /** Milliseconds until the call's deadline, read at the moment it is asked for. */
  msLeft: () => number;
  rows: RlmCallRow[];
  leafCaller: LeafCaller;
  usage: RlmUsageTotals;
  /** The tool call's own abort signal, when the caller passed one. */
  signal?: AbortSignal;
  ctx: ExtensionToolContext;
}

/** The `spread: true` argument list a global receives, as an array. */
function asArgs(args: unknown): unknown[] {
  return Array.isArray(args) ? args : [args];
}

function asOptions(raw: unknown, what: string): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${what} must be an object, got ${describeValue(raw)}`);
  }
  return raw as Record<string, unknown>;
}

function requireString(value: unknown, what: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${what} must be a non-empty string, got ${describeValue(value)}`);
  }
  return value;
}

/** One bounded integer field of a script's options, refused naming its bound. */
function readField(
  value: unknown,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const read = readLimit(name, value, fallback, min, max);
  if (!read.ok) throw new Error(read.refusal);
  return read.value;
}

function readBoolean(value: unknown, name: string, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean") {
    throw new Error(`${name} must be true or false, got ${describeValue(value)}`);
  }
  return value;
}

interface RowBase {
  kind: RlmCallRow["kind"];
  path?: string;
}

/**
 * Run one host call and record its row, whatever the outcome. A refusal is a
 * row with `status: "error"` and the message, and the same Error is thrown on
 * into the script.
 */
async function hostCall<T>(
  state: RlmGlobalState,
  base: RowBase,
  run: () => T | Promise<T>,
  measure?: (value: T) => Partial<RlmCallRow>,
): Promise<T> {
  const startedAt = performance.now();
  const row = (extra: Partial<RlmCallRow> & { status: RlmCallRow["status"] }): RlmCallRow => ({
    kind: base.kind,
    ...(base.path === undefined ? {} : { path: base.path }),
    ...extra,
    durationMs: Math.round(performance.now() - startedAt),
  });
  try {
    const value = await run();
    state.rows.push(row({ ...(measure ? measure(value) : {}), status: "ok" }));
    return value;
  } catch (error) {
    state.rows.push(row({ status: "error", error: messageOf(error) }));
    throw error instanceof Error ? error : new Error(messageOf(error));
  }
}

/**
 * Read one page under the budget: the file must be a regular file, the page
 * budget must have one left, and the page is counted when it is read.
 */
function budgetedPage(
  state: RlmGlobalState,
  target: { abs: string; rel: string },
  offset: number,
  limit: number,
): RlmPage {
  let directory: boolean;
  try {
    directory = statSync(target.abs).isDirectory();
  } catch (error) {
    throw new Error(`path ${JSON.stringify(target.rel)} cannot be read (${messageOf(error)})`, {
      cause: error,
    });
  }
  if (directory) {
    throw new Error(`path ${JSON.stringify(target.rel)} is a directory: pages reads a file`);
  }
  if (state.budget.pagesLeft <= 0) {
    throw new Error(
      `the page budget is spent: max_pages ${state.limits.maxPages} pages were read in this call and none are left`,
    );
  }
  const page = readPage(target.abs, target.rel, offset, limit);
  state.budget.pagesLeft -= 1;
  return page;
}

function sourcesGlobal(state: RlmGlobalState): CodemodeTool {
  return {
    name: "rlm.sources",
    spread: true,
    description:
      "List the sources under the root: [{path, bytes}] plus skipped paths and whether the cap cut the walk.",
    execute: () => ({
      sources: state.sources.sources.map((source) => ({ path: source.path, bytes: source.bytes })),
      skipped: state.sources.skipped,
      sources_truncated: state.sources.truncated,
    }),
  };
}

function pagesGlobal(state: RlmGlobalState): CodemodeTool {
  return {
    name: "rlm.pages",
    spread: true,
    description:
      "Read one UTF-8 byte page of a file under the root: {path, offset, text, bytes, next_offset, eof}.",
    execute: (args) => {
      const base: RowBase = { kind: "pages" };
      return hostCall(
        state,
        base,
        () => {
          const list = asArgs(args);
          const options = asOptions(list[1], "pages options");
          const target = resolveRootPath(state.sources.baseDir, list[0], "pages path");
          if (!target.ok) throw new Error(target.refusal);
          base.path = target.rel;
          const offset = readField(options.offset, "pages offset", 0, 0, Number.MAX_SAFE_INTEGER);
          const limit = readField(
            options.limit,
            "pages limit",
            state.limits.maxPageBytes,
            MIN_PAGE_BYTES,
            state.limits.maxPageBytes,
          );
          return budgetedPage(state, target, offset, limit);
        },
        (page) => ({ bytes: page.bytes }),
      );
    },
  };
}

function searchGlobal(state: RlmGlobalState): CodemodeTool {
  return {
    name: "rlm.search",
    spread: true,
    description:
      "Search the sources for a literal substring on the host: {hits: [{path, line, offset, text}], scanned_bytes, truncated, unscanned}.",
    execute: (args) => {
      const base: RowBase = { kind: "search" };
      return hostCall(
        state,
        base,
        () => {
          const list = asArgs(args);
          const query = requireString(list[0], "search query");
          const options = asOptions(list[1], "search options");
          const limit = readField(
            options.limit,
            "search limit",
            DEFAULT_SEARCH_LIMIT,
            1,
            MAX_SEARCH_LIMIT,
          );
          const window = readField(
            options.window,
            "search window",
            DEFAULT_SEARCH_WINDOW,
            0,
            MAX_SEARCH_WINDOW,
          );
          const caseInsensitive = readBoolean(
            options.case_insensitive,
            "search case_insensitive",
            false,
          );
          const maxScanBytes = readField(
            options.max_scan_bytes,
            "search max_scan_bytes",
            DEFAULT_MAX_SCAN_BYTES,
            1,
            MAX_MAX_SCAN_BYTES,
          );
          let files: readonly RlmSource[] = state.sources.sources;
          if (options.paths !== undefined) {
            if (!Array.isArray(options.paths)) {
              throw new Error(
                `search paths must be an array of strings, got ${describeValue(options.paths)}`,
              );
            }
            const selected: RlmSource[] = [];
            for (const raw of options.paths) {
              const target = resolveRootPath(state.sources.baseDir, raw, "search path");
              if (!target.ok) throw new Error(target.refusal);
              for (const source of state.sources.sources) {
                if (selected.includes(source)) continue;
                if (source.path === target.rel || source.path.startsWith(`${target.rel}/`)) {
                  selected.push(source);
                }
              }
            }
            base.path = options.paths.map((raw) => String(raw)).join(", ");
            files = selected;
          }
          return searchSources(files, query, { limit, window, caseInsensitive, maxScanBytes });
        },
        (result) => ({ bytes: result.scanned_bytes }),
      );
    },
  };
}

function subGlobal(state: RlmGlobalState): CodemodeTool {
  return {
    name: "rlm.sub",
    spread: true,
    description:
      "One budgeted leaf model call over items the script chooses: {answer, json?, model, usage}.",
    execute: (args, context: CodemodeToolContext) => {
      const base: RowBase = { kind: "sub" };
      return hostCall(
        state,
        base,
        async () => {
          const list = asArgs(args);
          const question = requireString(list[0], "sub question");
          if (!Array.isArray(list[1]) || list[1].length === 0) {
            throw new Error(
              "sub items must be a non-empty array of strings or {path, offset, text} objects",
            );
          }
          const options = asOptions(list[2], "sub options");
          const maxTokens = readField(
            options.max_tokens,
            "sub max_tokens",
            DEFAULT_LEAF_MAX_TOKENS,
            1,
            MAX_LEAF_MAX_TOKENS,
          );

          const items: string[] = [];
          let firstPath: string | undefined;
          for (const raw of list[1]) {
            if (typeof raw === "string") {
              items.push(raw);
              continue;
            }
            if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
              throw new Error(
                `a sub item must be a string or {path, offset, text}, got ${describeValue(raw)}`,
              );
            }
            const item = raw as Record<string, unknown>;
            if (item.text !== undefined) {
              if (typeof item.text !== "string") {
                throw new Error(
                  `a sub item's text must be a string, got ${describeValue(item.text)}`,
                );
              }
              items.push(item.text);
              continue;
            }
            if (typeof item.path !== "string") {
              throw new Error("a sub item needs text or a path");
            }
            const target = resolveRootPath(state.sources.baseDir, item.path, "sub item path");
            if (!target.ok) throw new Error(target.refusal);
            if (firstPath === undefined) firstPath = target.rel;
            const offset = readField(item.offset, "sub item offset", 0, 0, Number.MAX_SAFE_INTEGER);
            const startedAt = performance.now();
            const page = budgetedPage(state, target, offset, state.limits.maxPageBytes);
            state.rows.push({
              kind: "pages",
              path: target.rel,
              bytes: page.bytes,
              durationMs: Math.round(performance.now() - startedAt),
              status: "ok",
            });
            items.push(page.text);
          }
          if (firstPath !== undefined) base.path = firstPath;

          if (state.budget.leafCallsLeft <= 0) {
            throw new Error(
              `the leaf call budget is spent: max_leaf_calls ${state.limits.maxLeafCalls} leaf calls were made in this call and none are left`,
            );
          }
          const userPrompt = buildLeafPrompt(question, items);
          const estimate = estimateTokens(LEAF_SYSTEM_PROMPT.length + userPrompt.length);
          const cap = Math.min(state.budget.leafInputTokensLeft, LEAF_CALL_INPUT_CAP_TOKENS);
          if (estimate > cap) {
            throw new Error(
              `this leaf call would send about ${estimate} input tokens, above the cap of ${cap} ` +
                `(the smaller of the ${LEAF_CALL_INPUT_CAP_TOKENS}-token per-call cap and the ${state.budget.leafInputTokensLeft} leaf input tokens left); nothing was called`,
            );
          }
          state.budget.leafCallsLeft -= 1;

          const signals = [state.signal, context.signal].filter(
            (entry): entry is AbortSignal => entry !== undefined,
          );
          const signal =
            signals.length === 0
              ? undefined
              : signals.length === 1
                ? signals[0]
                : AbortSignal.any(signals);
          const outcome = await state.leafCaller(
            {
              question,
              items,
              userPrompt,
              systemPrompt: LEAF_SYSTEM_PROMPT,
              maxTokens,
              ...(signal === undefined ? {} : { signal }),
            },
            state.ctx,
          );
          if (outcome.error !== undefined) {
            throw new Error(`the leaf model call failed: ${outcome.error}`);
          }
          const reported = outcome.usage?.input;
          const spent =
            typeof reported === "number" && Number.isFinite(reported) && reported > 0
              ? reported
              : estimate;
          state.budget.leafInputTokensLeft = Math.max(0, state.budget.leafInputTokensLeft - spent);
          addLeafUsage(state.usage, outcome.usage, spent);
          const json = firstJsonObject(outcome.text ?? "");
          return {
            answer: outcome.text ?? "",
            ...(json === undefined ? {} : { json }),
            model: outcome.model,
            usage: outcome.usage ?? {},
          };
        },
        (value) => ({ model: value.model, usage: value.usage }),
      );
    },
  };
}

function budgetGlobal(state: RlmGlobalState): CodemodeTool {
  return {
    name: "rlm.budget",
    spread: true,
    description:
      "What is left of this call's budget: {pages_left, leaf_calls_left, leaf_input_tokens_left, ms_left}.",
    execute: () => budgetView(state.budget, state.msLeft()),
  };
}

/** The five host globals, in the order they are registered. */
export function createRlmGlobals(state: RlmGlobalState): CodemodeTool[] {
  return [
    sourcesGlobal(state),
    pagesGlobal(state),
    searchGlobal(state),
    subGlobal(state),
    budgetGlobal(state),
  ];
}
