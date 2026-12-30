/**
 * Error notice outage latch - per-session, per-error-class suppression with
 * exponential backoff.
 *
 * A provider outage produces a run-ending error on every retry. Emitting the
 * same notice for every retry repeated one warning many times without any
 * state change. Each error class keeps its own latch: the first notice emits
 * immediately, later notices wait out a backoff window that doubles on each
 * consecutive emission (capped), and a successful assistant turn clears every
 * latch so a fresh outage speaks at once.
 */

export type ErrorNoticeClass = "network" | "rate_limit" | "server_error" | "auth" | "api";

export interface ErrorNoticeLatchEntry {
  class: ErrorNoticeClass;
  count: number;
  firstAt: number;
  lastEmittedAt: number;
  backoffMs: number;
  suppressedSinceEmit: number;
}

export interface ErrorNoticeLatchState {
  entries: Record<string, ErrorNoticeLatchEntry>;
}

export const ERROR_NOTICE_BASE_BACKOFF_MS = 5 * 60_000;
export const ERROR_NOTICE_MAX_BACKOFF_MS = 30 * 60_000;
const ERROR_NOTICE_MAX_CHARS = 400;

export function createErrorNoticeLatchState(): ErrorNoticeLatchState {
  return { entries: {} };
}

export function classifyErrorNoticeClass(errorType: string): ErrorNoticeClass {
  switch (
    String(errorType ?? "")
      .trim()
      .toLowerCase()
  ) {
    case "network":
      return "network";
    case "rate_limit":
    case "rate-limit":
      return "rate_limit";
    case "server_error":
    case "server-error":
      return "server_error";
    case "auth":
      return "auth";
    default:
      return "api";
  }
}

/**
 * Consult and update one class latch. Returns whether a notice should emit and
 * how many notices of this class were suppressed since the previous emission.
 */
export function evaluateErrorNotice(
  state: ErrorNoticeLatchState,
  errorType: string,
  nowMs: number,
): { emit: boolean; clazz: ErrorNoticeClass; suppressedCount: number } {
  const clazz = classifyErrorNoticeClass(errorType);
  const existing = state.entries[clazz];
  if (!existing) {
    state.entries[clazz] = {
      class: clazz,
      count: 1,
      firstAt: nowMs,
      lastEmittedAt: nowMs,
      backoffMs: ERROR_NOTICE_BASE_BACKOFF_MS,
      suppressedSinceEmit: 0,
    };
    return { emit: true, clazz, suppressedCount: 0 };
  }
  existing.count += 1;
  if (nowMs - existing.lastEmittedAt < existing.backoffMs) {
    existing.suppressedSinceEmit += 1;
    return { emit: false, clazz, suppressedCount: existing.suppressedSinceEmit };
  }
  const suppressedCount = existing.suppressedSinceEmit;
  existing.lastEmittedAt = nowMs;
  existing.backoffMs = Math.min(ERROR_NOTICE_MAX_BACKOFF_MS, existing.backoffMs * 2);
  existing.suppressedSinceEmit = 0;
  return { emit: true, clazz, suppressedCount };
}

export function clearErrorNoticeLatches(state: ErrorNoticeLatchState): void {
  for (const key of Object.keys(state.entries)) delete state.entries[key];
}

/** A completed assistant turn delivered a response rather than a provider error. */
export function isSuccessfulAssistantTurn(lastAssistant: unknown): boolean {
  if (!lastAssistant || typeof lastAssistant !== "object") return false;
  const stopReason = (lastAssistant as { stopReason?: unknown }).stopReason;
  return (
    stopReason === "stop" ||
    stopReason === "length" ||
    stopReason === "toolUse" ||
    stopReason === "tool_call" ||
    stopReason === "end_turn"
  );
}

function cleanDetail(finalError: string): string {
  const compact = String(finalError ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!compact) return "Unknown error";
  return compact.length > 100 ? `${compact.slice(0, 99)}...` : compact;
}

export function formatErrorNotice(
  clazz: ErrorNoticeClass,
  finalError: string,
  suppressedCount: number,
): string {
  let msg: string;
  if (clazz === "rate_limit") {
    msg = "Rate limit ended the run. Switch model with /model or wait.";
  } else if (clazz === "server_error") {
    msg = `Server error ended the run (${cleanDetail(finalError)}). Provider may be overloaded.`;
  } else if (clazz === "network") {
    msg = "Network error ended the run. Check your connection.";
  } else if (clazz === "auth") {
    msg = "Auth error ended the run. Check API keys.";
  } else {
    msg = `API error ended the run: ${cleanDetail(finalError)}.`;
  }
  const suppressed =
    suppressedCount > 0
      ? ` (${suppressedCount} similar notice${suppressedCount === 1 ? "" : "s"} suppressed)`
      : "";
  const body =
    `## [warn] ${msg}${suppressed}\n\n` +
    `Do not store transient provider errors in long-term memory. Continue the task; ` +
    `switch with /model only if the route keeps failing after retries.`;
  return body.length <= ERROR_NOTICE_MAX_CHARS
    ? body
    : `${body.slice(0, ERROR_NOTICE_MAX_CHARS - 3)}...`;
}
