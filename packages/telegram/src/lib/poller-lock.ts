/**
 * Machine-wide poller ownership lock.
 *
 * Telegram's getUpdates is a per-bot singleton: only one consumer may long-
 * poll at a time. A module-local flag cannot provide this guarantee: it is
 * per-process state, so two pi processes could each "own" the poller and
 * 409-fight over the stream. This lock file is the machine-wide half.
 *
 * Liveness is a rule over an identity and a heartbeat, never over the pid
 * alone, because pids are namespace-local: a lock left by a dead container can
 * name a pid this namespace now happens to use (the file reads as held
 * forever), and a lock left by a live process in another namespace names a pid
 * that does not exist here (the file reads as dead and gets displaced, putting
 * two pollers on one bot). So the file records which boot wrote it and when
 * that process last proved it was running; the pid is read as evidence only on
 * the boot that wrote it. A recycled pid on one host is the same class, and the
 * same rule covers it.
 *
 * A write to the file can also fail: the volume fills, the tree goes read-only,
 * a permission changes under it. None of that is a verdict about the channel.
 * The acquire path answers "the lock was not taken", a beat records the failure
 * and keeps its schedule, and a write that cannot land leaves the previous
 * record on disk: the file is replaced whole or left as it was.
 *
 * Split into sibling parts: `poller-lock-types.ts` (types, heartbeat constants,
 * default path), `poller-lock-record.ts` (record I/O, boot identity),
 * `poller-lock-acquire.ts` (acquisition rule, release, descriptions) and
 * `poller-lock-heartbeat.ts` (heartbeat refresh and timer). This entry
 * re-exports the same public names.
 */

export {
  POLLER_HEARTBEAT_INTERVAL_MS,
  POLLER_HEARTBEAT_STALE_MS,
  defaultPollerLockPath,
} from "./poller-lock-types.js";
export type {
  AcquirePollerLockOptions,
  AcquirePollerLockResult,
  PollerLockInfo,
  PollerLockReason,
  PollerLockRefusalReason,
  PollerLockStamp,
  PollerLockTakeoverReason,
  PollerLockWriteFailure,
} from "./poller-lock-types.js";
export {
  isPidAlive,
  readBootIdentity,
  readPollerLock,
  resolveInstanceId,
} from "./poller-lock-record.js";
export type { BootIdentityProbes } from "./poller-lock-record.js";
export {
  acquirePollerLock,
  describeLockHolder,
  describeLockReason,
  releaseHeldLockAtExit,
  releasePollerLock,
} from "./poller-lock-acquire.js";
export {
  refreshPollerHeartbeat,
  startPollerHeartbeat,
  stopPollerHeartbeat,
} from "./poller-lock-heartbeat.js";
export type { PollerHeartbeat } from "./poller-lock-heartbeat.js";
