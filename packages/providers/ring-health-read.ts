/**
 * The ring-file reader: state-file path resolution, provider discovery from
 * ring files, the read-tolerant ring summary and its one throttled diagnostic.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createThrottledLogger } from "./log";
import { homedirAgentDir } from "./state-paths";
import type { RingHealth, RingHealthOptions } from "./ring-health-types";

// Path resolution

const RING_FILE_PREFIX = ".key-ring-state-";
const RING_FILE_SUFFIX = ".json";

/** The directory the pi agent keeps its state files in: the writers' base
 *  (providers/state-paths.ts), so the reader looks where the writers wrote.
 *  `null` when no absolute home can be resolved - then there is no state
 *  directory to read, and the absent-file shape follows. */
export function defaultStateDir(): string | null {
  return homedirAgentDir();
}

/**
 * The ring's state-file name for a provider id (key-ring.ts `stateFilePath`:
 * one file per ring, named by the provider id the ring was created with).
 */
function ringFileName(providerId: string): string {
  return `${RING_FILE_PREFIX}${providerId}${RING_FILE_SUFFIX}`;
}

/** Provider ids discoverable from ring files in `stateDir`, sorted. */
export function ringProvidersIn(stateDir: string | null): string[] {
  if (!stateDir) return [];
  let names: string[];
  try {
    names = readdirSync(stateDir);
  } catch {
    return []; // absent/unreadable directory: nothing to discover, not a fault
  }
  const ids: string[] = [];
  for (const name of names) {
    if (
      !name.startsWith(RING_FILE_PREFIX) ||
      !name.endsWith(RING_FILE_SUFFIX)
    ) {
      continue;
    }
    const id = name.slice(
      RING_FILE_PREFIX.length,
      name.length - RING_FILE_SUFFIX.length,
    );
    if (id) ids.push(id);
  }
  return ids.sort();
}

// Ring read

const corruptLog = createThrottledLogger();

/** One entry as persisted by key-ring.ts. */
interface PersistedRingEntry {
  hash: string;
  exhausted: boolean;
  exhaustedAt: number;
  retryCount: number;
  exhaustedBy?: number;
}

/** The persisted ring document (key-ring.ts `PersistedState`, version 1). */
interface PersistedRingState {
  version: 1;
  rev: number;
  savedAt: number;
  activeIndex: number;
  entries: PersistedRingEntry[];
}

/**
 * Summarize one route's key ring. Absent file: `{ provider, present: false }`,
 * silent. Present file: the envelope plus one hash-only entry per key. A
 * malformed or wrong-version file is the same absent shape with ONE diagnostic.
 * Never throws.
 */
export function ringHealth(
  providerId: string,
  opts: RingHealthOptions = {},
): RingHealth {
  const dir = opts.stateDir ?? defaultStateDir();
  const file = opts.file ?? (dir ? join(dir, ringFileName(providerId)) : null);
  if (!file) return { provider: providerId, present: false };
  const persisted = readRingState(file);
  if (!persisted) return { provider: providerId, present: false };
  return {
    provider: providerId,
    present: true,
    rev: persisted.rev,
    savedAt: persisted.savedAt,
    activeIndex: persisted.activeIndex,
    entries: persisted.entries.map((entry) => ({
      exhausted: entry.exhausted,
      exhaustedAt: entry.exhaustedAt,
      retryCount: entry.retryCount,
      exhaustedBy: entry.exhaustedBy ?? null,
      keyHash: entry.hash,
    })),
  };
}

/** Parse a ring file. Absent stays silent; unreadable gets one diagnostic. */
function readRingState(file: string): PersistedRingState | null {
  if (!existsSync(file)) return null;
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    diagnoseUnreadable(file, errorText(err));
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    diagnoseUnreadable(file, "partial or malformed json");
    return null;
  }
  const normalized = normalizeRingState(parsed);
  if (!normalized) {
    diagnoseUnreadable(file, "unexpected schema");
    return null;
  }
  return normalized;
}

/** ONE throttled diagnostic line, then the absent state stands. */
function diagnoseUnreadable(file: string, why: string): void {
  corruptLog.occurrence(
    "warn",
    "providers/ring-health",
    `[ring-health] ignoring unreadable key-ring state file ${file} (${why}); reporting no ring state`,
  );
}

/**
 * Validate the document envelope (version 1 + an entries array, the guard
 * key-ring.ts itself applies) and normalize entries leniently, so one bad
 * entry never discards the rest. Returns null only when the envelope is
 * unusable. Only `hash` and the plain counters are copied out.
 */
function normalizeRingState(value: unknown): PersistedRingState | null {
  const doc = asRecord(value);
  if (!doc) return null;
  if (doc.version !== 1 || !Array.isArray(doc.entries)) return null;
  const entries: PersistedRingEntry[] = [];
  for (const raw of doc.entries) {
    const entry = asRecord(raw);
    const hash = entry ? asString(entry.hash) : undefined;
    if (!entry || hash === undefined) continue; // identity is the entry's point
    const exhaustedBy = asNumber(entry.exhaustedBy);
    entries.push({
      hash,
      exhausted: entry.exhausted === true,
      exhaustedAt: asNumber(entry.exhaustedAt) ?? 0,
      retryCount: asNumber(entry.retryCount) ?? 0,
      ...(exhaustedBy === undefined ? {} : { exhaustedBy }),
    });
  }
  return {
    version: 1,
    rev: asNumber(doc.rev) ?? 0,
    savedAt: asNumber(doc.savedAt) ?? 0,
    activeIndex: asNumber(doc.activeIndex) ?? 0,
    entries,
  };
}

// Helpers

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

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
