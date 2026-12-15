/**
 * Orchestrator extension — helpers for repo-root resolution and lock booking.
 *
 * The files a worker holds are booked through `bookWorkerLocks`, the one seat
 * spawn-worker, register-worker and update-worker share so the three cannot
 * drift; the read-only half refuses before anything mutates.
 */

import {
  acquireLock,
  getConflicts,
  findRepoRoot,
  type Conflict,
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

/** Render lock conflicts as the indented block the CONFLICT refusals print. */
export function conflictLines(conflicts: Conflict[]): string {
  return conflicts.map((c) => `  ${c.file} — locked by ${c.lockedBy} (${c.branch})`).join("\n");
}
