/**
 * Poller-lock heartbeat: refresh the record's `heartbeatAt` on demand and on
 * a process-wide interval timer.
 */

import type { PollerLockWriteFailure } from "./poller-lock-types.js";
import { POLLER_HEARTBEAT_INTERVAL_MS } from "./poller-lock-types.js";
import {
  readPollerLock,
  resolveInstanceId,
  writeLock,
} from "./poller-lock-record.js";

/**
 * Refresh `heartbeatAt` for a lock this process holds. False when the file is
 * gone, names another holder, or could not be written: a beat never rewrites a
 * successor's record, and a write that cannot land reports instead of throwing.
 * `onWriteFailure` says which of the two false answers this was.
 */
export function refreshPollerHeartbeat(
  path: string,
  options: {
    now?: () => number;
    pid?: number;
    instanceId?: string;
    /** Called with the reason when the beat reached the filesystem and the
     *  filesystem refused it. Never called for a beat that the ownership rule
     *  dropped before any write was attempted. */
    onWriteFailure?: (failure: PollerLockWriteFailure) => void;
  } = {},
): boolean {
  const holder = readPollerLock(path);
  if (!holder) return false;
  const pid = options.pid ?? process.pid;
  const instanceId = options.instanceId ?? resolveInstanceId();
  if (holder.pid !== pid || holder.instanceId !== instanceId) return false;
  const failure = writeLock(path, {
    ...holder,
    heartbeatAt: (options.now ?? Date.now)(),
  });
  if (failure !== undefined) {
    options.onWriteFailure?.(failure);
    return false;
  }
  return true;
}

/** One running heartbeat: at most one per process, on one lock file. */
export interface PollerHeartbeat {
  readonly path: string;
  /** Refresh now; false when no new stamp reached the file (the lock is no
   *  longer ours, or the write failed — `lastError` says which). */
  beat(): boolean;
  /**
   * Why the last beat wrote nothing, or undefined once a beat lands. A failed
   * beat is information about the channel: the beat keeps its schedule, and a
   * later beat that writes clears this.
   */
  readonly lastError: PollerLockWriteFailure | undefined;
  /** Stop refreshing. Idempotent. */
  stop(): void;
}

let activeHeartbeat:
  | { path: string; timer: ReturnType<typeof setInterval> }
  | undefined;

/**
 * Refresh the lock's heartbeat on an interval. Replaces any heartbeat already
 * running in this process: one lock, one beat. The timer is unref'd: it serves
 * the lock, never the event loop, so it cannot keep a process alive after the
 * poller it belongs to is gone. The beat body cannot throw: its one fallible
 * operation is the write, and that reports into `lastError`.
 */
export function startPollerHeartbeat(
  path: string,
  options: { intervalMs?: number; now?: () => number } = {},
): PollerHeartbeat {
  stopPollerHeartbeat();
  let lastError: PollerLockWriteFailure | undefined;
  const beat = (): boolean => {
    let failed: PollerLockWriteFailure | undefined;
    const written = refreshPollerHeartbeat(path, {
      now: options.now,
      onWriteFailure: (failure) => {
        failed = failure;
      },
    });
    if (failed !== undefined) lastError = failed;
    else if (written) lastError = undefined;
    return written;
  };
  const timer = setInterval(
    beat,
    options.intervalMs ?? POLLER_HEARTBEAT_INTERVAL_MS,
  );
  timer.unref?.();
  const entry = { path, timer };
  activeHeartbeat = entry;
  return {
    path,
    beat,
    get lastError() {
      return lastError;
    },
    stop: () => {
      if (activeHeartbeat === entry) activeHeartbeat = undefined;
      clearInterval(timer);
    },
  };
}

/** Stop the running heartbeat, or the one on `path` when given. */
export function stopPollerHeartbeat(path?: string): boolean {
  const entry = activeHeartbeat;
  if (!entry) return false;
  if (path !== undefined && entry.path !== path) return false;
  activeHeartbeat = undefined;
  clearInterval(entry.timer);
  return true;
}
