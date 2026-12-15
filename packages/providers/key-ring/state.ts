/**
 * Key-ring state persistence and the cross-process state lock. Owns the
 * state-file path, the hash-only persisted schema read/merge/CAS write, the
 * `<file>.lock` acquisition/release pair with the module-level lock flag, the
 * environment-derived entry initialization, and the usable-count helper.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  openSync,
  closeSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { providerLog } from "../log";
import { homedirAgentDir } from "../state-paths";
import { StateConflictError } from "./types";
import type { KeyEntry, PersistedState, RingState } from "./types";

// Helpers

export function initEntries(prefix: string, maxKeys: number): RingState {
  const seen = new Set<string>();
  const entries: KeyEntry[] = [];

  // Try P0..P{N-1} keys (multi-key setup)
  for (let i = 0; i < maxKeys; i++) {
    const val = process.env[`${prefix}_P${i}`];
    if (val?.trim() && !seen.has(val.trim())) {
      seen.add(val.trim());
      entries.push({
        key: val.trim(),
        exhausted: false,
        exhaustedAt: 0,
        retryCount: 0,
      });
    }
  }

  // Fall back to single key (e.g. AGENT_ZERO_API_KEY)
  const single = process.env[prefix];
  if (single?.trim() && !seen.has(single.trim())) {
    seen.add(single.trim());
    entries.push({
      key: single.trim(),
      exhausted: false,
      exhaustedAt: 0,
      retryCount: 0,
    });
  }

  return { entries, activeIndex: 0 };
}

export function countUsable(entries: KeyEntry[]): number {
  return entries.filter((e) => !e.exhausted).length;
}

// Persistence Helpers

// State-lock tuning. LOCK_TTL_MS must stay far above any legitimate critical
// section (sub-millisecond write) so only crashed holders get stolen.
const LOCK_TTL_MS = 10_000;
const LOCK_POLL_MS = 10;
const LOCK_TIMEOUT_MS = 2_000;
export const MUTATE_MAX_ATTEMPTS = 3;

/** Process-wide flag: whether THIS process currently owns the state lock. */
let lockHeldByUs = false;

/** Synchronous thread sleep (Atomics.wait on the main thread). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function hashKey(key: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < key.length; i++) {
    const ch = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** Persisted-state path for one ring. `null` when no absolute state
 *  directory can be resolved: the ring then runs without persistence instead
 *  of writing a state file relative to the cwd. */
export function stateFilePath(name: string): string | null {
  const dir = homedirAgentDir();
  return dir ? join(dir, `.key-ring-state-${name}.json`) : null;
}

export function readPersistedState(file: string): PersistedState | null {
  if (!existsSync(file)) return null;
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as PersistedState;
    if (parsed.version !== 1 || !Array.isArray(parsed.entries)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Merge a persisted snapshot into the local ring by hash. `mergeExcludeHashes`
 * (the served-key / just-re-enabled pin set) are left untouched so a
 * just-decided local mutation survives the merge.
 */
export function applyPersistedState(
  state: RingState,
  persisted: PersistedState,
  mergeExcludeHashes?: Set<string>,
): void {
  const entries = persisted.entries ?? [];
  // Apply matched entries by hash
  for (const se of state.entries) {
    const h = hashKey(se.key);
    if (mergeExcludeHashes?.has(h)) continue; // pinned: keep local state
    const pe = entries.find(
      (e) => e.hash === h && typeof e.exhausted === "boolean",
    );
    if (pe) {
      se.exhausted = pe.exhausted;
      se.exhaustedAt = pe.exhaustedAt;
      se.retryCount = pe.retryCount;
      se.exhaustedByPid =
        typeof pe.exhaustedBy === "number" ? pe.exhaustedBy : se.exhaustedByPid;
    }
  }
  // Advance activeIndex past exhausted keys so the first request uses a
  // (known-)working key instead of a dead one.
  const n = state.entries.length;
  if (n > 0) {
    const start =
      typeof persisted.activeIndex === "number" ? persisted.activeIndex : 0;
    for (let i = 0; i < n; i++) {
      const idx = (start + i) % n;
      if (!state.entries[idx].exhausted) {
        state.activeIndex = idx;
        return;
      }
    }
    state.activeIndex = start % n;
  }
}

/**
 * Load the persisted snapshot for a ring at creation, merging it into `state`
 * and returning the state-file path plus the cursor of the snapshot seen. The
 * path is `null` when no absolute state directory can be resolved: the ring
 * then runs without persistence. A load failure logs one warn and keeps the
 * ring functional with an empty cursor.
 */
export function loadPersistedState(
  state: RingState,
  prefix: string,
  name: string,
): { stateFile: string | null; lastSyncedAt: number; lastSyncedRev: number } {
  const stateFile = stateFilePath(name);
  if (!stateFile) {
    // No absolute state directory: persist nothing rather than write a
    // path relative to the cwd. The ring still works in-process, and the
    // line says why a restart will not remember this ring.
    providerLog(
      "warn",
      "providers/key-ring",
      `[key-ring:${prefix}] no absolute state directory (os.homedir() unavailable) - state persistence disabled`,
    );
    return { stateFile: null, lastSyncedAt: 0, lastSyncedRev: 0 };
  }
  try {
    const persisted = readPersistedState(stateFile);
    if (persisted) {
      applyPersistedState(state, persisted);
      return {
        stateFile,
        lastSyncedAt: persisted.savedAt,
        lastSyncedRev: persisted.rev ?? 0,
      };
    }
  } catch (e) {
    providerLog(
      "warn",
      "providers/key-ring",
      `[key-ring:${prefix}] failed to load persisted state: ${(e as Error).message}`,
    );
  }
  return { stateFile, lastSyncedAt: 0, lastSyncedRev: 0 };
}

/**
 * Atomic, CAS-guarded write: serialize to a same-directory temp file, then
 * rename() over the target (POSIX-atomic — a concurrent reader or second
 * writer can never observe a torn file). Before renaming, re-read the on-disk
 * rev and abort with StateConflictError if it advanced past `baseRev` — the
 * compare-and-swap that turns a lost update into a caller retry. Returns the
 * written rev + savedAt so the caller's last-synced cursor advances.
 */
export function writePersistedStateCAS(
  file: string,
  state: RingState,
  baseRev: number,
): { rev: number; savedAt: number } {
  mkdirSync(dirname(file), { recursive: true });
  // CAS guard: the on-disk rev must still equal the base this mutation was
  // built on. Under the state lock this always holds; on the no-lock timeout
  // path it surfaces a concurrent writer so the caller retries with a fresh
  // read instead of silently clobbering.
  try {
    const onDisk = readPersistedState(file);
    if (onDisk && (onDisk.rev ?? 0) !== baseRev) {
      throw new StateConflictError(
        `state rev ${onDisk.rev ?? 0} != base ${baseRev}`,
      );
    }
  } catch (e) {
    if (e instanceof StateConflictError) throw e;
    // Unreadable disk file: fall through and overwrite (best-effort).
  }
  const rev = baseRev + 1;
  const savedAt = Date.now();
  const persisted: PersistedState = {
    version: 1,
    rev,
    savedAt,
    activeIndex: state.activeIndex,
    entries: state.entries.map((e) => ({
      hash: hashKey(e.key),
      exhausted: e.exhausted,
      exhaustedAt: e.exhaustedAt,
      retryCount: e.retryCount,
      ...(typeof e.exhaustedByPid === "number"
        ? { exhaustedBy: e.exhaustedByPid }
        : {}),
    })),
  };
  // The temp name carries the pid so concurrent writers don't collide; the
  // rename is atomic, so two writers can never interleave bytes into a torn
  // file.
  const tmp = `${file}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(persisted, null, 2));
  renameSync(tmp, file);
  return { rev, savedAt };
}

// State lock

/**
 * Cross-process state lock for THIS state file. Exclusive create
 * (`O_EXCL`), payload = { pid, acquiredAt }, stale-steal after
 * LOCK_TTL_MS (a holder that crashed leaves a descendant lock), bounded
 * poll, and a loud timeout that proceeds WITHOUT the lock — the CAS `rev`
 * still guards that write. Returns true when this process holds the lock.
 */
export function acquireStateLock(
  stateFile: string | null,
  prefix: string,
): boolean {
  if (!stateFile) return true;
  const lockFile = stateFile + ".lock";
  // The lock lives next to the state file, whose directory does not exist
  // yet on a fresh tree. Create it first: open(..., "wx") on a missing
  // parent throws ENOENT (never EEXIST), and mistaking that for "lock
  // unavailable" silently drops cross-process serialization, leaving only
  // the rev CAS behind the read-merge-write.
  try {
    mkdirSync(dirname(lockFile), { recursive: true });
  } catch (e) {
    providerLog(
      "warn",
      "providers/key-ring",
      `[key-ring:${prefix}] failed to create state lock directory: ${(e as Error).message}`,
    );
    return false;
  }
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let polls = 0;
  const maxPolls = Math.ceil(LOCK_TIMEOUT_MS / LOCK_POLL_MS) + 1;
  for (;;) {
    try {
      const fd = openSync(lockFile, "wx");
      writeFileSync(
        fd,
        JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }),
      );
      closeSync(fd);
      lockHeldByUs = true;
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") {
        // Another process holds it. Steal only if the holder is provably
        // stale (crashed): a lock held past TTL. Legitimate holders finish a
        // mutation in well under TTL.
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
          "providers/key-ring",
          `[key-ring:${prefix}] failed to create state lock: ${(e as Error).message}`,
        );
        return false;
      }
      polls += 1;
      if (Date.now() >= deadline || polls > maxPolls) {
        providerLog(
          "warn",
          "providers/key-ring",
          `[key-ring:${prefix}] state lock not acquired within ${LOCK_TIMEOUT_MS}ms — proceeding WITHOUT lock (CAS on rev still guards the write)`,
        );
        return false;
      }
      sleepSync(LOCK_POLL_MS);
    }
  }
}

export function releaseStateLock(stateFile: string | null): void {
  if (!stateFile || !lockHeldByUs) return;
  lockHeldByUs = false;
  try {
    unlinkSync(stateFile + ".lock");
  } catch {
    /* already gone — e.g. stolen as stale */
  }
}
