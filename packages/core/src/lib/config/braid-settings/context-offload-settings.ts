/**
 * Context offload readers: the age/size-based stale toolResult offload and
 * the emergency context-window offload, with their defaults and resolvers.
 */

import { createLogger } from "../../core/logger.js";
import type { ContextEmergencyOffloadSettings, StaleToolResultOffloadSettings } from "./types.js";
import { readSettings } from "./read-settings.js";

const _log = createLogger("braid-settings");

// ── stale toolResult offload (braid.context.staleToolResultOffload) ────

/**
 * Sane defaults for the optional staleToolResultOffload params (defined next
 * to the schema per the design contract). Investigation suggests a size
 * floor of ~4k chars and a keep-recent window of ~20 calls; stalenessTurns
 * adds a conservative age policy above the guard; maxOffloadCharsPerRun
 * bounds the per-request rewrite to 64k chars.
 */
export const STALE_TOOL_RESULT_OFFLOAD_DEFAULTS = {
  enabled: false,
  minChars: 4_000,
  stalenessTurns: 40,
  keepRecentTurns: 20,
  maxOffloadCharsPerRun: 65_536,
} as const;

/** The validated, effective staleToolResultOffload config. */
export interface ResolvedStaleToolResultOffloadConfig {
  enabled: boolean;
  minChars: number;
  stalenessTurns: number;
  keepRecentTurns: number;
  maxOffloadCharsPerRun: number;
}

/** Warned once per process about an invalid braid.context.staleToolResultOffload. */
let _warnedInvalidStaleToolResultOffload = false;

function _warnInvalidStaleToolResultOffload(value: unknown): void {
  if (_warnedInvalidStaleToolResultOffload) return;
  _warnedInvalidStaleToolResultOffload = true;
  _log.warn(
    "Invalid braid.context.staleToolResultOffload in settings.json - ignoring " +
      "invalid fields and using defaults (offloader stays OFF unless enabled is true).",
    { value },
  );
}

/**
 * Pure resolver for the braid.context.staleToolResultOffload block.
 * Absent → all defaults (enabled: false). Non-object shape, or any field
 * violating its type/range, falls back to that field's default; the FIRST
 * invalid input also emits a once-per-process warning (mirrors the
 * log-once pattern). Kept pure so the default merge is unit-testable without
 * touching live settings.json.
 */
export function resolveStaleToolResultOffloadConfig(
  raw: unknown,
): ResolvedStaleToolResultOffloadConfig {
  const defaults: ResolvedStaleToolResultOffloadConfig = STALE_TOOL_RESULT_OFFLOAD_DEFAULTS;
  if (raw === undefined) {
    return {
      enabled: defaults.enabled,
      minChars: defaults.minChars,
      stalenessTurns: defaults.stalenessTurns,
      keepRecentTurns: defaults.keepRecentTurns,
      maxOffloadCharsPerRun: defaults.maxOffloadCharsPerRun,
    };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    _warnInvalidStaleToolResultOffload(raw);
    return {
      enabled: defaults.enabled,
      minChars: defaults.minChars,
      stalenessTurns: defaults.stalenessTurns,
      keepRecentTurns: defaults.keepRecentTurns,
      maxOffloadCharsPerRun: defaults.maxOffloadCharsPerRun,
    };
  }
  const r = raw as StaleToolResultOffloadSettings;
  const d: ResolvedStaleToolResultOffloadConfig = STALE_TOOL_RESULT_OFFLOAD_DEFAULTS;
  let invalid = false;
  let enabled = d.enabled;
  if (typeof r.enabled === "boolean") {
    enabled = r.enabled;
  } else if (r.enabled !== undefined) {
    invalid = true;
  }
  let minChars = d.minChars;
  if (typeof r.minChars === "number" && Number.isFinite(r.minChars) && r.minChars >= 0) {
    minChars = r.minChars;
  } else if (r.minChars !== undefined) {
    invalid = true;
  }
  let stalenessTurns = d.stalenessTurns;
  if (
    typeof r.stalenessTurns === "number" &&
    Number.isInteger(r.stalenessTurns) &&
    r.stalenessTurns >= 1
  ) {
    stalenessTurns = r.stalenessTurns;
  } else if (r.stalenessTurns !== undefined) {
    invalid = true;
  }
  let keepRecentTurns = d.keepRecentTurns;
  if (
    typeof r.keepRecentTurns === "number" &&
    Number.isInteger(r.keepRecentTurns) &&
    r.keepRecentTurns >= 0
  ) {
    keepRecentTurns = r.keepRecentTurns;
  } else if (r.keepRecentTurns !== undefined) {
    invalid = true;
  }
  let maxOffloadCharsPerRun = d.maxOffloadCharsPerRun;
  if (
    typeof r.maxOffloadCharsPerRun === "number" &&
    Number.isFinite(r.maxOffloadCharsPerRun) &&
    r.maxOffloadCharsPerRun >= 1
  ) {
    maxOffloadCharsPerRun = r.maxOffloadCharsPerRun;
  } else if (r.maxOffloadCharsPerRun !== undefined) {
    invalid = true;
  }
  if (invalid) _warnInvalidStaleToolResultOffload(raw);
  return { enabled, minChars, stalenessTurns, keepRecentTurns, maxOffloadCharsPerRun };
}

/**
 * Read the effective staleToolResultOffload config from settings.json, fresh
 * on every call (no caching), like the other readers. Default: all defaults
 * with enabled=false (the offloader is a no-op unless the owner opts in).
 */
export function getStaleToolResultOffloadConfig(): ResolvedStaleToolResultOffloadConfig {
  return resolveStaleToolResultOffloadConfig(readSettings().braid?.context?.staleToolResultOffload);
}

// ── emergency context-window offload (braid.context.contextEmergencyOffload) ──

/**
 * Defaults for the P0-A emergency offloader. The size floor matches the P0-B
 * capture cap (256KB): below that, a 413 is not caused by this class of blob.
 * Per-run budget of 1MB chars covers several oversized results in one pass.
 * keepRecentTurns=1: the immediately-latest toolResult stays visible so the
 * agent keeps the freshest decision evidence; everything older is fair game
 * in an emergency (sendability outranks recency, and the flush is lossless).
 */
export const CONTEXT_EMERGENCY_OFFLOAD_DEFAULTS = {
  enabled: true,
  minChars: 262_144,
  maxCharsPerRun: 1_048_576,
  keepRecentTurns: 1,
} as const;

/** The validated, effective contextEmergencyOffload config. */
export interface ResolvedContextEmergencyOffloadConfig {
  enabled: boolean;
  minChars: number;
  maxCharsPerRun: number;
  keepRecentTurns: number;
}

/** Warned once per process about an invalid braid.context.contextEmergencyOffload. */
let _warnedInvalidContextEmergencyOffload = false;

function _warnInvalidContextEmergencyOffload(value: unknown): void {
  if (_warnedInvalidContextEmergencyOffload) return;
  _warnedInvalidContextEmergencyOffload = true;
  _log.warn(
    "Invalid braid.context.contextEmergencyOffload in settings.json - ignoring " +
      "invalid fields and using defaults (emergency offload stays ON unless " +
      "enabled is explicitly false).",
    { value },
  );
}

/**
 * Pure resolver for the braid.context.contextEmergencyOffload block.
 * Absent → all defaults (enabled: true — the 413 fix must be active by
 * default). Non-object shape, or any field violating its type/range, falls
 * back to that field's default; the FIRST invalid input also emits a
 * once-per-process warning (mirrors the log-once pattern). Kept pure so
 * the default merge is unit-testable without touching live settings.json.
 */
export function resolveContextEmergencyOffloadConfig(
  raw: unknown,
): ResolvedContextEmergencyOffloadConfig {
  const defaults: ResolvedContextEmergencyOffloadConfig = CONTEXT_EMERGENCY_OFFLOAD_DEFAULTS;
  if (raw === undefined) {
    return { ...defaults };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    _warnInvalidContextEmergencyOffload(raw);
    return { ...defaults };
  }
  const r = raw as ContextEmergencyOffloadSettings;
  const d: ResolvedContextEmergencyOffloadConfig = CONTEXT_EMERGENCY_OFFLOAD_DEFAULTS;
  let invalid = false;
  let enabled = d.enabled;
  if (typeof r.enabled === "boolean") {
    enabled = r.enabled;
  } else if (r.enabled !== undefined) {
    invalid = true;
  }
  let minChars = d.minChars;
  if (typeof r.minChars === "number" && Number.isFinite(r.minChars) && r.minChars >= 1) {
    minChars = r.minChars;
  } else if (r.minChars !== undefined) {
    invalid = true;
  }
  let maxCharsPerRun = d.maxCharsPerRun;
  if (
    typeof r.maxCharsPerRun === "number" &&
    Number.isFinite(r.maxCharsPerRun) &&
    r.maxCharsPerRun >= minChars
  ) {
    maxCharsPerRun = r.maxCharsPerRun;
  } else if (r.maxCharsPerRun !== undefined) {
    invalid = true;
  }
  let keepRecentTurns = d.keepRecentTurns;
  if (
    typeof r.keepRecentTurns === "number" &&
    Number.isInteger(r.keepRecentTurns) &&
    r.keepRecentTurns >= 0
  ) {
    keepRecentTurns = r.keepRecentTurns;
  } else if (r.keepRecentTurns !== undefined) {
    invalid = true;
  }
  if (invalid) _warnInvalidContextEmergencyOffload(raw);
  return { enabled, minChars, maxCharsPerRun, keepRecentTurns };
}

/**
 * Read the effective contextEmergencyOffload config from settings.json, fresh
 * on every call (no caching), like the other readers. Default: enabled=true.
 */
export function getContextEmergencyOffloadConfig(): ResolvedContextEmergencyOffloadConfig {
  return resolveContextEmergencyOffloadConfig(
    readSettings().braid?.context?.contextEmergencyOffload,
  );
}
