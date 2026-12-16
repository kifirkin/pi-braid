/**
 * The route-state store: the in-memory document, its lock + compare-and-swap
 * mutation protocol, and the public read/record API.
 *
 * A sibling part of the route-state module (`./route-state.ts` is the entry
 * and re-exports this surface). Every module-level piece of mutable state for
 * route state lives here: the document cache (`state`), the bound path
 * (`boundPath`), the sync markers (`lastSyncedAt`, `lastSyncedRev`), lock
 * ownership (`lockHeldByUs`), the throttled unreadable-file logger
 * (`corruptLog`), and the once-per-process memory-only warning
 * (`warnedMemoryOnly`). No other part holds or mutates route-state state.
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createThrottledLogger, providerLog } from "./log";
import { homedirAgentDir } from "./state-paths";
import { dedupe, normalizeState, sameStrings } from "./route-state-normalize";
import { STATE_VERSION } from "./route-state-types";
import type {
  RouteDeathRecord,
  RouteFailbackRecord,
  RouteProbeRecord,
  RouteState,
  RouteStateEntry,
} from "./route-state-types";

// State-lock tuning, identical to the key ring's: the TTL must stay far above
// any legitimate critical section (a sub-millisecond write) so only a crashed
// holder gets stolen.
const LOCK_TTL_MS = 10_000;
const LOCK_POLL_MS = 10;
const LOCK_TIMEOUT_MS = 2_000;
const MUTATE_MAX_ATTEMPTS = 3;

/** Thrown when the on-disk `rev` advanced past the base a mutation assumed. */
class StateConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StateConflictError";
  }
}

// Module state

/** The live in-memory document. Replaced wholesale on every disk merge. */
let state: RouteState = emptyState();
/** Path this process's in-memory state is bound to (re-bound when it changes). */
let boundPath: string | null = null;
/** Youngest on-disk snapshot this process folded in. */
let lastSyncedAt = 0;
let lastSyncedRev = 0;
/** Whether THIS process currently owns the state lock. */
let lockHeldByUs = false;

const corruptLog = createThrottledLogger();

function emptyState(): RouteState {
  return { version: STATE_VERSION, rev: 0, savedAt: 0, routes: {} };
}

function emptyEntry(): RouteStateEntry {
  return {
    lastProbe: null,
    deathClass: null,
    deathAt: 0,
    deathKeyHash: null,
    deathModelId: null,
    deathStatus: null,
    failback: null,
    warmModels: [],
  };
}

/**
 * Store location, or `null` when no absolute state directory can be resolved.
 * With no path, reads see the empty document and mutations stay in memory:
 * the store is never written relative to the cwd.
 */
function defaultPath(): string | null {
  const dir = homedirAgentDir();
  return dir ? join(dir, ".provider-route-state.json") : null;
}

/**
 * Resolve the store's file and bind the in-memory document to it. A changed
 * path (a different HOME) drops the cache and loads the new file, so two paths
 * never share memory.
 */
function file(): string | null {
  const path = defaultPath();
  if (path !== boundPath) {
    boundPath = path;
    state = emptyState();
    lastSyncedAt = 0;
    lastSyncedRev = 0;
    mergeFromDiskIfNewer();
  }
  return path;
}

// Public API

/** The current document, tolerant of an absent/corrupt/partial file. */
export function readRouteState(): RouteState {
  file();
  mergeFromDiskIfNewer();
  return snapshot();
}

/** Record one probe outcome for a route (replaces any previous probe). */
export function recordProbe(
  providerId: string,
  outcome: RouteProbeRecord,
): void {
  mutate(providerId, (entry) => {
    entry.lastProbe = { ...outcome };
    return true;
  });
}

/** Record a route death (class + optional key identity + request identity + time). */
export function recordDeath(providerId: string, death: RouteDeathRecord): void {
  mutate(providerId, (entry) => {
    entry.deathClass = death.class;
    entry.deathKeyHash = death.keyHash ?? null;
    entry.deathModelId = death.modelId ?? null;
    entry.deathStatus = death.status ?? null;
    entry.deathAt = death.at;
    return true;
  });
}

/** Record that a route failed back onto `target`. */
export function recordFailback(
  providerId: string,
  failback: RouteFailbackRecord,
): void {
  mutate(providerId, (entry) => {
    entry.failback = { ...failback };
    return true;
  });
}

/** Clear a route's fail-back record; a no-op when none is set. */
export function clearFailback(providerId: string): void {
  mutate(providerId, (entry) => {
    if (!entry.failback) return false;
    entry.failback = null;
    return true;
  });
}

/** Replace the model ids a route has warmed (deduplicated, order kept). */
export function setWarmModels(
  providerId: string,
  modelIds: readonly string[],
): void {
  mutate(providerId, (entry) => {
    const next = dedupe(modelIds);
    if (sameStrings(entry.warmModels, next)) return false;
    entry.warmModels = next;
    return true;
  });
}

// Mutation

/** Said once per process: repeated mutation attempts must not flood the log. */
let warnedMemoryOnly = false;

function warnMemoryOnlyOnce(): void {
  if (warnedMemoryOnly) return;
  warnedMemoryOnly = true;
  providerLog(
    "warn",
    "providers/route-state",
    "[route-state] no absolute state directory (os.homedir() unavailable) - route state is memory-only for this process",
  );
}

/**
 * Apply one entry mutation under the lock with a fresh read-merge-write: the
 * newest on-disk snapshot replaces the in-memory document, the mutation runs,
 * and the result is written with a CAS `rev` — and only when the mutation
 * reports a change, so a no-op does not bump the counter.
 *
 * With no resolvable store path (no absolute home) the mutation still applies
 * to the in-memory document and is reported once as memory-only: refusing the
 * mutation would break live routing to avoid a write nobody asked for.
 */
function mutate(
  providerId: string,
  apply: (entry: RouteStateEntry) => boolean,
): void {
  const path = file();
  if (!path) {
    warnMemoryOnlyOnce();
    const entry = state.routes[providerId] ?? emptyEntry();
    if (apply(entry)) state.routes[providerId] = entry;
    return;
  }
  withLockedMutation(path, () => {
    const entry = state.routes[providerId] ?? emptyEntry();
    const changed = apply(entry);
    state.routes[providerId] = entry;
    return changed;
  });
}

function withLockedMutation(path: string, run: () => boolean): void {
  for (let attempt = 0; attempt < MUTATE_MAX_ATTEMPTS; attempt++) {
    acquireLock(path);
    try {
      const persisted = readPersisted(path);
      if (persisted) {
        state = persisted;
        lastSyncedAt = persisted.savedAt;
        lastSyncedRev = persisted.rev;
      } else {
        lastSyncedAt = 0;
        lastSyncedRev = 0;
      }
      if (!run()) return; // nothing to record -> skip the write (no rev bump)
      const written = writeCAS(path, lastSyncedRev);
      lastSyncedRev = written.rev;
      lastSyncedAt = written.savedAt;
      return;
    } catch (err) {
      if (err instanceof StateConflictError) continue; // lost CAS -> retry fresh
      providerLog(
        "warn",
        "providers/route-state",
        `[route-state] failed to persist: ${errorText(err)}`,
      );
      return;
    } finally {
      releaseLock(path);
    }
  }
  providerLog(
    "warn",
    "providers/route-state",
    `[route-state] failed to commit state after ${MUTATE_MAX_ATTEMPTS} attempts — mutation kept in memory only`,
  );
}

/**
 * Fold a NEWER on-disk snapshot into the in-memory document. The whole
 * document is replaced (the file is the newest committed truth); `>=` rather
 * than `>` so an equal-millisecond write by a peer is still folded in, with
 * `rev` disambiguating.
 */
function mergeFromDiskIfNewer(): void {
  if (!boundPath) return;
  const persisted = readPersisted(boundPath);
  if (!persisted) return;
  if (persisted.savedAt >= lastSyncedAt) {
    state = persisted;
    lastSyncedAt = persisted.savedAt;
    lastSyncedRev = persisted.rev;
  }
}

// Persistence

function readPersisted(path: string): RouteState | null {
  if (!existsSync(path)) return null;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    diagnoseUnreadable(path, errorText(err));
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    diagnoseUnreadable(path, "partial or malformed json");
    return null;
  }
  const normalized = normalizeState(parsed);
  if (!normalized) {
    diagnoseUnreadable(path, "unexpected schema");
    return null;
  }
  return normalized;
}

/** ONE throttled diagnostic line, then the empty state stands. */
function diagnoseUnreadable(path: string, why: string): void {
  corruptLog.occurrence(
    "warn",
    "providers/route-state",
    `[route-state] ignoring unreadable state file ${path} (${why}); starting from empty route state`,
  );
}

/**
 * Atomic, CAS-guarded write: serialize to a same-directory temp file, then
 * rename() over the target (POSIX-atomic — no reader or second writer sees a
 * torn file). The on-disk `rev` is re-read immediately before the rename and
 * must still equal `baseRev`; otherwise a concurrent writer is surfaced as a
 * conflict and the caller retries with a fresh base.
 */
function writeCAS(
  path: string,
  baseRev: number,
): { rev: number; savedAt: number } {
  mkdirSync(dirname(path), { recursive: true });
  try {
    const onDisk = readPersisted(path);
    if (onDisk && onDisk.rev !== baseRev) {
      throw new StateConflictError(
        `state rev ${onDisk.rev} != base ${baseRev}`,
      );
    }
  } catch (err) {
    if (err instanceof StateConflictError) throw err;
    // Unreadable disk file: fall through and overwrite (best-effort repair).
  }
  const rev = baseRev + 1;
  const savedAt = Date.now();
  state.rev = rev;
  state.savedAt = savedAt;
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, path);
  return { rev, savedAt };
}

// State lock

/**
 * Exclusive lock beside the state file (`O_EXCL` create, `{pid, acquiredAt}`
 * payload), stale-steal after LOCK_TTL_MS, bounded poll, and a loud timeout
 * that proceeds WITHOUT the lock — the CAS on `rev` still guards that write.
 */
function acquireLock(path: string): void {
  const lockFile = `${path}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  const maxPolls = Math.ceil(LOCK_TIMEOUT_MS / LOCK_POLL_MS) + 1;
  let polls = 0;
  for (;;) {
    try {
      const fd = openSync(lockFile, "wx");
      writeFileSync(
        fd,
        JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }),
      );
      closeSync(fd);
      lockHeldByUs = true;
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        try {
          const parsed = JSON.parse(readFileSync(lockFile, "utf8")) as {
            acquiredAt?: number;
          };
          if (Date.now() - (parsed.acquiredAt ?? 0) > LOCK_TTL_MS) {
            unlinkSync(lockFile);
            continue;
          }
        } catch {
          /* unreadable/absent -> not provably stale; keep waiting */
        }
      } else {
        providerLog(
          "warn",
          "providers/route-state",
          `[route-state] failed to create state lock: ${errorText(err)}`,
        );
        return;
      }
      polls += 1;
      if (Date.now() >= deadline || polls > maxPolls) {
        providerLog(
          "warn",
          "providers/route-state",
          `[route-state] state lock not acquired within ${LOCK_TIMEOUT_MS}ms — proceeding WITHOUT lock (CAS on rev still guards the write)`,
        );
        return;
      }
      sleepSync(LOCK_POLL_MS);
    }
  }
}

function releaseLock(path: string): void {
  if (!lockHeldByUs) return;
  lockHeldByUs = false;
  try {
    unlinkSync(`${path}.lock`);
  } catch {
    /* already gone — e.g. stolen as stale */
  }
}

// Helpers

function snapshot(): RouteState {
  const routes: Record<string, RouteStateEntry> = {};
  for (const [providerId, entry] of Object.entries(state.routes)) {
    routes[providerId] = {
      lastProbe: entry.lastProbe ? { ...entry.lastProbe } : null,
      deathClass: entry.deathClass,
      deathAt: entry.deathAt,
      deathKeyHash: entry.deathKeyHash,
      deathModelId: entry.deathModelId,
      deathStatus: entry.deathStatus,
      failback: entry.failback ? { ...entry.failback } : null,
      warmModels: [...entry.warmModels],
    };
  }
  return {
    version: STATE_VERSION,
    rev: state.rev,
    savedAt: state.savedAt,
    routes,
  };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Synchronous thread sleep (Atomics.wait on the main thread). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
