/**
 * Wake and session-breaker readers: the wake-retry redelivery cap, the
 * terminal-error and route-failure wake breakers, the wake-delivery stall
 * alert, and the pi-core retry hold window.
 */

import { createLogger } from "../../core/logger.js";
import { readSettings } from "./read-settings.js";

const _log = createLogger("braid-settings");

// ── wake-retry redelivery cap (braid.timers.maxWakeAttempts) ─────────

/** Default redelivery bound for a failed wake fire. */
export const MAX_WAKE_ATTEMPTS_DEFAULT = 3;

/** Upper bound for the braid.timers.maxWakeAttempts setting. */
export const MAX_WAKE_ATTEMPTS_MAX = 10;

/** Warned once per process about an invalid braid.timers.maxWakeAttempts. */
let _warnedInvalidMaxWakeAttempts = false;

function _warnInvalidMaxWakeAttempts(value: unknown): void {
  if (_warnedInvalidMaxWakeAttempts) return;
  _warnedInvalidMaxWakeAttempts = true;
  _log.warn(
    "Invalid braid.timers.maxWakeAttempts in settings.json - ignoring and " +
      `using the default (${MAX_WAKE_ATTEMPTS_DEFAULT}). Expected an integer 1..${MAX_WAKE_ATTEMPTS_MAX}.`,
    { value },
  );
}

/**
 * Pure resolver for braid.timers.maxWakeAttempts. Absent →
 * MAX_WAKE_ATTEMPTS_DEFAULT; an integer 1..MAX_WAKE_ATTEMPTS_MAX passes
 * through; anything else warns once and falls back to the default. Kept pure
 * so the validation is unit-testable without touching live settings.json.
 */
export function resolveMaxWakeAttempts(raw: unknown): number {
  if (raw === undefined) return MAX_WAKE_ATTEMPTS_DEFAULT;
  if (
    typeof raw === "number" &&
    Number.isInteger(raw) &&
    raw >= 1 &&
    raw <= MAX_WAKE_ATTEMPTS_MAX
  ) {
    return raw;
  }
  _warnInvalidMaxWakeAttempts(raw);
  return MAX_WAKE_ATTEMPTS_DEFAULT;
}

/**
 * Read the effective wake-retry redelivery cap from settings.json, fresh on
 * every call (no caching), like the other readers. Default:
 * MAX_WAKE_ATTEMPTS_DEFAULT (3).
 */
export function getMaxWakeAttempts(): number {
  return resolveMaxWakeAttempts(readSettings().braid?.timers?.maxWakeAttempts);
}

// ── terminal-error wake breaker (braid.session.terminalBreaker) ──────────

/** Default terminal-error count before timer wakes stop starting turns. */
export const TERMINAL_BREAKER_DEFAULT_THRESHOLD = 3;
/** Upper bound for a configured threshold (guards a typo'd huge value). */
export const TERMINAL_BREAKER_THRESHOLD_MAX = 20;

export interface TerminalBreakerConfig {
  /** Master gate. Default true. */
  enabled: boolean;
  /** Terminal-class errors before wakes stop waking. Default 3. */
  threshold: number;
}

/** Warned once per process about an invalid terminalBreaker.threshold. */
let _warnedInvalidTerminalBreakerThreshold = false;

/**
 * Pure resolver for braid.session.terminalBreaker. Absent block ⇒ default-on
 * with threshold 3. `enabled: false` ⇒ the gate is off. A threshold that is
 * not an integer 1..TERMINAL_BREAKER_THRESHOLD_MAX warns once and falls back
 * to the default. Kept pure so the validation is unit-testable without
 * touching live settings.json.
 */
export function resolveTerminalBreaker(raw: unknown): TerminalBreakerConfig {
  if (raw === undefined || raw === null || typeof raw !== "object") {
    return { enabled: true, threshold: TERMINAL_BREAKER_DEFAULT_THRESHOLD };
  }
  const block = raw as { enabled?: unknown; threshold?: unknown };
  const enabled = block.enabled !== false;
  const threshold = block.threshold;
  if (threshold === undefined) {
    return { enabled, threshold: TERMINAL_BREAKER_DEFAULT_THRESHOLD };
  }
  if (
    typeof threshold === "number" &&
    Number.isInteger(threshold) &&
    threshold >= 1 &&
    threshold <= TERMINAL_BREAKER_THRESHOLD_MAX
  ) {
    return { enabled, threshold };
  }
  if (!_warnedInvalidTerminalBreakerThreshold) {
    _warnedInvalidTerminalBreakerThreshold = true;
    _log.warn(
      "Invalid braid.session.terminalBreaker.threshold in settings.json - ignoring and " +
        `using the default (${TERMINAL_BREAKER_DEFAULT_THRESHOLD}). Expected an integer 1..${TERMINAL_BREAKER_THRESHOLD_MAX}.`,
      { value: threshold },
    );
  }
  return { enabled, threshold: TERMINAL_BREAKER_DEFAULT_THRESHOLD };
}

/**
 * Read the effective terminal-error wake-breaker config from settings.json,
 * fresh on every call (no caching), like the other readers. The wake path
 * reads this once per fire.
 */
export function getTerminalBreakerConfig(): TerminalBreakerConfig {
  return resolveTerminalBreaker(readSettings().braid?.session?.terminalBreaker);
}

// ── route-failure wake breaker (braid.session.routeBreaker) ────────────

/** Default provider-failure count before self-started turns park. */
export const ROUTE_BREAKER_DEFAULT_THRESHOLD = 3;
/** Upper bound for a configured threshold (guards a typo'd huge value). */
export const ROUTE_BREAKER_THRESHOLD_MAX = 20;
/**
 * Default cadence of the single released turn while the latch stays open.
 * One hour: long enough that a parked session does not spend a call per
 * retry against a route that is failing every time, short enough that an
 * owner who never touches the session still gets an automatic attempt.
 */
export const ROUTE_BREAKER_DEFAULT_FLOOR_MS = 3_600_000;
/** Bounds on a configured floor: below the slowest retry cadence it would
 *  release a turn per retry; above a day it stops being a floor at all. */
export const ROUTE_BREAKER_FLOOR_MIN_MS = 60_000;
export const ROUTE_BREAKER_FLOOR_MAX_MS = 86_400_000;

export interface RouteBreakerConfig {
  /** Master gate. Default true. */
  enabled: boolean;
  /** Provider failures since the last successful call before wakes park. */
  threshold: number;
  /** The one released turn's cadence while the latch stays open. */
  floorMs: number;
}

/** Warned once per process about an invalid routeBreaker field. */
let _warnedInvalidRouteBreaker = false;

/** Once-per-process warning for an ignored routeBreaker value. */
function _warnInvalidRouteBreaker(field: "threshold" | "floorMs", value: unknown): void {
  if (_warnedInvalidRouteBreaker) return;
  _warnedInvalidRouteBreaker = true;
  const expected =
    field === "threshold"
      ? `an integer 1..${ROUTE_BREAKER_THRESHOLD_MAX}`
      : `an integer ${ROUTE_BREAKER_FLOOR_MIN_MS}..${ROUTE_BREAKER_FLOOR_MAX_MS} (ms)`;
  const fallback =
    field === "threshold" ? ROUTE_BREAKER_DEFAULT_THRESHOLD : ROUTE_BREAKER_DEFAULT_FLOOR_MS;
  _log.warn(
    `Invalid braid.session.routeBreaker in settings.json - ignoring ${field} and ` +
      `using the default (${fallback}). Expected ${expected}.`,
    { field, value },
  );
}

/**
 * Pure resolver for braid.session.routeBreaker. Absent block ⇒ default-on with
 * threshold 3 and a 1h floor. `enabled: false` ⇒ the breaker is inert. A
 * threshold or floor that is not a valid integer in range warns once and
 * falls back to its default; a non-object block counts as absent. Kept pure
 * so the validation is unit-testable without touching live settings.json.
 */
export function resolveRouteBreaker(raw: unknown): RouteBreakerConfig {
  const defaults: RouteBreakerConfig = {
    enabled: true,
    threshold: ROUTE_BREAKER_DEFAULT_THRESHOLD,
    floorMs: ROUTE_BREAKER_DEFAULT_FLOOR_MS,
  };
  if (raw === undefined || raw === null || typeof raw !== "object") return defaults;
  const block = raw as { enabled?: unknown; threshold?: unknown; floorMs?: unknown };
  const enabled = block.enabled !== false;
  let threshold = defaults.threshold;
  if (block.threshold !== undefined) {
    const v = block.threshold;
    if (
      typeof v === "number" &&
      Number.isInteger(v) &&
      v >= 1 &&
      v <= ROUTE_BREAKER_THRESHOLD_MAX
    ) {
      threshold = v;
    } else {
      _warnInvalidRouteBreaker("threshold", v);
    }
  }
  let floorMs = defaults.floorMs;
  if (block.floorMs !== undefined) {
    const v = block.floorMs;
    if (
      typeof v === "number" &&
      Number.isInteger(v) &&
      v >= ROUTE_BREAKER_FLOOR_MIN_MS &&
      v <= ROUTE_BREAKER_FLOOR_MAX_MS
    ) {
      floorMs = v;
    } else {
      _warnInvalidRouteBreaker("floorMs", v);
    }
  }
  return { enabled, threshold, floorMs };
}

/**
 * Read the effective route-failure wake-breaker config from settings.json,
 * fresh on every call (no caching), like the other readers. The predicate and
 * the feed read this once per call; the floor's clock leans on it, so a
 * runtime change takes effect on the next turn-start question.
 */
export function getRouteBreakerConfig(): RouteBreakerConfig {
  return resolveRouteBreaker(readSettings().braid?.session?.routeBreaker);
}

// ── wake-delivery stall alert (braid.timers.wakeAlert) ───────────────

/** Default wake-delivery alerting: on, page after 2 outcome timeouts. */
export const WAKE_DELIVERY_ALERT_DEFAULT: WakeDeliveryAlertConfig = {
  mode: "on",
  outcomeTimeouts: 2,
};

/** Upper bound for the outcome-timeout page threshold. */
export const WAKE_ALERT_OUTCOME_TIMEOUTS_MAX = 10;

export interface WakeDeliveryAlertConfig {
  /** "off" disables the timer→watchdog feed entirely. */
  mode: "on" | "off";
  /** Outcome timeouts for ONE fire before the early stall page. */
  outcomeTimeouts: number;
}

/** Warned once per process about an invalid braid.timers.wakeAlert. */
let _warnedInvalidWakeAlert = false;

function _warnInvalidWakeAlert(value: unknown): void {
  if (_warnedInvalidWakeAlert) return;
  _warnedInvalidWakeAlert = true;
  _log.warn(
    "Invalid braid.timers.wakeAlert in settings.json - ignoring it and using " +
      `the defaults (mode ${WAKE_DELIVERY_ALERT_DEFAULT.mode}, outcomeTimeouts ` +
      `${WAKE_DELIVERY_ALERT_DEFAULT.outcomeTimeouts}). Expected { mode: "on" | "off", ` +
      `outcomeTimeouts: integer 2..${WAKE_ALERT_OUTCOME_TIMEOUTS_MAX} }.`,
    { value },
  );
}

/**
 * Pure resolver for braid.timers.wakeAlert. Absent → defaults; mode
 * "on"/"off" passes through; outcomeTimeouts must be an integer 2..MAX (1
 * would page on every normal long turn — the flood the 240s outcome window
 * exists to prevent). An invalid present value warns once and falls back to
 * the default for that field. Kept pure so the validation is unit-testable
 * without touching live settings.json.
 */
export function resolveWakeDeliveryAlertConfig(raw: unknown): WakeDeliveryAlertConfig {
  const cfg: WakeDeliveryAlertConfig = { ...WAKE_DELIVERY_ALERT_DEFAULT };
  if (raw === undefined) return cfg;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    _warnInvalidWakeAlert(raw);
    return cfg;
  }
  const r = raw as Record<string, unknown>;
  if (r.mode === "on" || r.mode === "off") cfg.mode = r.mode;
  else if (r.mode !== undefined) _warnInvalidWakeAlert(raw);
  const t = r.outcomeTimeouts;
  if (
    typeof t === "number" &&
    Number.isInteger(t) &&
    t >= 2 &&
    t <= WAKE_ALERT_OUTCOME_TIMEOUTS_MAX
  ) {
    cfg.outcomeTimeouts = t;
  } else if (t !== undefined) {
    _warnInvalidWakeAlert(raw);
  }
  return cfg;
}

/**
 * Read the effective wake-delivery alert config from settings.json, fresh on
 * every call (no caching), like the other readers. Default: mode "on",
 * outcomeTimeouts 2.
 */
export function getWakeDeliveryAlertConfig(): WakeDeliveryAlertConfig {
  return resolveWakeDeliveryAlertConfig(readSettings().braid?.timers?.wakeAlert);
}

// ── pi-core auto-retry budget (top-level `retry` key) ─────────────────

/** Upper bound for the wake-retry hold window (a hold must stay bounded). */
export const WAKE_RETRY_HOLD_MAX_MS = 300_000;

/**
 * Pure resolver for the wake-retry hold window: pi-core auto-retries a
 * retryable provider failure inside the SAME run with backoff
 * `baseDelayMs * 2^attempt` up to maxRetries (settings-manager
 * .getRetrySettings defaults: 2000ms, 3 retries). The hold window mirrors
 * that budget: baseDelayMs * 2^maxRetries (16s with pi-core defaults),
 * clamped to [0, WAKE_RETRY_HOLD_MAX_MS]. Kept pure for unit-testability.
 */
export function resolveWakeRetryHoldMs(raw?: {
  maxRetries?: number;
  baseDelayMs?: number;
}): number {
  const maxRetries =
    typeof raw?.maxRetries === "number" && Number.isFinite(raw.maxRetries) && raw.maxRetries >= 0
      ? Math.floor(raw.maxRetries)
      : 3;
  const baseDelayMs =
    typeof raw?.baseDelayMs === "number" && Number.isFinite(raw.baseDelayMs) && raw.baseDelayMs >= 0
      ? raw.baseDelayMs
      : 2000;
  const budget = baseDelayMs * 2 ** Math.min(maxRetries, 16);
  return Math.min(Math.max(Math.floor(budget), 0), WAKE_RETRY_HOLD_MAX_MS);
}

/**
 * The effective wake-retry hold window, read fresh on every call (no
 * caching): pi-core's `retry` budget from settings.json, clamped.
 */
export function getWakeRetryHoldMs(): number {
  return resolveWakeRetryHoldMs(readSettings().retry);
}
