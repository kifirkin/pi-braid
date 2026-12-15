/**
 * Context lifecycle readers: the capture-time toolResult size cap, image
 * age-out, and the usage-driven auto-arm of a slide compaction, with their
 * defaults and resolvers.
 */

import { createLogger } from "../../core/logger.js";
import type { AutoCompactSettings, ImageAgeSettings, ToolResultSizeCapSettings } from "./types.js";
import { readSettings } from "./read-settings.js";

const _log = createLogger("braid-settings");

// ── capture-time toolResult size cap (braid.context.toolResultSizeCap) ─

/**
 * Defaults for the P0-B capture cap: 256KB (chars) — a blob over this is a
 * screenshot/base64-class payload that never belongs in context. Default ON:
 * capture-time substitution is lossless (full content flushed to disk first)
 * and strictly cheaper than the 413 loops it prevents.
 */
export const TOOL_RESULT_SIZE_CAP_DEFAULTS = {
  enabled: true,
  maxChars: 262_144,
} as const;

/** The validated, effective toolResultSizeCap config. */
export interface ResolvedToolResultSizeCapConfig {
  enabled: boolean;
  maxChars: number;
}

/** Warned once per process about an invalid braid.context.toolResultSizeCap. */
let _warnedInvalidToolResultSizeCap = false;

function _warnInvalidToolResultSizeCap(value: unknown): void {
  if (_warnedInvalidToolResultSizeCap) return;
  _warnedInvalidToolResultSizeCap = true;
  _log.warn(
    "Invalid braid.context.toolResultSizeCap in settings.json - ignoring " +
      "invalid fields and using defaults (capture cap stays ON unless " +
      "enabled is explicitly false).",
    { value },
  );
}

/**
 * Pure resolver for the braid.context.toolResultSizeCap block.
 * Absent → all defaults (enabled: true). Non-object shape, or any field
 * violating its type/range, falls back to that field's default with a
 * once-per-process warning. Kept pure for unit-testability.
 */
export function resolveToolResultSizeCapConfig(raw: unknown): ResolvedToolResultSizeCapConfig {
  const defaults: ResolvedToolResultSizeCapConfig = TOOL_RESULT_SIZE_CAP_DEFAULTS;
  if (raw === undefined) {
    return { ...defaults };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    _warnInvalidToolResultSizeCap(raw);
    return { ...defaults };
  }
  const r = raw as ToolResultSizeCapSettings;
  const d: ResolvedToolResultSizeCapConfig = TOOL_RESULT_SIZE_CAP_DEFAULTS;
  let invalid = false;
  let enabled = d.enabled;
  if (typeof r.enabled === "boolean") {
    enabled = r.enabled;
  } else if (r.enabled !== undefined) {
    invalid = true;
  }
  let maxChars = d.maxChars;
  if (typeof r.maxChars === "number" && Number.isFinite(r.maxChars) && r.maxChars >= 1) {
    maxChars = r.maxChars;
  } else if (r.maxChars !== undefined) {
    invalid = true;
  }
  if (invalid) _warnInvalidToolResultSizeCap(raw);
  return { enabled, maxChars };
}

/**
 * Read the effective toolResultSizeCap config from settings.json, fresh on
 * every call (no caching), like the other readers. Default: enabled=true.
 */
export function getToolResultSizeCapConfig(): ResolvedToolResultSizeCapConfig {
  return resolveToolResultSizeCapConfig(readSettings().braid?.context?.toolResultSizeCap);
}

// ── image age-out (braid.context.imageAge) ──────────────────────────

/**
 * Defaults for the image age-out. Default ON: the measured failure is an image
 * that fits the cap and therefore rides in every request for the rest of the
 * session (22 image blocks at 514,977 chars were still in the prompt at the
 * last turn of a seven-hour one, every screenshot already a file on disk).
 * turns=20 is the conservative band: a picture stays through the work it was
 * read for, well short of a session, and the way back is one `read` of the file
 * the pointer names.
 */
export const IMAGE_AGE_DEFAULTS = {
  enabled: true,
  turns: 20,
} as const;

/** The validated, effective imageAge config. */
export interface ResolvedImageAgeConfig {
  enabled: boolean;
  turns: number;
}

/** Warned once per process about an invalid braid.context.imageAge. */
let _warnedInvalidImageAge = false;

function _warnInvalidImageAge(value: unknown): void {
  if (_warnedInvalidImageAge) return;
  _warnedInvalidImageAge = true;
  _log.warn(
    "Invalid braid.context.imageAge in settings.json - ignoring " +
      "invalid fields and using defaults (age-out stays ON unless " +
      "enabled is explicitly false).",
    { value },
  );
}

/**
 * Pure resolver for the braid.context.imageAge block.
 * Absent → all defaults (enabled: true). Non-object shape, or any field
 * violating its type/range, falls back to that field's default with a
 * once-per-process warning. Kept pure for unit-testability.
 */
export function resolveImageAgeConfig(raw: unknown): ResolvedImageAgeConfig {
  const defaults: ResolvedImageAgeConfig = IMAGE_AGE_DEFAULTS;
  if (raw === undefined) {
    return { ...defaults };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    _warnInvalidImageAge(raw);
    return { ...defaults };
  }
  const r = raw as ImageAgeSettings;
  const d: ResolvedImageAgeConfig = IMAGE_AGE_DEFAULTS;
  let invalid = false;
  let enabled = d.enabled;
  if (typeof r.enabled === "boolean") {
    enabled = r.enabled;
  } else if (r.enabled !== undefined) {
    invalid = true;
  }
  let turns = d.turns;
  if (typeof r.turns === "number" && Number.isInteger(r.turns) && r.turns >= 1) {
    turns = r.turns;
  } else if (r.turns !== undefined) {
    invalid = true;
  }
  if (invalid) _warnInvalidImageAge(raw);
  return { enabled, turns };
}

/**
 * Read the effective imageAge config from settings.json, fresh on every call
 * (no caching), like the other readers. Default: enabled=true, turns=20.
 */
export function getImageAgeConfig(): ResolvedImageAgeConfig {
  return resolveImageAgeConfig(readSettings().braid?.context?.imageAge);
}

// ── usage-driven auto-arm of a slide compaction (braid.context.contextAutoCompact) ─

/**
 * Defaults for the usage-driven auto-arm. Default ON: an armed cleanup that
 * never lands while a run stays alive is the failure mode this exists to
 * close, and the armed action is the deterministic slide (no LLM call, cut
 * bounded by the keep window). confirmTicks=2 makes "crosses and STAYS there"
 * the arming condition — a transient spike never arms.
 */
export const AUTO_COMPACT_DEFAULTS = {
  enabled: true,
  armPercent: 60,
  confirmTicks: 2,
} as const;

/** The validated, effective contextAutoCompact config. */
export interface ResolvedAutoCompactConfig {
  enabled: boolean;
  armPercent: number;
  confirmTicks: number;
}

/** Warned once per process about an invalid braid.context.contextAutoCompact. */
let _warnedInvalidAutoCompact = false;

function _warnInvalidAutoCompact(value: unknown): void {
  if (_warnedInvalidAutoCompact) return;
  _warnedInvalidAutoCompact = true;
  _log.warn(
    "Invalid braid.context.contextAutoCompact in settings.json - ignoring " +
      "invalid fields and using defaults (auto-arm stays ON unless " +
      "enabled is explicitly false).",
    { value },
  );
}

/**
 * Pure resolver for the braid.context.contextAutoCompact block.
 * Absent → all defaults. Non-object shape, or any field violating its
 * type/range (armPercent must be 1..100, confirmTicks an integer >= 1), falls
 * back to that field's default with a once-per-process warning. Kept pure for
 * unit-testability.
 */
export function resolveAutoCompactConfig(raw: unknown): ResolvedAutoCompactConfig {
  const d: ResolvedAutoCompactConfig = AUTO_COMPACT_DEFAULTS;
  if (raw === undefined) {
    return { ...d };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    _warnInvalidAutoCompact(raw);
    return { ...d };
  }
  const r = raw as AutoCompactSettings;
  let invalid = false;
  let enabled = d.enabled;
  if (typeof r.enabled === "boolean") {
    enabled = r.enabled;
  } else if (r.enabled !== undefined) {
    invalid = true;
  }
  let armPercent = d.armPercent;
  if (
    typeof r.armPercent === "number" &&
    Number.isFinite(r.armPercent) &&
    r.armPercent >= 1 &&
    r.armPercent <= 100
  ) {
    armPercent = r.armPercent;
  } else if (r.armPercent !== undefined) {
    invalid = true;
  }
  let confirmTicks = d.confirmTicks;
  if (
    typeof r.confirmTicks === "number" &&
    Number.isInteger(r.confirmTicks) &&
    r.confirmTicks >= 1
  ) {
    confirmTicks = r.confirmTicks;
  } else if (r.confirmTicks !== undefined) {
    invalid = true;
  }
  if (invalid) _warnInvalidAutoCompact(raw);
  return { enabled, armPercent, confirmTicks };
}

/**
 * Read the effective contextAutoCompact config from settings.json, fresh on
 * every call (no caching), like the other readers. Default: enabled=true.
 */
export function getAutoCompactConfig(): ResolvedAutoCompactConfig {
  return resolveAutoCompactConfig(readSettings().braid?.context?.contextAutoCompact);
}
