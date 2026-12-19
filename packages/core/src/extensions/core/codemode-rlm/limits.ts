/**
 * The limits one `rlm` call runs under, and the budget its script spends.
 *
 * Every number is enforced on the host before the action it bounds. The tool's
 * own parameters are checked against these bounds and refused with the bound
 * named (`readLimit`), never clamped: a call that asked for 5,000 pages runs or
 * fails saying 2,000 is the most, and a call that asked for 1.5 pages fails
 * saying an integer was required. A script's call is refused with the limit
 * and what is left of it, so the error text names the budget it spent.
 */

/** Bytes one page may hold when the caller names no limit. */
export const DEFAULT_MAX_PAGE_BYTES = 262144;
/** The largest `limit` a page may be asked for. */
export const MAX_PAGE_BYTES = 4194304;
/**
 * The smallest page a caller may ask for. A UTF-8 character is at most four
 * bytes, so a limit of four or more holds one whole character from any
 * character boundary, and a page therefore always moves the offset forward.
 */
export const MIN_PAGE_BYTES = 4;

export const DEFAULT_MAX_PAGES = 200;
export const MAX_PAGES = 2000;

export const DEFAULT_MAX_LEAF_CALLS = 20;
export const MAX_LEAF_CALLS = 200;

export const DEFAULT_MAX_LEAF_INPUT_TOKENS = 1_000_000;
export const MAX_LEAF_INPUT_TOKENS = 4_000_000;

/**
 * Ceiling on the input tokens one leaf call may send, whatever the remaining
 * budget is. A leaf call is one model request; the per-call cap keeps a single
 * request from growing to the whole budget at once.
 */
export const LEAF_CALL_INPUT_CAP_TOKENS = 200_000;

export const DEFAULT_LEAF_MAX_TOKENS = 1024;
export const MAX_LEAF_MAX_TOKENS = 8192;

export const DEFAULT_TIMEOUT_MS = 600_000;
export const MAX_TIMEOUT_MS = 3_600_000;

export const DEFAULT_MAX_OUTPUT_TOKENS = 10_000;
export const MAX_MAX_OUTPUT_TOKENS = 100_000;

/** The estimate: four characters per token, for input estimates and output bounding alike. */
export const CHARS_PER_TOKEN = 4;

/** The most sources one call may expose; a walk that hits it reports truncation. */
export const MAX_SOURCES = 20_000;

/** Bytes read from the start of a file to decide whether it is text. */
export const BINARY_PROBE_BYTES = 8192;

export const DEFAULT_SEARCH_LIMIT = 200;
export const MAX_SEARCH_LIMIT = 5000;
export const DEFAULT_SEARCH_WINDOW = 120;
export const MAX_SEARCH_WINDOW = 1000;
export const DEFAULT_MAX_SCAN_BYTES = 64 * 1024 * 1024;
export const MAX_MAX_SCAN_BYTES = 1024 * 1024 * 1024;

/** Heap ceiling for one script's VM. Overruns fail inside the script as an out-of-memory error. */
export const MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;

/** How long a call waits for a free sandbox slot before failing. */
export const SANDBOX_SLOT_WAIT_MS = 60_000;

export interface RlmLimits {
  maxPages: number;
  maxPageBytes: number;
  maxLeafCalls: number;
  maxLeafInputTokens: number;
  timeoutMs: number;
  leafModel?: string;
}

/** The counts a script spends as it works. One budget per tool call. */
export interface RlmBudget {
  pagesLeft: number;
  leafCallsLeft: number;
  leafInputTokensLeft: number;
}

/** What `rlm.budget()` answers. */
export interface RlmBudgetView {
  pages_left: number;
  leaf_calls_left: number;
  leaf_input_tokens_left: number;
  ms_left: number;
}

export function createBudget(limits: RlmLimits): RlmBudget {
  return {
    pagesLeft: limits.maxPages,
    leafCallsLeft: limits.maxLeafCalls,
    leafInputTokensLeft: limits.maxLeafInputTokens,
  };
}

export function budgetView(budget: RlmBudget, msLeft: number): RlmBudgetView {
  return {
    pages_left: budget.pagesLeft,
    leaf_calls_left: budget.leafCallsLeft,
    leaf_input_tokens_left: budget.leafInputTokensLeft,
    ms_left: Math.max(0, Math.round(msLeft)),
  };
}

/** Estimated tokens for `chars` characters: characters / 4, rounded up. */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** A value as an error message names it: numbers and strings as written, others by type. */
export function describeValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null)
    return String(value);
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}

export type LimitRead = { ok: true; value: number } | { ok: false; refusal: string; kind: string };

/**
 * Read one bounded integer, or refuse it naming the bound. An absent value
 * takes `fallback`; anything else that is not an integer inside
 * `[min, max]` is refused rather than clamped, so the caller learns which
 * bound it crossed.
 */
export function readLimit(
  name: string,
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): LimitRead {
  if (value === undefined || value === null) return { ok: true, value: fallback };
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    return {
      ok: false,
      kind: name,
      refusal: `${name} must be an integer, got ${describeValue(value)}; ${name} runs from ${min} to ${max}`,
    };
  }
  if (value < min || value > max) {
    return {
      ok: false,
      kind: name,
      refusal: `${name} ${value} is outside the bound: ${name} runs from ${min} to ${max}`,
    };
  }
  return { ok: true, value };
}
