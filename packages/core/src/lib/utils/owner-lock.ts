/**
 * Cross-process owner-token file lock shared by the persistent registries
 * and the memory disk stores.
 *
 * Mutual exclusion alone is not enough for a lock that can outlive its holder:
 * a crashed holder leaves a file behind, and a long-running holder must not
 * lose its lock to a contender that only looked at the clock. Every lock file
 * carries `{ token, pid, hostname, at, heartbeatAt }`:
 *
 * - Every mutation of the lock path (acquire, stale reclaim, release, heartbeat)
 *   runs under a guard directory `<lockPath>.guard` created with atomic `mkdir`
 *   (`owner-lock-guard.ts`), so read-judge-change is one step from every guarded
 *   caller's point of view.
 * - Creation writes the complete record to a temp file and hard-links it into
 *   place, so `lockPath` never exists as an empty half-written record.
 * - Release removes the lock only while it still carries this holder's token.
 * - A lock is stale only when its last activity is older than `staleMs` AND
 *   (the holder is on this host and its pid is gone, or its age passed the
 *   hard `ceilingMs`). A record the process cannot read is reclaimable once
 *   its mtime is past `staleMs`. A record from another host is never judged by
 *   pid, only by the ceiling.
 */

import { randomBytes } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { createLogger } from "../core/logger.js";
import {
  dropGuard,
  GUARD_WAIT_MS,
  sleep,
  sleepSync,
  takeGuardAsync,
  takeGuardSync,
} from "./owner-lock-guard.js";

const log = createLogger("owner-lock");

const THIS_HOST = hostname();

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_POLL_MS = 10;
const DEFAULT_STALE_MS = 10_000;
const DEFAULT_CEILING_MS = 10 * 60_000;

export interface OwnerLockRecord {
  token: string;
  pid: number;
  hostname: string;
  at: string;
  heartbeatAt: string;
}

export interface OwnerLockOptions {
  /** How long a contender waits for the lock before refusing. */
  timeoutMs?: number;
  /** Delay between contender polls. */
  pollMs?: number;
  /** Minimum inactivity age before a dead holder's lock may be recycled. */
  staleMs?: number;
  /** Hard age ceiling past which any holder's lock is recycled (pid reuse). */
  ceilingMs?: number;
  /** How often a held async lock refreshes its heartbeat. */
  heartbeatMs?: number;
  /** Label used in timeout messages and log lines. */
  label?: string;
}

export interface OwnerLock {
  readonly path: string;
  readonly token: string;
  readonly record: OwnerLockRecord;
  /** Release only if the lock still carries this handle's token. */
  release(): boolean;
  /** Refresh the lock's heartbeat while this handle still owns it. */
  heartbeat(): boolean;
}

interface NormalizedOptions {
  timeoutMs: number;
  pollMs: number;
  staleMs: number;
  ceilingMs: number;
  heartbeatMs: number;
  label: string;
}

export class OwnerLockTimeoutError extends Error {
  readonly lockPath: string;
  readonly holder: OwnerLockRecord | null;

  constructor(lockPath: string, timeoutMs: number, holder: OwnerLockRecord | null, label: string) {
    super(
      `${label}: timed out after ${timeoutMs}ms waiting for ${lockPath} held by ${describeHolder(
        holder,
      )}`,
    );
    this.name = "OwnerLockTimeoutError";
    this.lockPath = lockPath;
    this.holder = holder;
  }
}

function positive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizeOptions(options: OwnerLockOptions): NormalizedOptions {
  const staleMs = positive(options.staleMs, DEFAULT_STALE_MS);
  const ceilingMs = Math.max(positive(options.ceilingMs, DEFAULT_CEILING_MS), staleMs + 1);
  const timeoutMs = positive(options.timeoutMs, DEFAULT_TIMEOUT_MS);
  const pollMs = positive(options.pollMs, DEFAULT_POLL_MS);
  const heartbeatMs = positive(options.heartbeatMs, Math.max(10, Math.floor(staleMs / 3)));
  return {
    timeoutMs,
    pollMs,
    staleMs,
    ceilingMs,
    heartbeatMs,
    label: options.label ?? "owner lock",
  };
}

function newToken(): string {
  return `${process.pid}-${Date.now().toString(36)}-${randomBytes(12).toString("hex")}`;
}

function parseLockRecord(raw: string): OwnerLockRecord | null {
  try {
    const value = JSON.parse(raw) as Partial<OwnerLockRecord> | null;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    if (typeof value.token !== "string" || value.token.length === 0) return null;
    if (typeof value.pid !== "number" || !Number.isInteger(value.pid)) return null;
    if (typeof value.hostname !== "string" || value.hostname.length === 0) return null;
    const at = typeof value.at === "string" ? value.at : null;
    const heartbeatAt = typeof value.heartbeatAt === "string" ? value.heartbeatAt : at;
    if (at === null || heartbeatAt === null) return null;
    return { token: value.token, pid: value.pid, hostname: value.hostname, at, heartbeatAt };
  } catch {
    return null;
  }
}

function parseTime(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** The newest time this record was known to be alive: heartbeat, then acquire, then mtime. */
function recordActivityMs(record: OwnerLockRecord, mtimeMs: number): number {
  const times = [parseTime(record.heartbeatAt), parseTime(record.at)].filter(
    (value): value is number => value !== null,
  );
  return times.length > 0 ? Math.max(...times) : mtimeMs;
}

function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the pid exists under another user; only ESRCH says it is gone.
    return (err as { code?: string }).code !== "ESRCH";
  }
}

function formatAge(ms: number): string {
  const value = Math.max(0, ms);
  if (value < 1_000) return `${Math.round(value)}ms`;
  const seconds = Math.round(value / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes === 1 ? "1m" : `${minutes}m`;
  return `${Math.floor(minutes / 60)}h`;
}

function describeHolder(record: OwnerLockRecord | null): string {
  if (!record) return "an unreadable lock record";
  return `pid ${record.pid} on ${record.hostname} since ${record.at}`;
}

interface StaleInspection {
  stale: boolean;
  record: OwnerLockRecord | null;
  reason: string;
}

function judgeRecord(
  raw: string,
  mtimeMs: number,
  now: number,
  options: NormalizedOptions,
): StaleInspection {
  const record = parseLockRecord(raw);
  if (!record) {
    return now - mtimeMs > options.staleMs
      ? {
          stale: true,
          record: null,
          reason: `unreadable record is ${formatAge(now - mtimeMs)} old`,
        }
      : { stale: false, record: null, reason: "" };
  }
  const age = now - recordActivityMs(record, mtimeMs);
  if (age > options.ceilingMs) {
    return {
      stale: true,
      record,
      reason: `age ${formatAge(age)} past the ${formatAge(options.ceilingMs)} ceiling`,
    };
  }
  if (age <= options.staleMs) return { stale: false, record, reason: "" };
  if (record.hostname !== THIS_HOST) return { stale: false, record, reason: "" };
  if (!processIsAlive(record.pid)) {
    return {
      stale: true,
      record,
      reason: `holder pid ${record.pid} is gone on ${THIS_HOST}`,
    };
  }
  return { stale: false, record, reason: "" };
}

function readCurrentRecord(lockPath: string): OwnerLockRecord | null {
  try {
    return parseLockRecord(readFileSync(lockPath, "utf-8"));
  } catch {
    return null;
  }
}

/** Write the whole record to a temp file, then `link` it into place (`EEXIST` if taken). */
function tryCreateLinked(lockPath: string, record: OwnerLockRecord): boolean {
  const temp = `${lockPath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(temp, JSON.stringify(record), { encoding: "utf-8", mode: 0o600 });
    linkSync(temp, lockPath);
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === "EEXIST") return false;
    throw err;
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // Temp already gone or never created; the lock inode stays linked.
    }
  }
}

/**
 * Remove `lockPath` iff its current record token matches `expectedToken` (`null`
 * matches an unreadable record), serialized by the guard directory.
 */
export function reclaimStaleLock(lockPath: string, expectedToken: string | null): boolean {
  const guard = takeGuardSync(lockPath, Date.now() + GUARD_WAIT_MS);
  if (!guard) return false;
  try {
    const raw = readFileSync(lockPath, "utf-8");
    const current = parseLockRecord(raw);
    const matches =
      expectedToken === null
        ? current === null
        : current !== null && current.token === expectedToken;
    if (!matches) return false;
    unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  } finally {
    dropGuard(guard);
  }
}

/** Unlink `lockPath` only while it still carries `token`, serialized by the guard. */
export function releaseOwnerLock(lockPath: string, token: string): boolean {
  const guard = takeGuardSync(lockPath, Date.now() + GUARD_WAIT_MS);
  if (!guard) return false;
  try {
    const current = readCurrentRecord(lockPath);
    if (!current || current.token !== token) return false;
    unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  } finally {
    dropGuard(guard);
  }
}

/** Refresh `heartbeatAt` (and mtime) while `record.token` still owns the lock. */
export function refreshOwnerLock(lockPath: string, record: OwnerLockRecord): boolean {
  const guard = takeGuardSync(lockPath, Date.now() + GUARD_WAIT_MS);
  if (!guard) return false;
  try {
    const current = readCurrentRecord(lockPath);
    if (!current || current.token !== record.token) return false;
    const next: OwnerLockRecord = { ...record, heartbeatAt: new Date().toISOString() };
    const tmpPath = `${lockPath}.hb-${process.pid}-${randomBytes(4).toString("hex")}`;
    try {
      writeFileSync(tmpPath, JSON.stringify(next), { encoding: "utf-8", mode: 0o600 });
      renameSync(tmpPath, lockPath);
    } finally {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Rename already consumed the temp file.
      }
    }
    record.heartbeatAt = next.heartbeatAt;
    return true;
  } catch {
    return false;
  } finally {
    dropGuard(guard);
  }
}

function makeHandle(lockPath: string, record: OwnerLockRecord): OwnerLock {
  return {
    path: lockPath,
    token: record.token,
    record,
    release: () => releaseOwnerLock(lockPath, record.token),
    heartbeat: () => refreshOwnerLock(lockPath, record),
  };
}

function newRecord(): OwnerLockRecord {
  const at = new Date().toISOString();
  return { token: newToken(), pid: process.pid, hostname: THIS_HOST, at, heartbeatAt: at };
}

function timeoutError(
  lockPath: string,
  options: NormalizedOptions,
  holder: OwnerLockRecord | null,
): OwnerLockTimeoutError {
  const error = new OwnerLockTimeoutError(lockPath, options.timeoutMs, holder, options.label);
  log.warn(error.message);
  return error;
}

type StepOutcome =
  | { kind: "acquired"; record: OwnerLockRecord }
  | { kind: "wait"; holder: OwnerLockRecord | null };

/** One atomic read-judge-create step under the guard directory. */
function stepAcquireLocked(
  lockPath: string,
  record: OwnerLockRecord,
  opts: NormalizedOptions,
): StepOutcome {
  let raw: string | null;
  let mtimeMs: number;
  try {
    raw = readFileSync(lockPath, "utf-8");
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch {
    raw = null;
    mtimeMs = 0;
  }
  const holder = raw !== null ? parseLockRecord(raw) : null;
  if (raw !== null) {
    const inspection = judgeRecord(raw, mtimeMs, Date.now(), opts);
    if (!inspection.stale) return { kind: "wait", holder };
    unlinkSync(lockPath);
    log.warn(`${opts.label}: reclaimed stale lock ${lockPath} (${inspection.reason})`);
  }
  if (!tryCreateLinked(lockPath, record)) return { kind: "wait", holder };
  return { kind: "acquired", record };
}

/** Acquire the lock synchronously, polling until `timeoutMs`. */
export function acquireOwnerLockSync(lockPath: string, options: OwnerLockOptions = {}): OwnerLock {
  const opts = normalizeOptions(options);
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + opts.timeoutMs;
  for (;;) {
    const record = newRecord();
    const guardDeadline = Math.min(deadline, Date.now() + GUARD_WAIT_MS);
    const guard = takeGuardSync(lockPath, guardDeadline);
    if (guard) {
      try {
        const step = stepAcquireLocked(lockPath, record, opts);
        if (step.kind === "acquired") return makeHandle(lockPath, step.record);
        if (Date.now() >= deadline) throw timeoutError(lockPath, opts, step.holder);
      } finally {
        dropGuard(guard);
      }
    } else if (Date.now() >= deadline) {
      throw timeoutError(lockPath, opts, readCurrentRecord(lockPath));
    }
    sleepSync(opts.pollMs);
  }
}

/** Acquire the lock asynchronously, polling until `timeoutMs`. */
export async function acquireOwnerLock(
  lockPath: string,
  options: OwnerLockOptions = {},
): Promise<OwnerLock> {
  const opts = normalizeOptions(options);
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + opts.timeoutMs;
  for (;;) {
    const record = newRecord();
    const guardDeadline = Math.min(deadline, Date.now() + GUARD_WAIT_MS);
    const guard = await takeGuardAsync(lockPath, guardDeadline);
    if (guard) {
      try {
        const step = stepAcquireLocked(lockPath, record, opts);
        if (step.kind === "acquired") return makeHandle(lockPath, step.record);
        if (Date.now() >= deadline) throw timeoutError(lockPath, opts, step.holder);
      } finally {
        dropGuard(guard);
      }
    } else if (Date.now() >= deadline) {
      throw timeoutError(lockPath, opts, readCurrentRecord(lockPath));
    }
    await sleep(opts.pollMs);
  }
}

/** Run `fn` under the lock, refreshing the heartbeat while it runs. */
export async function withOwnerLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: OwnerLockOptions = {},
): Promise<T> {
  const opts = normalizeOptions(options);
  const lock = await acquireOwnerLock(lockPath, options);
  const timer = setInterval(() => {
    lock.heartbeat();
  }, opts.heartbeatMs);
  timer.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(timer);
    lock.release();
  }
}

/** Run `fn` under the lock synchronously. */
export function withOwnerLockSync<T>(
  lockPath: string,
  fn: () => T,
  options: OwnerLockOptions = {},
): T {
  const lock = acquireOwnerLockSync(lockPath, options);
  try {
    return fn();
  } finally {
    lock.release();
  }
}
