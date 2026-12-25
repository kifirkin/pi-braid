/**
 * Cross-process owner-token file lock shared by the persistent registries
 * and the memory disk stores.
 *
 * Mutual exclusion alone is not enough for a lock that can outlive its holder:
 * a crashed holder leaves a file behind, and a long-running holder must not
 * lose its lock to a contender that only looked at the clock. Every lock file
 * carries `{ token, pid, hostname, at, heartbeatAt }`:
 *
 * - Acquire is an atomic exclusive create (`open(..., "wx")`), so two
 *   contenders can never both create the same lock. Contenders poll until a
 *   timeout and the refusal names the holder (pid, host, acquisition time).
 * - Release reads the lock and unlinks it only while it still carries this
 *   holder's token, so a stale release never deletes a newer owner's lock.
 * - A holder refreshes `heartbeatAt` (and the file mtime) while it works, so a
 *   long critical section never ages into staleness.
 * - A lock is stale only when its last activity is older than `staleMs` AND
 *   (the holder is on this host and its pid is gone, or its age passed the
 *   hard `ceilingMs`). A record the process cannot read is reclaimable once
 *   its mtime is past `staleMs`. A record from another host is never judged by
 *   pid, only by the ceiling.
 * - Stale recovery moves the lock aside with an atomic rename to a unique
 *   sibling before deleting it, and restores it untouched if the token changed
 *   after the staleness read. Only one contender can win the rename.
 */

import { randomBytes } from "node:crypto";
import {
  closeSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { createLogger } from "../core/logger.js";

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

function inspectStale(lockPath: string, now: number, options: NormalizedOptions): StaleInspection {
  let raw: string;
  let mtimeMs: number;
  try {
    raw = readFileSync(lockPath, "utf-8");
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch {
    return { stale: false, record: null, reason: "" };
  }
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

/**
 * Atomically remove the lock at `lockPath` only when it still carries
 * `expectedToken` (null matches an unreadable record). The lock is moved aside
 * with one rename, so only one contender can win; a record whose token changed
 * after the staleness read is restored if the path is still free, and left for
 * its live holder.
 */
export function reclaimStaleLock(lockPath: string, expectedToken: string | null): boolean {
  const movedPath = `${lockPath}.steal-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    renameSync(lockPath, movedPath);
  } catch {
    return false;
  }
  let movedRecord: OwnerLockRecord | null = null;
  try {
    movedRecord = parseLockRecord(readFileSync(movedPath, "utf-8"));
  } catch {
    movedRecord = null;
  }
  const matches =
    expectedToken === null
      ? movedRecord === null
      : movedRecord !== null && movedRecord.token === expectedToken;
  if (!matches) {
    try {
      linkSync(movedPath, lockPath);
    } catch {
      // A new holder took the path while this contender held the stale snapshot.
    }
    try {
      unlinkSync(movedPath);
    } catch {
      // Already gone.
    }
    return false;
  }
  try {
    unlinkSync(movedPath);
  } catch {
    // Already gone.
  }
  return true;
}

/** Unlink `lockPath` only while it still carries `token`. */
export function releaseOwnerLock(lockPath: string, token: string): boolean {
  let raw: string;
  try {
    raw = readFileSync(lockPath, "utf-8");
  } catch {
    return false;
  }
  const current = parseLockRecord(raw);
  if (!current || current.token !== token) return false;
  try {
    unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

/** Refresh `heartbeatAt` (and the file mtime) while `record.token` still owns the lock. */
export function refreshOwnerLock(lockPath: string, record: OwnerLockRecord): boolean {
  try {
    const current = parseLockRecord(readFileSync(lockPath, "utf-8"));
    if (!current || current.token !== record.token) return false;
  } catch {
    return false;
  }
  const next: OwnerLockRecord = { ...record, heartbeatAt: new Date().toISOString() };
  const tmpPath = `${lockPath}.hb-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmpPath, JSON.stringify(next), { encoding: "utf-8", mode: 0o600 });
    // Re-read immediately before the atomic replace so a lock taken over is left alone.
    const recheck = parseLockRecord(readFileSync(lockPath, "utf-8"));
    if (!recheck || recheck.token !== record.token) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Nothing to clean up.
      }
      return false;
    }
    renameSync(tmpPath, lockPath);
    record.heartbeatAt = next.heartbeatAt;
    return true;
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Nothing to clean up.
    }
    return false;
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
  holder: OwnerLockRecord | null,
  options: NormalizedOptions,
): OwnerLockTimeoutError {
  const error = new OwnerLockTimeoutError(lockPath, options.timeoutMs, holder, options.label);
  log.warn(error.message);
  return error;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Acquire the lock synchronously, polling until `timeoutMs`. */
export function acquireOwnerLockSync(lockPath: string, options: OwnerLockOptions = {}): OwnerLock {
  const opts = normalizeOptions(options);
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + opts.timeoutMs;
  for (;;) {
    try {
      const record = newRecord();
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeFileSync(fd, JSON.stringify(record));
      } finally {
        closeSync(fd);
      }
      return makeHandle(lockPath, record);
    } catch (err) {
      if ((err as { code?: string }).code !== "EEXIST") throw err;
      const inspection = inspectStale(lockPath, Date.now(), opts);
      if (inspection.stale && reclaimStaleLock(lockPath, inspection.record?.token ?? null)) {
        log.warn(`${opts.label}: reclaimed stale lock ${lockPath} (${inspection.reason})`);
        continue;
      }
      if (Date.now() >= deadline) throw timeoutError(lockPath, inspection.record, opts);
      sleepSync(opts.pollMs);
    }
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
    try {
      const record = newRecord();
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify(record), "utf-8");
      } finally {
        await handle.close().catch(() => {});
      }
      return makeHandle(lockPath, record);
    } catch (err) {
      if ((err as { code?: string }).code !== "EEXIST") throw err;
      const inspection = inspectStale(lockPath, Date.now(), opts);
      if (inspection.stale && reclaimStaleLock(lockPath, inspection.record?.token ?? null)) {
        log.warn(`${opts.label}: reclaimed stale lock ${lockPath} (${inspection.reason})`);
        continue;
      }
      if (Date.now() >= deadline) throw timeoutError(lockPath, inspection.record, opts);
      await sleep(opts.pollMs);
    }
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
