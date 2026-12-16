/**
 * The rotation-census store: the record's path resolution, tolerant read,
 * bounded append and atomic temp-and-rename write.
 *
 * A sibling part of the rotation-census module (`./rotation-census.ts` is the
 * entry and re-exports this surface). Every module-level piece of mutable
 * state for the census lives here: the two throttled loggers (`failureLog`,
 * `corruptLog`) and the once-per-process unresolvable-state-directory warning
 * (`warnedNoStateDir`). No other part holds or mutates census state.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { createThrottledLogger } from "./log";
import { homedirAgentDir } from "./state-paths";
import {
  CENSUS_DAYS,
  CENSUS_ROWS_PER_DAY,
  dayKey,
} from "./rotation-census-types";
import type {
  RotationCensus,
  RotationCensusOptions,
  RotationDays,
  RotationInput,
  RotationRow,
} from "./rotation-census-types";

const CENSUS_VERSION = 1;

/** The record's file name, in the same directory as the other state files. */
const FILE_NAME = ".provider-rotation-census.json";

/** ONE throttled line per burst: a failing write must not flood the TUI. */
const failureLog = createThrottledLogger();
const corruptLog = createThrottledLogger();
/** Said once per process: an unresolvable state directory is a standing fact. */
let warnedNoStateDir = false;

// Paths

/**
 * The record's path, or `null` when none can be resolved absolutely. With no
 * override this is `homedirAgentDir()`, the helper route-state.ts resolves its
 * own file with, so both stores live in the same pi-owned directory and no
 * second convention exists. A relative override is refused rather than
 * resolved against the process cwd, exactly as state-paths.ts refuses one.
 */
function resolvePath(options: RotationCensusOptions): string | null {
  const file = options.file?.trim();
  if (file) return isAbsolute(file) ? file : null;
  const dir = (options.stateDir ?? homedirAgentDir())?.trim();
  if (!dir || !isAbsolute(dir)) return null;
  return join(dir, FILE_NAME);
}

// Public API

/**
 * Record one rotation. Called once per rotation by the walk, with the class
 * the walk already decided. Never throws and never blocks on a lock: a failure
 * is reported once per burst and the row is lost.
 */
export function recordRotation(
  row: RotationInput,
  options: RotationCensusOptions = {},
): void {
  try {
    appendRotation(row, options);
  } catch (err) {
    // The diagnostic sink is the owner's `ctx.ui.notify`, which can throw too;
    // a census that breaks the LLM path through its own warning would be the
    // failure it exists to prevent.
    try {
      failureLog.occurrence(
        "warn",
        "providers/rotation-census",
        `[rotation-census] failed to record a rotation: ${errorText(err)}`,
      );
    } catch {
      /* nothing left to report through */
    }
  }
}

/**
 * The record as it exists on disk. A corrupt or wrong-version file reads as
 * `state: "unavailable"` plus ONE throttled diagnostic; an absent file is
 * `state: "absent"` and silent. Neither ever throws.
 */
export function readRotationCensus(
  options: RotationCensusOptions = {},
): RotationCensus {
  const path = resolvePath(options);
  if (!path) return emptyCensus("unavailable");
  return readAt(path);
}

// Write

function appendRotation(
  row: RotationInput,
  options: RotationCensusOptions,
): void {
  const path = resolvePath(options);
  if (!path) {
    if (!warnedNoStateDir) {
      warnedNoStateDir = true;
      failureLog.occurrence(
        "warn",
        "providers/rotation-census",
        "[rotation-census] no absolute state directory; rotations are not recorded in this process",
      );
    }
    return;
  }
  const at = Number.isFinite(row.at) ? Math.trunc(row.at) : Date.now();
  const from = asRouteId(row.from);
  const to = asRouteId(row.to);
  // A row naming no route is not a rotation: the walk cannot produce one
  // (buildPlan returns null without a provider id), so this only stops a
  // malformed caller from poisoning the counters.
  if (!from || !to) return;
  const census = readAt(path);
  const key = dayKey(at);
  const bucket = census.days[key] ?? [];
  bucket.push({
    from,
    to,
    class: asClassName(row.class),
    status:
      typeof row.status === "number" && Number.isFinite(row.status)
        ? Math.trunc(row.status)
        : null,
    at,
  });
  // Sorted before the cap so "oldest dropped first" is about time, not about
  // the order rows happened to arrive in.
  bucket.sort((a, b) => a.at - b.at);
  census.days[key] = bucket.slice(-CENSUS_ROWS_PER_DAY);
  writeAtomic(path, {
    version: CENSUS_VERSION,
    savedAt: Date.now(),
    days: pruneCensus(census.days),
  });
}

/**
 * Apply both bounds: the newest CENSUS_DAYS day buckets (keys sort
 * chronologically as `YYYY-MM-DD`) and the newest CENSUS_ROWS_PER_DAY rows in
 * each. An empty bucket is dropped rather than kept as a placeholder.
 */
function pruneCensus(days: RotationDays): RotationDays {
  const kept: RotationDays = {};
  for (const key of Object.keys(days).sort().slice(-CENSUS_DAYS)) {
    const rows = days[key].slice(-CENSUS_ROWS_PER_DAY);
    if (rows.length > 0) kept[key] = rows;
  }
  return kept;
}

/**
 * Serialize to a same-directory temp file, then rename() over the target:
 * POSIX-atomic, so a reader sees either the previous record or the new one and
 * never a torn file. A failed step removes the temp and rethrows to the one
 * caller that decides what a failure means (nothing, for the LLM path).
 */
function writeAtomic(path: string, doc: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}`;
  try {
    writeFileSync(tmp, JSON.stringify(doc, null, 2));
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* best effort: the temp never became the record */
    }
    throw err;
  }
}

// Read

function emptyCensus(state: "absent" | "unavailable"): RotationCensus {
  return { state, savedAt: 0, days: {} };
}

/** Tolerant read. Every failure mode returns an empty document. */
function readAt(path: string): RotationCensus {
  let raw: string;
  try {
    if (!existsSync(path)) return emptyCensus("absent");
    raw = readFileSync(path, "utf8");
  } catch (err) {
    diagnoseUnreadable(path, errorText(err));
    return emptyCensus("unavailable");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    diagnoseUnreadable(path, "partial or malformed json");
    return emptyCensus("unavailable");
  }
  const normalized = normalizeCensus(parsed);
  if (!normalized) {
    diagnoseUnreadable(path, "unexpected schema");
    return emptyCensus("unavailable");
  }
  return normalized;
}

/**
 * ONE throttled diagnostic line, then the empty document stands. The write path
 * runs through the same reader, so a corrupt file is named once and then
 * replaced by the next rotation instead of failing it.
 */
function diagnoseUnreadable(path: string, why: string): void {
  try {
    corruptLog.occurrence(
      "warn",
      "providers/rotation-census",
      `[rotation-census] ignoring unreadable census file ${path} (${why}); starting from empty`,
    );
  } catch {
    /* a throwing sink must not turn a tolerant read into a throw */
  }
}

/**
 * Validate the envelope; rows are normalized leniently so one bad row never
 * discards the rest of the record.
 */
function normalizeCensus(value: unknown): RotationCensus | null {
  const doc = asRecord(value);
  if (!doc) return null;
  if (doc.version !== CENSUS_VERSION) return null;
  const rawDays = asRecord(doc.days);
  if (!rawDays) return null;
  const days: RotationDays = {};
  for (const [key, rawBucket] of Object.entries(rawDays)) {
    if (!Array.isArray(rawBucket)) continue;
    const rows: RotationRow[] = [];
    for (const rawRow of rawBucket) {
      const row = normalizeRow(rawRow);
      if (row) rows.push(row);
    }
    if (rows.length > 0) days[key] = rows.sort((a, b) => a.at - b.at);
  }
  return {
    state: "ok",
    savedAt: asNumber(doc.savedAt) ?? 0,
    days,
  };
}

function normalizeRow(value: unknown): RotationRow | null {
  const row = asRecord(value);
  if (!row) return null;
  const from = asRouteId(row.from);
  const to = asRouteId(row.to);
  if (!from || !to) return null;
  const status = asNumber(row.status);
  return {
    from,
    to,
    class: asClassName(row.class),
    status: status === undefined ? null : Math.trunc(status),
    at: asNumber(row.at) ?? 0,
  };
}

// Helpers

function asRouteId(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** A class is stored as given; a blank one is named rather than dropped. */
function asClassName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  return name || "unknown";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
