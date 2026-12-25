/**
 * File-lock registry for multi-agent orchestration.
 *
 * Workers acquire locks on files they intend to modify. The master
 * checks for conflicts before spawning new workers. Lock state is
 * persisted to disk so multiple agent processes on the same machine
 * can coordinate.
 *
 * Lock file location: ~/.pi/agent/braid/projects/<sanitized-cwd>/locks.json
 * (per-CWD, shared across all agents working on the same project)
 *
 * Every read-modify-write cycle runs under an owner-token mutation lock
 * beside the registry (`locks.json.mutex`), and the registry itself is
 * written via temp file plus rename, so two processes acquiring or releasing
 * locks against the same project never lose each other's rows.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { getLockFilePath } from "../config/braid-paths.js";
import { createLogger } from "../core/logger.js";
import { withOwnerLockSync } from "../utils/owner-lock.js";

const log = createLogger("orchestrator:locks");

// ── Types ──────────────────────────────────────────────────────────────────

export interface LockEntry {
  workerId: string;
  branch: string;
  acquiredAt: number;
}

export interface LockRegistry {
  version: number;
  locks: Record<string, LockEntry>;
}

export interface Conflict {
  file: string;
  lockedBy: string;
  branch: string;
}

// ── Constants ──────────────────────────────────────────────────────────────

const LOCK_VERSION = 1;
const REGISTRY_MUTEX_TIMEOUT_MS = 10_000;
const REGISTRY_MUTEX_STALE_MS = 10_000;

// ── Internal helpers ───────────────────────────────────────────────────────

function lockFilePath(cwd?: string): string {
  return getLockFilePath(cwd ?? process.cwd());
}

function registryMutexPath(file: string): string {
  return `${file}.mutex`;
}

/** Run a registry read-modify-write under the cross-process mutation lock. */
function withRegistryMutation<T>(file: string, fn: () => T): T {
  return withOwnerLockSync(registryMutexPath(file), fn, {
    timeoutMs: REGISTRY_MUTEX_TIMEOUT_MS,
    staleMs: REGISTRY_MUTEX_STALE_MS,
    label: "lock registry mutation",
  });
}

/** Warned once per process about a lock registry that cannot be read or
 *  written (no absolute braid root resolves, or the write failed). The
 *  registry is advisory coordination state: a refusal must never be silent,
 *  but it must not take the orchestration call down either. */
let _warnedRegistryRefusal = false;

function reportRegistryRefusal(action: string, err: unknown): void {
  if (_warnedRegistryRefusal) return;
  _warnedRegistryRefusal = true;
  const message = err instanceof Error ? err.message : String(err);
  log.warn(`lock registry ${action} refused (${message}); locks are not durable this session`);
}

function loadRegistry(cwd?: string): LockRegistry {
  try {
    const file = lockFilePath(cwd);
    if (!existsSync(file)) return { version: LOCK_VERSION, locks: {} };
    const raw = readFileSync(file, "utf-8").trim();
    if (!raw) return { version: LOCK_VERSION, locks: {} };
    return JSON.parse(raw) as LockRegistry;
  } catch (err) {
    reportRegistryRefusal("read", err);
    return { version: LOCK_VERSION, locks: {} };
  }
}

/** Persist the registry atomically (temp file plus rename). Returns false
 *  when the write was refused, so a caller that claims a lock can refuse the
 *  claim instead of lying. */
function saveRegistry(registry: LockRegistry, cwd?: string): boolean {
  try {
    const file = lockFilePath(cwd);
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    try {
      writeFileSync(tmp, JSON.stringify(registry, null, 2), {
        encoding: "utf-8",
        mode: 0o600,
      });
      renameSync(tmp, file);
    } finally {
      if (existsSync(tmp)) {
        try {
          unlinkSync(tmp);
        } catch {
          // Already renamed.
        }
      }
    }
    return true;
  } catch (err) {
    reportRegistryRefusal("write", err);
    return false;
  }
}

// ── Public API ─────────────────────────────────────────────────────────────

/**
 * Acquire locks on the given files for a worker.
 * Returns true if all locks were acquired and persisted, false if any file is
 * already locked by a different worker or the registry could not be written
 * (an unwritten lock is not held; the refusal is logged).
 */
export function acquireLock(
  files: string[],
  workerId: string,
  branch: string,
  cwd?: string,
): boolean {
  try {
    const registryFile = lockFilePath(cwd);
    return withRegistryMutation(registryFile, () => {
      const registry = loadRegistry(cwd);

      for (const file of files) {
        const existing = registry.locks[file];
        if (existing && existing.workerId !== workerId) {
          return false; // Conflict: already locked by another worker
        }
      }

      const now = Date.now();
      for (const file of files) {
        registry.locks[file] = { workerId, branch, acquiredAt: now };
      }

      return saveRegistry(registry, cwd);
    });
  } catch (err) {
    reportRegistryRefusal("acquire", err);
    return false;
  }
}

/**
 * Release all locks held by a worker.
 */
export function releaseLock(workerId: string, cwd?: string): void {
  try {
    const registryFile = lockFilePath(cwd);
    withRegistryMutation(registryFile, () => {
      const registry = loadRegistry(cwd);
      for (const [file, entry] of Object.entries(registry.locks)) {
        if (entry.workerId === workerId) {
          delete registry.locks[file];
        }
      }
      saveRegistry(registry, cwd);
    });
  } catch (err) {
    reportRegistryRefusal("release", err);
  }
}

/**
 * Check which of the given files are locked by other workers.
 * Returns an array of conflicts.
 */
export function getConflicts(files: string[], cwd?: string): Conflict[] {
  const registry = loadRegistry(cwd);
  const conflicts: Conflict[] = [];

  for (const file of files) {
    const entry = registry.locks[file];
    if (entry) {
      conflicts.push({
        file,
        lockedBy: entry.workerId,
        branch: entry.branch,
      });
    }
  }

  return conflicts;
}

/**
 * Get all currently locked files.
 */
export function getAllLocks(cwd?: string): Record<string, LockEntry> {
  return loadRegistry(cwd).locks;
}
