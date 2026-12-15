/**
 * Per-ring persistence sync: fold newer on-disk snapshots into local state,
 * run state mutations under the cross-process lock with a fresh
 * read-merge-write and bounded CAS retry, and flush cooldown-expiry rewrites.
 * The persisted cursor (lastSyncedAt, lastSyncedRev) lives on the per-ring
 * RingSync object its caller creates.
 */

import { providerLog } from "../log";
import { StateConflictError } from "./types";
import type { PersistedState, RingState } from "./types";
import {
  MUTATE_MAX_ATTEMPTS,
  acquireStateLock,
  applyPersistedState,
  readPersistedState,
  releaseStateLock,
  writePersistedStateCAS,
} from "./state";

/** Mutable per-ring persistence cursor and the ring state it guards. */
export interface RingSync {
  stateFile: string | null;
  state: RingState;
  prefix: string;
  lastSyncedAt: number;
  lastSyncedRev: number;
}

/**
 * Re-read the persisted state file and, if another process has written a
 * NEWER snapshot than the last one this process synced, MERGE its per-key
 * exhaustion/cooldown into the local ring BEFORE a selection or mutation.
 * `mergeExcludeHashes` (the served-key pin) are left untouched so a just-
 * decided local mutation is never reverted by the merge.
 *
 * Read errors/absent files keep the local state untouched (the ring stays
 * functional) and never throw.
 */
export function mergeFromDiskIfNewer(
  sync: RingSync,
  mergeExcludeHashes?: Set<string>,
): void {
  const { state, stateFile } = sync;
  if (!stateFile) return;
  let persisted: PersistedState | null;
  try {
    persisted = readPersistedState(stateFile);
  } catch {
    return; // read failure -> keep local state
  }
  if (!persisted) return;
  // >= (not >) so an equal-millisecond write by another process is still
  // folded in (Date.now() granularity can collide under a burst); rev (the
  // CAS version) disambiguates beyond the timestamp. Merging an identical
  // snapshot is idempotent and harmless.
  if (persisted.savedAt >= sync.lastSyncedAt) {
    applyPersistedState(state, persisted, mergeExcludeHashes);
    sync.lastSyncedAt = persisted.savedAt;
    sync.lastSyncedRev = persisted.rev ?? 0;
  }
}

/**
 * Run a state mutation under the per-state-file lock with a fresh
 * read-merge-write: acquire the lock, re-read the newest snapshot and merge
 * it (excluding pinned hashes), apply `run` (returns true when it changed
 * state — only then is the file rewritten), write with CAS `rev`, release.
 * A CAS conflict (only reachable on the no-lock timeout path) retries with a
 * fresh base; after bounded attempts it warns and keeps the mutation in
 * memory so the ring stays functional.
 */
export function withLockedMutation(
  sync: RingSync,
  run: () => boolean,
  mergeExcludeHashes?: Set<string>,
): void {
  const { state, stateFile, prefix } = sync;
  if (!stateFile) {
    run();
    return;
  }
  for (let attempt = 0; attempt < MUTATE_MAX_ATTEMPTS; attempt++) {
    acquireStateLock(stateFile, prefix);
    try {
      const persisted = readPersistedState(stateFile);
      if (persisted) {
        applyPersistedState(state, persisted, mergeExcludeHashes);
        sync.lastSyncedAt = persisted.savedAt;
        sync.lastSyncedRev = persisted.rev ?? 0;
      } else {
        sync.lastSyncedAt = 0;
        sync.lastSyncedRev = 0;
      }
      const changed = run();
      if (!changed) return; // nothing to record -> skip the write (no rev bump)
      const written = writePersistedStateCAS(
        stateFile,
        state,
        sync.lastSyncedRev,
      );
      sync.lastSyncedRev = written.rev;
      sync.lastSyncedAt = written.savedAt;
      return;
    } catch (e) {
      if (e instanceof StateConflictError) {
        continue; // CAS lost (no-lock timeout path) — retry with a fresh read
      }
      providerLog(
        "warn",
        "providers/key-ring",
        `[key-ring:${prefix}] failed to persist state: ${(e as Error).message}`,
      );
      return;
    } finally {
      releaseStateLock(stateFile);
    }
  }
  providerLog(
    "warn",
    "providers/key-ring",
    `[key-ring:${prefix}] failed to commit state after ${MUTATE_MAX_ATTEMPTS} attempts — mutation kept in memory only`,
  );
}

/**
 * Persist cooldown-expired (re-enabled) keys so peers and restarts see the
 * cooldown ended. Pinned from the merge so disk's older exhausted flag
 * cannot re-apply over the just-re-enabled local state. No-op when the ring
 * has no state file or nothing was re-enabled.
 */
export function flushCooldownExpiry(
  sync: RingSync,
  unExhaustedHashes: Set<string>,
): void {
  if (!sync.stateFile || unExhaustedHashes.size === 0) return;
  withLockedMutation(sync, () => true, unExhaustedHashes);
}
