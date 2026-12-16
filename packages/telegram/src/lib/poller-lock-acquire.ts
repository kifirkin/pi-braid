/**
 * Poller-lock acquisition and release: the liveness rule over a lock record,
 * the exit hook that releases this process's lock, holder/verdict descriptions
 * and `releasePollerLock`.
 */

import { execFileSync } from "node:child_process";
import { existsSync, unlinkSync } from "node:fs";
import type {
  AcquirePollerLockOptions,
  AcquirePollerLockResult,
  PollerLockInfo,
  PollerLockReason,
  PollerLockStamp,
  PollerLockTakeoverReason,
} from "./poller-lock-types.js";
import { POLLER_HEARTBEAT_STALE_MS } from "./poller-lock-types.js";
import {
  isPidAlive,
  readPollerLock,
  resolveInstanceId,
  writeLock,
} from "./poller-lock-record.js";
import { stopPollerHeartbeat } from "./poller-lock-heartbeat.js";

/**
 * Slack between the moment a pre-identity holder wrote its lock and the start
 * time of the process now answering to the same pid. A pid can be recycled, so a
 * live pid alone cannot prove that the recorded holder is still there; a process
 * that started well after the record was written is someone else.
 */
const LEGACY_PID_REUSE_SLACK_MS = 60_000;

// Best-effort release at process exit: the exit hook removes the lock this
// process last acquired. A hook that never runs (kill -9, crash) leaves the
// file behind, which is harmless: the next acquirer sees a dead or past-window
// record and takes the lock over.
let exitHookInstalled = false;
let heldLockPath: string | undefined;

/**
 * The exit hook's body, exported so a test can run it without exiting.
 * Ownership-checked on purpose: by the time a process exits, the file may name
 * a successor that took the channel over, and unlinking by path would hand the
 * singleton to a third process while the successor is still polling.
 */
export function releaseHeldLockAtExit(): void {
  if (!heldLockPath) return;
  releasePollerLock(heldLockPath);
}

function installExitRelease(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", releaseHeldLockAtExit);
}

/** Age of a heartbeat, rendered for a human reading a refusal. */
function describeHeartbeatAge(holder: PollerLockInfo, now: number): string {
  if (!Number.isFinite(holder.heartbeatAt)) return "no heartbeat recorded";
  const ageMs = now - (holder.heartbeatAt as number);
  const seconds = (Math.abs(ageMs) / 1000).toFixed(1);
  const rendered =
    Number(seconds) < 10
      ? `${seconds}s`
      : `${Math.round(Math.abs(ageMs) / 1000)}s`;
  // A heartbeat from the future is a skewed clock on the recording instance,
  // not a fresh holder; saying which way it is wrong keeps the refusal readable.
  return ageMs < 0
    ? `heartbeat ${rendered} in the future`
    : `heartbeat ${rendered} ago`;
}

/** Human-readable holder description for refusal messages. */
export function describeLockHolder(
  holder: PollerLockInfo,
  now: number = Date.now(),
): string {
  const since = Number.isFinite(holder.startedAt)
    ? new Date(holder.startedAt).toISOString()
    : "unknown time";
  const role = holder.role ?? "unknown role";
  const by = holder.startedBy ? `, started by ${holder.startedBy}` : "";
  const instance =
    typeof holder.instanceId === "string" && holder.instanceId
      ? ` on ${holder.instanceId}`
      : " on an instance that recorded no identity";
  return `pid ${holder.pid}${instance} since ${since} (${role}${by}), ${describeHeartbeatAge(holder, now)}`;
}

/**
 * One sentence per verdict: what the rule saw, and which holder a retry will
 * act on. A refusal an operator cannot classify is a support ticket; the four
 * situations (live holder, holder that stopped heartbeating, dead container,
 * garbled file) have to be tellable apart from the message alone.
 */
export function describeLockReason(
  reason: PollerLockReason,
  path: string,
): string {
  switch (reason) {
    case "held-same-instance":
      return "a live process on this instance holds it and its heartbeat is current, so it is polling, and this acquisition refuses until that heartbeat goes stale";
    case "held-across-namespace":
      return "the holder was recorded by another boot and its heartbeat is current, so it is polling (its pid is not evidence here), and this acquisition refuses until that heartbeat goes stale";
    case "stale-unknown":
      return `the holder records no readable heartbeat, so it cannot be judged live or gone, and this acquisition refuses rather than guess; inspect ${path} and remove it if its holder is finished`;
    case "fresh":
      return "no lock file held the channel";
    case "unreadable-file":
      return "the lock file named no readable holder, so nothing was displaced";
    case "same-pid-refresh":
      return "this process already held the lock";
    case "stale-same-instance":
      return "the holder shares this instance and is no longer polling (dead pid, or a heartbeat past the staleness window)";
    case "stale-across-namespace":
      return "the holder was recorded by another boot and its heartbeat is past the staleness window";
    case "stale-legacy":
      return "the holder was recorded by a build that kept no identity or heartbeat, and its pid is dead, so the channel is free";
    case "stale-legacy-recycled":
      return "the holder was recorded by a build that kept no identity or heartbeat, and the live pid now wearing its number started after that record was written, so it is a recycled pid and not the holder";
    case "held-legacy":
      return `the holder was recorded by a build that kept no identity or heartbeat, so liveness cannot be read from the record, and its pid is still alive; confirm it is not polling, then remove ${path} (a clean disable releases it)`;
  }
}

/** Whether a recorded heartbeat still counts as evidence that its process polls. */
function heartbeatIsCurrent(holder: PollerLockInfo, now: number): boolean {
  if (!Number.isFinite(holder.heartbeatAt)) return false;
  // A skewed or future-stamped heartbeat counts as current: the alternative is
  // displacing a holder that may be polling, which is the worse failure.
  return now - (holder.heartbeatAt as number) <= POLLER_HEARTBEAT_STALE_MS;
}

/**
 * Start time of a live pid in epoch ms, from `ps`. Undefined when ps cannot say:
 * an undated live pid is a refusal, never a takeover.
 */
function readPidStartedAt(pid: number): number | undefined {
  try {
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!out) return undefined;
    const parsed = Date.parse(out);
    return Number.isFinite(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Take the lock. The rule, in order:
 *
 * 1. no readable holder → acquire;
 * 2. this process's own record → acquire (session reload cycles re-arm);
 * 3. same instance, holder's pid dead → acquire, `stale-same-instance`;
 * 4. same instance, pid alive, heartbeat current → refuse `held-same-instance`;
 * 5. same instance, pid alive, heartbeat past the window → acquire,
 *    `stale-same-instance`: a live pid that stopped refreshing is not polling,
 *    and trusting it is what turns a stuck poller into a channel that never
 *    comes back;
 * 6. same instance, pid alive, no readable heartbeat → refuse `stale-unknown`
 *    (no evidence either way, so no guess);
 * 7. another boot or no recorded identity → refuse `held-across-namespace`
 *    while the heartbeat is current, acquire `stale-across-namespace` once it
 *    is not, and refuse `stale-unknown` when no heartbeat can be read at all.
 * 8. a record written before identity existed (`instanceId` absent, so no
 *    heartbeat ever): a dead pid is evidence enough, so acquire `stale-legacy`;
 *    a live pid whose process started later than the record was written is a
 *    recycled pid, so acquire `stale-legacy-recycled`; anything else refuses
 *    `held-legacy` and names the file, because a live pid we cannot date is the
 *    one case where guessing either steals a channel or wedges one.
 *
 * A takeover the rule allows still has to reach the disk: when the write fails,
 * the answer is `write-failed` and this process is not the owner.
 */
export function acquirePollerLock(
  path: string,
  stamp: PollerLockStamp,
  options: AcquirePollerLockOptions = {},
): AcquirePollerLockResult {
  const pidAlive = options.pidAlive ?? isPidAlive;
  const pidStartedAt = options.pidStartedAt ?? readPidStartedAt;
  const now = options.now ?? Date.now;
  const at = now();
  const instanceId = stamp.instanceId ?? resolveInstanceId();
  const existing = readPollerLock(path);

  const acquire = (
    reason: PollerLockTakeoverReason,
  ): AcquirePollerLockResult => {
    const record: PollerLockInfo = {
      pid: stamp.pid,
      startedAt: stamp.startedAt ?? at,
      instanceId,
      heartbeatAt: at,
      ...(stamp.role === undefined ? {} : { role: stamp.role }),
      ...(stamp.startedBy === undefined ? {} : { startedBy: stamp.startedBy }),
    };
    const failure = writeLock(path, record);
    // The file on disk still names the previous holder (or no holder at all):
    // this process did not acquire the channel, so it claims no exit hook and
    // reports the write rather than dying on it.
    if (failure !== undefined) {
      return { ok: false, reason: "write-failed", path, failure };
    }
    heldLockPath = path;
    installExitRelease();
    return {
      ok: true as const,
      reason,
      tookOver: existing !== undefined,
      ...(existing === undefined ? {} : { previous: existing }),
    };
  };

  if (existing === undefined) {
    // Distinguish "nothing there" from "something there that named no holder":
    // the second is an operator-visible takeover reason, not a clean start.
    return acquire(existsSync(path) ? "unreadable-file" : "fresh");
  }

  if (existing.instanceId === instanceId) {
    // Own pid first: a reload re-arm must re-take its own lock even though its
    // pid is alive by definition.
    if (existing.pid === stamp.pid) return acquire("same-pid-refresh");
    if (!pidAlive(existing.pid)) return acquire("stale-same-instance");
    if (!Number.isFinite(existing.heartbeatAt)) {
      return { ok: false, reason: "stale-unknown", holder: existing, path };
    }
    if (!heartbeatIsCurrent(existing, at))
      return acquire("stale-same-instance");
    return { ok: false, reason: "held-same-instance", holder: existing, path };
  }

  // A record from a build that had no instance identity and no heartbeat. Its
  // pid is the only field, and it is the field that used to wedge the channel:
  // the arm below read the absent heartbeat as "cannot tell" and refused
  // forever, even when the holder had died days earlier.
  if (existing.instanceId === undefined) {
    if (existing.pid === stamp.pid) return acquire("same-pid-refresh");
    if (!pidAlive(existing.pid)) return acquire("stale-legacy");
    const startedAt = pidStartedAt(existing.pid);
    const recordedAt = Number.isFinite(existing.startedAt)
      ? (existing.startedAt as number)
      : undefined;
    if (
      startedAt !== undefined &&
      recordedAt !== undefined &&
      startedAt - recordedAt > LEGACY_PID_REUSE_SLACK_MS
    ) {
      return acquire("stale-legacy-recycled");
    }
    return { ok: false, reason: "held-legacy", holder: existing, path };
  }

  if (!Number.isFinite(existing.heartbeatAt)) {
    return { ok: false, reason: "stale-unknown", holder: existing, path };
  }
  if (heartbeatIsCurrent(existing, at)) {
    return {
      ok: false,
      reason: "held-across-namespace",
      holder: existing,
      path,
    };
  }
  return acquire("stale-across-namespace");
}

/**
 * Release the lock, and only when this process holds it; a foreign lock is never
 * touched. The heartbeat stops here so a released lock cannot keep being
 * stamped fresh. Best-effort: reports whether the file was removed.
 */
export function releasePollerLock(path: string): boolean {
  const existing = readPollerLock(path);
  const ours =
    existing !== undefined &&
    existing.pid === process.pid &&
    existing.instanceId === resolveInstanceId();
  // An older record without an identity is still ours when the pid is: this
  // process wrote it before the identity field existed only within one run of
  // a single build, so a pid match is the whole evidence available.
  const legacyOurs =
    existing !== undefined &&
    existing.pid === process.pid &&
    existing.instanceId === undefined;
  stopPollerHeartbeat(path);
  if (!existing || !(ours || legacyOurs)) return false;
  try {
    unlinkSync(path);
  } catch {
    // already gone: treat as released
  }
  if (heldLockPath === path) heldLockPath = undefined;
  return true;
}
