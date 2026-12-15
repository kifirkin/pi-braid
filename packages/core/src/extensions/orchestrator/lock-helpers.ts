/**
 * Orchestrator extension — helpers for repo-root resolution and lock booking.
 *
 * The files a worker holds are booked through `bookWorkerLocks`, the one seat
 * spawn-worker, register-worker and update-worker share so the three cannot
 * drift; the read-only half refuses before anything mutates.
 */

import { isAbsolute, normalize as normalizePath, sep } from "node:path";
import {
  acquireLock,
  getAllLocks,
  getConflicts,
  findRepoRoot,
  type Conflict,
  type LockEntry,
} from "../../lib/orchestrator/index.js";

/**
 * Resolve the repo root: explicit `cwd` param wins, otherwise auto-detect
 * from file paths. Returns undefined if no git repo is found.
 */
export function resolveCwd(cwd?: string, files?: string[]): string | undefined {
  if (cwd) return cwd;
  if (files && files.length > 0) return findRepoRoot(files);
  return undefined;
}

/**
 * The files in `files` currently held by a worker other than `workerId`.
 * The read-only half of lock booking: a caller uses it to refuse before it
 * mutates anything (spawn-worker checks before it creates a branch).
 */
export function filesHeldByOthers(
  files: string[] | undefined,
  workerId: string,
  cwd: string | undefined,
): Conflict[] {
  if (!files || files.length === 0) return [];
  return getConflicts(files, cwd).filter((c) => c.lockedBy !== workerId);
}

/**
 * Write the worker's lock rows for its declared files — the one seat where
 * spawn-worker, register-worker and update-worker turn files into locks, so
 * the three cannot drift on which files a worker holds. A file another worker
 * holds blocks the whole booking and nothing is written; a row the same worker
 * already holds is refreshed with the current branch. `files` absent or empty
 * is a no-op. Returns the blocking rows (empty on success).
 */
export function bookWorkerLocks(
  workerId: string,
  files: string[] | undefined,
  branch: string,
  cwd: string | undefined,
): Conflict[] {
  if (!files || files.length === 0) return [];
  const blockers = filesHeldByOthers(files, workerId, cwd);
  if (blockers.length > 0) return blockers;
  if (!acquireLock(files, workerId, branch, cwd)) {
    return filesHeldByOthers(files, workerId, cwd);
  }
  return [];
}

/** One refused file in a lock request: the file and the worker holding it. */
export interface LockFileConflict {
  file: string;
  holder: string;
}

/**
 * The outcome of booking extra files for a worker mid-run: every file granted
 * or none. A file another worker holds returns the conflict list with the
 * holder named and writes nothing; a file the worker already holds is
 * reported as `already`, never duplicated.
 */
export type LockFilesOutcome =
  | { ok: true; granted: string[]; already: string[]; locks: Record<string, LockEntry> }
  | { ok: false; refusedBy: "conflict"; offendingId: string; conflicts: LockFileConflict[] }
  | { ok: false; refusedBy: "write-refused"; reason: string };

/**
 * Normalise the repo-relative paths a lock request names: reject empties,
 * absolute paths, paths that climb out of the repository, and duplicates
 * within the request. Throws before anything is written, so the request is
 * atomic.
 */
export function normalizeLockFiles(files: string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of files) {
    if (typeof raw !== "string" || raw.trim() === "") {
      throw new Error("lock-files: every file must be a non-empty repo-relative path");
    }
    const trimmed = raw.trim();
    if (isAbsolute(trimmed)) {
      throw new Error(`lock-files: ${raw} is absolute; pass repo-relative paths`);
    }
    let clean = normalizePath(trimmed);
    while (clean.length > 1 && clean.endsWith(sep)) clean = clean.slice(0, -1);
    if (clean === "." || clean === ".." || clean.startsWith(`..${sep}`)) {
      throw new Error(`lock-files: ${raw} is outside the repository; pass repo-relative paths`);
    }
    if (seen.has(clean)) {
      throw new Error(`lock-files: duplicate path ${clean}; list each file once`);
    }
    seen.add(clean);
    normalized.push(clean);
  }
  return normalized;
}

/** The refusal shape a conflicting lock request returns, naming the first holder. */
function conflictOutcome(conflicts: LockFileConflict[]): LockFilesOutcome {
  return {
    ok: false,
    refusedBy: "conflict",
    offendingId: conflicts[0].holder,
    conflicts,
  };
}

/**
 * Book extra files for a worker against the same lock table admission writes
 * to, through the same primitives `getAllLocks` and `acquireLock` (no direct
 * JSON reads or writes). Every file is checked before any row is written, and
 * a file this worker already holds is reported in `already` without touching
 * its row, so repeating the request changes nothing. A conflict on any file
 * refuses the whole request and grants nothing.
 */
export function bookLockFiles(
  workerId: string,
  files: string[],
  branch: string,
  cwd: string | undefined,
): LockFilesOutcome {
  const held = getAllLocks(cwd);
  const conflicts: LockFileConflict[] = [];
  const already: string[] = [];
  const toGrant: string[] = [];
  for (const file of files) {
    const row = held[file];
    if (row && row.workerId !== workerId) conflicts.push({ file, holder: row.workerId });
    else if (row) already.push(file);
    else toGrant.push(file);
  }
  if (conflicts.length > 0) return conflictOutcome(conflicts);

  if (toGrant.length > 0 && !acquireLock(toGrant, workerId, branch, cwd)) {
    // The table changed between the read and the write, or the registry could
    // not be written. Re-read it: a holder is a conflict, no holder is a write
    // refusal; neither grants anything.
    const current = getAllLocks(cwd);
    const raced = files
      .map((file) => ({ file, holder: current[file]?.workerId }))
      .filter(
        (entry): entry is LockFileConflict =>
          entry.holder !== undefined && entry.holder !== workerId,
      );
    if (raced.length > 0) return conflictOutcome(raced);
    return {
      ok: false,
      refusedBy: "write-refused",
      reason: "the lock registry could not be written; no locks were granted",
    };
  }

  const after = getAllLocks(cwd);
  const locks: Record<string, LockEntry> = {};
  for (const [file, row] of Object.entries(after)) {
    if (row.workerId === workerId) locks[file] = row;
  }
  return { ok: true, granted: toGrant, already, locks };
}

/** Render lock conflicts as the indented block the CONFLICT refusals print. */
export function conflictLines(conflicts: Conflict[]): string {
  return conflicts.map((c) => `  ${c.file} — locked by ${c.lockedBy} (${c.branch})`).join("\n");
}
