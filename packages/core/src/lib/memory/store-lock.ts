/**
 * Cross-process store lock for the memory disk layers.
 *
 * The memory stores are written by several live pi processes (workers,
 * subagents, heartbeat). A read-merge-write cycle is only as safe as the
 * window between reading the file and renaming the new one: without mutual
 * exclusion, two concurrent merge-writers can still lose each other's update
 * (both read the same baseline, both rename, the last rename wins). The lock
 * closes that window.
 *
 * Mechanism: the shared owner-token lock in `lib/utils/owner-lock.ts`
 * (exclusive-create lock file carrying token, pid, hostname and heartbeat).
 * It works across processes AND across interleaved async calls within one
 * process. Contenders poll; the holder's heartbeat keeps a long write from
 * looking stale, and a stale lock is recovered only after its holder is gone
 * on this host (or the hard ceiling) through an atomic rename steal. Release
 * unlinks only while the file still carries the holder's own token. Timeout
 * raises so a wedged lock never hangs a memory write forever; callers degrade
 * to their existing error paths.
 */

import {
  OwnerLockTimeoutError,
  withOwnerLock,
  type OwnerLockOptions,
} from "../utils/owner-lock.js";

const LOCK_RETRY_MS = 25;
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_STALE_MS = 10_000;

export interface StoreLockOptions {
  timeoutMs?: number;
  staleMs?: number;
  ceilingMs?: number;
  heartbeatMs?: number;
  pollMs?: number;
}

/**
 * Run `fn` while holding the exclusive lock at `lockPath`.
 * Throws on timeout; the caller decides how to degrade.
 */
export async function withStoreLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: StoreLockOptions = {},
): Promise<T> {
  const lockOptions: OwnerLockOptions = {
    timeoutMs: options.timeoutMs ?? LOCK_TIMEOUT_MS,
    pollMs: options.pollMs ?? LOCK_RETRY_MS,
    staleMs: options.staleMs ?? LOCK_STALE_MS,
    ceilingMs: options.ceilingMs,
    heartbeatMs: options.heartbeatMs,
    label: "memory store lock",
  };
  try {
    return await withOwnerLock(lockPath, fn, lockOptions);
  } catch (err) {
    if (err instanceof OwnerLockTimeoutError) {
      throw new Error(`memory store lock timeout: ${lockPath}`, { cause: err });
    }
    throw err;
  }
}
