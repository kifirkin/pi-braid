/**
 * Foreground stop for a detached process group whose leader is `pid`.
 *
 * A hard group kill cannot run a shell trap and takes background jobs with
 * it. The ladder here gives the foreground a chance to end on its own:
 *
 *   a. SIGINT the process group, falling back to the leader alone when the
 *      group call fails;
 *   b. wait for the leader to exit, bounded by a grace window, polling about
 *      50 ms;
 *   c. SIGKILL the leader shell itself;
 *   d. where ignored signals are readable (Linux `/proc/<pid>/status`),
 *      SIGKILL the group members that did NOT ignore SIGINT. A background job
 *      ignores SIGINT by disposition, so it survives; a foreground process that
 *      trapped or did not ignore SIGINT has already ended from step (a). On a
 *      platform without `/proc` (macOS), skip the sweep: the same background
 *      job survives there too.
 *
 * Every signal is best-effort: a process that is already gone raises ESRCH
 * and is ignored. Windows has no process-group signalling here: the leader is
 * killed alone.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Grace between SIGINT and SIGKILL when no override is given. */
export const DEFAULT_STOP_GRACE_MS = 2000;

/** Poll cadence while waiting out the grace window. */
const POLL_INTERVAL_MS = 50;

/** SIGINT is signal 2, so its bit in a `SigIgn` mask is bit (2 - 1). */
export const SIGINT_IGNORE_BIT = 0x2;

/** The procfs mount the Linux survivor sweep reads. */
const PROC_ROOT = "/proc";

/** One process in the group: its pid and its `/proc/<pid>/status` text. */
export interface ProcMember {
  pid: number;
  status: string;
}

/** Send a signal to one process, ignoring a process that is already gone. */
function signalQuietly(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // ESRCH (already gone) or EPERM: best-effort, nothing left to do.
  }
}

/** SIGINT the group, falling back to the leader alone when the group call fails. */
function signalGroupOrLeader(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    signalQuietly(pid, signal);
  }
}

/** Whether `pid` still answers a zero signal. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The ignored-signal mask from a `/proc/<pid>/status` text, or null when the
 * text carries no readable `SigIgn` line. The kernel prints the mask as a
 * 64-bit hex word; only its low 32 bits are parsed, because a full 64-bit
 * value loses its low bits in an IEEE-754 number while the signals this
 * module reads (SIGINT is 2) sit in the low word.
 */
export function parseSigIgnMask(statusText: string): number | null {
  const match = /^SigIgn:\s*([0-9a-fA-F]+)\s*$/m.exec(statusText);
  if (!match) return null;
  const lowBits = match[1]!.slice(-8);
  const mask = Number.parseInt(lowBits, 16);
  return Number.isNaN(mask) ? null : mask;
}

/** Whether the status text says SIGINT is ignored (a background disposition). */
export function isIgnoringSigInt(statusText: string): boolean {
  const mask = parseSigIgnMask(statusText);
  return mask !== null && (mask & SIGINT_IGNORE_BIT) !== 0;
}

/** The process-group id from a `/proc/<pid>/status` text (`NSpgid`), or null. */
export function parseGroupId(statusText: string): number | null {
  const match = /^NSpgid:\s*(\d+)\s*$/m.exec(statusText);
  if (!match) return null;
  const pgid = Number(match[1]);
  return Number.isInteger(pgid) ? pgid : null;
}

/**
 * Every readable process whose `/proc/<pid>/status` names `pgid` as its group.
 * A proc root can be injected so the Linux rule is testable from a fixture tree
 * on a platform that mounts no procfs.
 */
export function groupMembers(pgid: number, procRoot = PROC_ROOT): ProcMember[] {
  let names: string[];
  try {
    names = readdirSync(procRoot);
  } catch {
    return [];
  }
  const members: ProcMember[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let status: string;
    try {
      status = readFileSync(join(procRoot, name, "status"), "utf8");
    } catch {
      // The process exited between the directory read and the status read.
      continue;
    }
    if (parseGroupId(status) === pgid) members.push({ pid: Number(name), status });
  }
  return members;
}

/**
 * Members that did NOT ignore SIGINT, excluding `excludePid` when named. These
 * are the foreground-like survivors the Linux rule kills; an ignoring member
 * is a background job and stays alive.
 */
export function foregroundSurvivors(
  members: readonly ProcMember[],
  excludePid?: number,
): ProcMember[] {
  return members.filter((member) => member.pid !== excludePid && !isIgnoringSigInt(member.status));
}

export interface KillSurvivorsOptions {
  /** Procfs root to read; defaults to `/proc`. */
  procRoot?: string;
  /** Signal sender; injectable so a fixture never signals a real process. */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** A pid already killed (the leader) that the sweep skips. */
  excludePid?: number;
}

/**
 * Linux rule: SIGKILL the group members whose `SigIgn` has the SIGINT bit
 * clear, leaving SIGINT-ignoring background members alone. Returns the pids
 * that were signalled.
 */
export function killForegroundSurvivors(
  pgid: number,
  options: KillSurvivorsOptions = {},
): number[] {
  const kill = options.kill ?? signalQuietly;
  const survivors = foregroundSurvivors(groupMembers(pgid, options.procRoot), options.excludePid);
  for (const member of survivors) kill(member.pid, "SIGKILL");
  return survivors.map((member) => member.pid);
}

export interface StopForegroundOptions {
  /** Milliseconds to wait after SIGINT before SIGKILL; default 2000. */
  graceMs?: number;
  /** Whether the leader has exited; defaults to a zero-signal probe. */
  exited?: () => boolean;
}

/**
 * Stop the foreground of a detached group whose leader is `pid`: SIGINT the
 * group, wait up to `graceMs` for `exited()`, SIGKILL the leader, and on a
 * platform that exposes `/proc` sweep the non-ignoring group members. Never
 * throws for a process that is already gone.
 */
export async function stopForeground(
  pid: number,
  options: StopForegroundOptions = {},
): Promise<void> {
  if (process.platform === "win32") {
    // No process-group signalling: stop the leader alone.
    signalQuietly(pid, "SIGKILL");
    return;
  }

  const graceMs = options.graceMs ?? DEFAULT_STOP_GRACE_MS;
  const exited = options.exited ?? (() => !isAlive(pid));

  // a. Let the foreground end itself: a shell trap runs on SIGINT, and a
  //    background job ignores it.
  signalGroupOrLeader(pid, "SIGINT");

  // b. Wait for the leader to exit, bounded by the grace window.
  const deadline = Date.now() + Math.max(0, graceMs);
  while (!exited()) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(POLL_INTERVAL_MS, remaining));
  }

  // c. Kill the leader shell alone; group-killing here would take a surviving
  //    background job with it, which is the outcome the ladder exists to avoid.
  signalQuietly(pid, "SIGKILL");

  // d. On Linux, sweep the group's non-ignoring members. A platform without
  //    `/proc` cannot tell which members ignore SIGINT, so it leaves them be.
  if (existsSync(join(PROC_ROOT, "self", "status"))) {
    killForegroundSurvivors(pid, { excludePid: pid });
  }
}
