/**
 * Worker verdict computation: evaluateWorker over one row's evidence and
 * checkWorker's located-registry read.
 */

import { existsSync } from "node:fs";
import { getAllLocks } from "../locks.js";
import { derivedCloser } from "./worker-close-provenance.js";
import {
  countBranchAhead,
  describeBlockers,
  fileAgeSec,
  fileMtimeMs,
  normalizeLiveStatus,
  summarizeGates,
  workerEffectEvidence,
} from "./worker-effect-evidence.js";
import { unsatisfiedDependencies } from "./worker-queue.js";
import { locateResultSchema } from "./worker-result-schema.js";
import { locateWorker } from "./worker-store.js";
import type { WorkerCheckOptions, WorkerCheckResult, WorkerEntry } from "./worker-types.js";
import { DEFAULT_STALLED_AFTER_SEC } from "./worker-vocabulary.js";

// ── Verdict computation ────────────────────────────────────────────────────

/**
 * Compute the verdict for a worker entry. `completed` requires the output
 * file to exist and the result schema to parse (impl spec also requires at
 * least one commit on the worker branch); a live "done"/"idle" status with
 * missing evidence is encoded as `false-done`, never `completed`.
 *
 * The branch-ahead count uses `entry.branch`, falling back to the branch on
 * this worker's lock rows (`opts.fallbackBranch`) when the entry has none, so
 * an entry with a stale null branch does not hide a branch that carries the
 * worker's commit.
 *
 * Liveness, when the parent passes no live state, comes from the recorded
 * session file's mtime: written within the stall window reads as `working`,
 * frozen without an output reads as `stalled`, and no recorded session leaves
 * an admitted row as `admitted`. The pane is never read as liveness.
 *
 * A checkpoint changes only the two verdicts that would otherwise leave the
 * parent guessing: a frozen session, or no session evidence at all, reads as
 * `resumable` — never as a stale `working` — and the verdict carries the
 * phase, the last completed step, and the request id to resume under. A
 * recorded stall or false-done mark and a live status the parent passed stay
 * as they are: those are decisions and direct observations, not inferences a
 * checkpoint may override. Evidence of completion still wins over the resume
 * point.
 *
 * A row closed as `completed` also carries its effect evidence: whether the
 * deliverable was written during the run (mtime not before spawnedAt),
 * whether the branch advanced or a merge sha is recorded, and whether any
 * recorded gate exited 0. None of the three is the no-effect-evidence flag;
 * the flag is a field on the verdict, never a different status, and a row
 * that is not a terminal completion carries null.
 *
 * A row whose `dependsOn` holds an id that is not `merged` or `completed`
 * reads as `blocked`, naming each blocking id with the status it carries; the
 * row's own stored status travels beside the verdict, so a blocked row and a
 * ready one are never the same answer. The dependencies are read against the
 * registry the row belongs to, which checkWorker supplies.
 */
export function evaluateWorker(
  entry: WorkerEntry,
  opts: WorkerCheckOptions = {},
): WorkerCheckResult {
  const now = opts.now ?? Date.now();
  const stalledAfterSec = opts.stalledAfterSec ?? DEFAULT_STALLED_AFTER_SEC;

  const outputExists =
    typeof entry.outputFile === "string" &&
    entry.outputFile.length > 0 &&
    existsSync(entry.outputFile);
  const outputAgeSec = outputExists ? fileAgeSec(entry.outputFile, now) : null;
  const sessionGrowthAgeSec = fileAgeSec(entry.workerSession, now);
  const locatedResult = locateResultSchema(entry.workerSession);
  const schemaValid = locatedResult !== null;
  const resultSchemaMessageOffset = locatedResult?.messageOffset ?? null;
  const effectiveBranch = entry.branch ?? opts.fallbackBranch ?? null;
  const branchAhead = countBranchAhead(effectiveBranch, opts.cwd);
  const gateSummary = summarizeGates(entry.gates);
  const closer = entry.closedAt
    ? (entry.closedBy ?? (opts.sessionsDir ? derivedCloser(entry, opts.sessionsDir) : null))
    : null;
  const effectEvidence =
    entry.closedAt && entry.status === "completed"
      ? workerEffectEvidence(entry, {
          outputMtimeMs: fileMtimeMs(entry.outputFile),
          branchAhead,
        })
      : null;
  // Dependencies are read off the registry the row belongs to; without it the
  // answer is not knowable here, so no row is called blocked on a guess.
  const blockedBy = opts.registry ? unsatisfiedDependencies(entry, opts.registry) : [];
  // The stall window is read once: a session written inside it is liveness a
  // checkpoint must not outrank, and it is the only case where a checkpoint
  // changes the verdict.
  const frozen = sessionGrowthAgeSec !== null && sessionGrowthAgeSec > stalledAfterSec;
  const requestId = entry.requestId ?? null;
  const checkpoint = entry.checkpoint ?? null;

  const base = {
    workerId: entry.workerId,
    storedStatus: entry.status,
    blockedBy,
    outputFile: entry.outputFile,
    outputExists,
    outputAgeSec,
    sessionGrowthAgeSec,
    branchAhead,
    schemaValid,
    resultSchemaMessageOffset,
    requestId,
    checkpoint,
    gateSummary,
    effectEvidence,
    closer,
  };

  const blockers: string[] = [];
  if (!outputExists) blockers.push("output file missing");
  if (!schemaValid) blockers.push("result schema missing");
  if (entry.spec === "impl" && !(typeof branchAhead === "number" && branchAhead > 0)) {
    blockers.push("no commit on worker branch");
  }
  const commitNote = entry.spec === "impl" ? " + commit present" : "";

  if (entry.closedAt) {
    // Two ways a closed row's outcome is not backed by an independent close:
    // the closer is the row's own worker, or the row reads `completed` with no
    // gate evidence at all — a completed close cannot be produced without
    // gates, so a gate-less completed row was patched, not closed.
    const workerClosed = closer?.kind === "worker";
    const gateLessCompletion = entry.status === "completed" && entry.gates.length === 0;
    if (workerClosed || gateLessCompletion) {
      return {
        ...base,
        status: "closed-unverified",
        reason:
          `closed ${entry.closedAt} with outcome ${entry.status}; ` +
          (workerClosed
            ? `the recorded closer is the worker${closer?.session ? ` (session ${closer.session})` : ""}`
            : "a completed row records no gate evidence"),
      };
    }
    return {
      ...base,
      status: "closed",
      reason:
        `closed ${entry.closedAt} with outcome ${entry.status}` +
        (closer
          ? `; closer ${closer.kind}${closer.session ? ` (session ${closer.session})` : ""}`
          : ""),
    };
  }
  // A row waiting on a dependency nothing delivered is not actionable, whatever
  // it has recorded itself: the verdict says so and names the ids, and the row's
  // own status is reported beside it rather than overwritten. A closed row is
  // exempt above — its outcome is already decided, and its dependents read that.
  if (blockedBy.length > 0) {
    return {
      ...base,
      status: "blocked",
      reason:
        `waits on ${describeBlockers(blockedBy, opts.registry)}; ` +
        `stored status ${entry.status}`,
    };
  }
  if (entry.status === "error") {
    return { ...base, status: "error", reason: "registry marked error" };
  }

  const live = normalizeLiveStatus(opts.liveStatus);
  if (live === "working") {
    return { ...base, status: "working", reason: "live status working" };
  }
  if (live === "blocked") {
    return { ...base, status: "stalled", reason: "live status blocked" };
  }
  if (live === "done" || live === "idle") {
    if (blockers.length === 0) {
      return {
        ...base,
        status: "completed",
        reason: `live status ${live}; output + schema verified${commitNote}`,
      };
    }
    return {
      ...base,
      status: "false-done",
      reason: `live status ${live} but ${blockers.join("; ")}`,
    };
  }

  // No usable live status: evidence wins over registry declarations.
  if (blockers.length === 0) {
    return { ...base, status: "completed", reason: `output + schema verified${commitNote}` };
  }
  if (entry.status === "stalled") {
    return {
      ...base,
      status: "stalled",
      reason: `registry marked stalled; ${blockers.join("; ")}`,
    };
  }
  if (entry.status === "false-done") {
    return {
      ...base,
      status: "false-done",
      reason: `registry marked false-done; ${blockers.join("; ")}`,
    };
  }
  if (entry.status === "merged") {
    // The work landed, so the row is not "in flight": an unclosed merged row
    // reports what is still missing from its record instead.
    return {
      ...base,
      status: "merged",
      reason: `merged at ${entry.mergedAt ?? "unknown"} but ${blockers.join("; ")}`,
    };
  }
  // A frozen session is where a crash leaves a row. With a checkpoint on disk
  // the resume point survives the crash, so the row reads as resumable rather
  // than stalled: where the work stopped is on record, not guessed.
  if (frozen) {
    if (checkpoint) {
      return {
        ...base,
        status: "resumable",
        reason:
          `no live status; session frozen for ${sessionGrowthAgeSec}s` +
          `${outputExists ? "" : " with no output"}; resume from checkpoint ` +
          `${checkpoint.phase}/${checkpoint.step} (${checkpoint.at})` +
          `${requestId ? ` under requestId ${requestId}` : ""}`,
      };
    }
    if (!outputExists) {
      return {
        ...base,
        status: "stalled",
        reason: `worker session frozen for ${sessionGrowthAgeSec}s with no output`,
      };
    }
  }
  // A recorded session file that is still being written is the one liveness
  // signal the registry owns: the parent does not have to hand a live state to
  // check-worker before an admitted row reads as more than "not yet observed".
  // The pane is deliberately not consulted: it is a place to look, not proof
  // that a process runs there, and the tool never queries herdr itself.
  if (sessionGrowthAgeSec !== null) {
    return {
      ...base,
      status: "working",
      reason: `session file active ${sessionGrowthAgeSec}s ago${entry.pane ? ` (pane ${entry.pane})` : ""}`,
    };
  }
  // No session handle, or the recorded one is gone: there is no liveness
  // evidence at all. A checkpoint still says where the work stopped, so the
  // row reads as resumable; without one it is only "not yet observed".
  if (checkpoint) {
    return {
      ...base,
      status: "resumable",
      reason:
        `no live status and ${
          entry.workerSession
            ? `recorded session ${entry.workerSession} is gone`
            : "no session handle recorded (register-worker/update-worker `workerSession`)"
        }; resume from checkpoint ${checkpoint.phase}/${checkpoint.step} (${checkpoint.at})` +
        `${requestId ? ` under requestId ${requestId}` : ""}`,
    };
  }
  if (entry.status === "admitted") {
    return {
      ...base,
      status: "admitted",
      reason:
        "no live status and no session handle recorded (register-worker/update-worker `workerSession`); not yet observed running",
    };
  }
  return { ...base, status: "working", reason: "no live status; in flight" };
}

/**
 * The branch recorded on this worker's lock rows in the given project, or
 * undefined. Used as the branch fallback when the registry entry has none:
 * every lock row carries the branch `acquireLock` was given.
 */
function lockBranchFor(workerId: string, projectCwd: string): string | undefined {
  for (const lock of Object.values(getAllLocks(projectCwd))) {
    if (lock.workerId === workerId) return lock.branch;
  }
  return undefined;
}

/**
 * Read the registry and compute the verdict; null when the worker is unknown.
 * Resolves the branch fallback from the lock table at the entry's own project
 * key, so a worker located across registries still reads its own locks.
 */
export function checkWorker(
  workerId: string,
  opts: WorkerCheckOptions = {},
): WorkerCheckResult | null {
  const located = locateWorker(workerId, opts.cwd);
  if (!located) return null;
  const fallbackBranch = opts.fallbackBranch ?? lockBranchFor(workerId, located.key);
  // The located registry is the one this entry's dependencies are read against.
  return evaluateWorker(located.registry.workers[workerId], {
    ...opts,
    fallbackBranch,
    registry: located.registry,
  });
}
