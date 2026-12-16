/**
 * Poller-lock public types, heartbeat timing constants and the default lock
 * path. Every other poller-lock part imports its shared vocabulary from here.
 */

import { join } from "node:path";
import { braidDir } from "./state-paths.js";

/** How often a holder refreshes `heartbeatAt` while it owns the lock. */
export const POLLER_HEARTBEAT_INTERVAL_MS = 10_000;

/**
 * Age past which a holder's heartbeat stops counting as evidence that it is
 * polling. Three refreshes fit inside the window, so one late tick does not
 * cost a healthy holder the channel, and a process that stopped refreshing is
 * displaced within half a minute of going quiet.
 */
export const POLLER_HEARTBEAT_STALE_MS = 30_000;

/** Default lock location: beside the other braid-owned telegram state
 *  (~/.pi/agent/braid, BRAID_HOME-overridable). Null when no absolute braid
 *  root resolves: the poller refuses to start rather than lock beside the cwd. */
export function defaultPollerLockPath(): string | null {
  const root = braidDir();
  return root === null ? null : join(root, "telegram-poller.lock");
}

/**
 * What a lock file may hold. A pid is the one field every version wrote.
 * `instanceId` and `heartbeatAt` are optional here on purpose: the acquisition
 * rule has to judge a file it cannot fully read (an older braid's lock, a
 * truncated write), and a holder description has to render one.
 */
export interface PollerLockInfo {
  pid: number;
  startedAt: number;
  instanceId?: string;
  heartbeatAt?: number;
  role?: string;
  startedBy?: string;
}

/** What an acquirer stamps; identity and heartbeat are added by `acquirePollerLock`. */
export interface PollerLockStamp {
  pid: number;
  startedAt?: number;
  instanceId?: string;
  role?: string;
  startedBy?: string;
}

/**
 * Why an acquisition succeeded.
 *
 * - `fresh`: no lock file held the channel;
 * - `unreadable-file`: a file was there and named no holder, so nothing was
 *   displaced;
 * - `same-pid-refresh`: this process re-acquired its own lock (session reload);
 * - `stale-same-instance`: the holder shares this instance and is gone: its
 *   pid is dead, or its heartbeat is past the staleness window. A live pid with
 *   a quiet heartbeat is this case, not a refusal;
 * - `stale-across-namespace`: the holder belongs to another boot (or recorded
 *   none) and its heartbeat is past the staleness window.
 */
export type PollerLockTakeoverReason =
  | "fresh"
  | "unreadable-file"
  | "same-pid-refresh"
  | "stale-same-instance"
  | "stale-across-namespace"
  | "stale-legacy"
  | "stale-legacy-recycled";

/**
 * Why an acquisition refused.
 *
 * - `held-same-instance`: a different live pid on this instance, heartbeat
 *   within the window;
 * - `held-across-namespace`: a holder from another boot whose heartbeat is
 *   within the window: its pid says nothing here, the heartbeat says it polls;
 * - `stale-unknown`: a holder whose heartbeat cannot be read at all. Refused
 *   rather than guessed: without the heartbeat there is no evidence either way,
 *   and a wrong guess either steals a live channel or wedges a dead one.
 */
export type PollerLockRefusalReason =
  | "held-same-instance"
  | "held-across-namespace"
  | "held-legacy"
  | "stale-unknown";

export type PollerLockReason =
  | PollerLockTakeoverReason
  | PollerLockRefusalReason;

export type AcquirePollerLockResult =
  | {
      ok: true;
      reason: PollerLockTakeoverReason;
      tookOver: boolean;
      /** The displaced record, when one was readable. */
      previous?: PollerLockInfo;
    }
  | {
      ok: false;
      reason: PollerLockRefusalReason;
      holder: PollerLockInfo;
      /** The file the caller should name in a refusal message. */
      path: string;
    }
  | {
      /**
       * The record could not be written, so nothing was acquired. Not a
       * verdict about a holder: whoever held the channel may still hold it, and
       * the file on disk still says who. The caller is not the owner.
       */
      ok: false;
      reason: "write-failed";
      path: string;
      failure: PollerLockWriteFailure;
    };

/**
 * A lock record write that did not land. Returned, never thrown: the three
 * callers of the write are a start path, an interval callback and an exit hook,
 * and a throw in any of them ends the process. A filesystem that refused a
 * timestamp is news about the channel, not a reason to end the seat.
 */
export interface PollerLockWriteFailure {
  /** The errno code the filesystem reported (`ENOSPC`, `EACCES`, `EROFS`, …). */
  code: string | undefined;
  /** One sentence for an operator: which file, and what the filesystem said. */
  message: string;
}

/** Injectable reads for the acquisition rule (tests supply a fake clock and
 *  process table; the live path uses the machine's). */
export interface AcquirePollerLockOptions {
  pidAlive?: (pid: number) => boolean;
  now?: () => number;
  /** Start time of a live pid, in epoch ms. Injected so the legacy arm can be
   *  tested without depending on the machine's process table. */
  pidStartedAt?: (pid: number) => number | undefined;
}
