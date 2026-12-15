/**
 * Orchestrator extension — the verify-and-merge path: git plumbing, the
 * population census, merge execution, and the audit and surface-scan notes
 * the report carries.
 */

import { execFileSync } from "node:child_process";
import {
  releaseLock,
  deleteWorkerBranch,
  getDiff,
  getCurrentBranch,
  branchExists,
  gitAvailable,
  worktreeForBranch,
  scanAddedLinesForSlop,
  recordWorkerMerge,
  locateResultSchema,
  populationRefusalDetail,
  type SlopHit,
  type WorkerEntry,
  type PopulationRead,
} from "../../lib/orchestrator/index.js";

/**
 * Git plumbing for the merge path. verify-and-merge must be able to read and
 * advance a ref without checking it out: the shared worktree is usually parked
 * on a worker branch and other agents read it, so switching branches is not
 * ours to do. These helpers return undefined/no on any git failure rather than
 * throwing, so a merge refusal is always reported, never a crash.
 */
function git(repoRoot: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", repoRoot, ...args], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return undefined;
  }
}

/** Resolve a ref to its commit SHA, or undefined when the ref does not exist. */
function revParse(ref: string, repoRoot: string): string | undefined {
  return git(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
}

/** True when `ancestor` is reachable from `descendant`. */
function isAncestor(ancestor: string, descendant: string, repoRoot: string): boolean {
  return git(repoRoot, ["merge-base", "--is-ancestor", ancestor, descendant]) !== undefined;
}

/** Reject a ref git could read as an option, or that carries shell metacharacters. */
function isSafeRef(ref: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref);
}

/**
 * The commit census: how many entries the tree at `revision` holds. This is
 * the index-independent equivalent of `git ls-files | wc -l` at that revision
 * — it reads the named revision's tree rather than the caller's index, since
 * the caller's worktree is not necessarily checked out where the gate scanned.
 * Null when git cannot resolve the revision.
 */
export function censusAt(revision: string, repoRoot: string | undefined): number | null {
  if (!repoRoot) return null;
  const out = git(repoRoot, ["ls-tree", "-r", "--name-only", revision]);
  if (out === undefined) return null;
  return out === "" ? 0 : out.split("\n").length;
}

/**
 * The branches matching `worker/<id>/*` that carry a commit the base does not
 * hold, excluding the branch just verified. Read when that branch's tip is the
 * base itself: that is the shape a split branch makes — the registry row keeps
 * the branch creation made, the work landed on a second one — and the report
 * has to name where the work is, not only where it is not.
 */
function unmergedWorkerBranches(
  workerId: string,
  namedBranch: string,
  base: string,
  repoRoot: string,
): Array<{ name: string; tip: string }> {
  // The id sits inside a ref glob; anything git could read as a pattern would
  // widen the census past this worker's own branches.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(workerId)) return [];
  const out = git(repoRoot, [
    "for-each-ref",
    "--format=%(refname:short) %(objectname)",
    `refs/heads/worker/${workerId}/*`,
  ]);
  if (!out) return [];
  const found: Array<{ name: string; tip: string }> = [];
  for (const line of out.split("\n")) {
    const [name, tip] = line.trim().split(/\s+/);
    if (!name || !tip || name === namedBranch) continue;
    if (isAncestor(tip, base, repoRoot)) continue;
    found.push({ name, tip });
  }
  return found;
}

/**
 * The gate rows the merge path reads its population record from. A row that
 * was already closed carries its recorded gates, and those win; the normal
 * flow merges before close-worker, so the fallback is the worker's result
 * block — the result contract's `gate_evidence`, located in the session the
 * row names. No session and no gates is an empty read, not an error: the
 * comparison is a reader, and a missing record prints as one.
 */
export function closeGateRows(entry: WorkerEntry | undefined): unknown[] {
  if (entry && Array.isArray(entry.gates) && entry.gates.length > 0) return entry.gates;
  const located = locateResultSchema(entry?.workerSession ?? null);
  const rows = located?.schema.gate_evidence;
  return Array.isArray(rows) ? rows : [];
}

/**
 * What a merge attempt produced: the report to print, plus the base tip when
 * this call actually advanced the base. The two travel together so the audit
 * mark can never be written for a merge that did not happen.
 */
export interface MergeOutcome {
  report: string;
  /** The base ref's commit after a merge this call performed; null otherwise. */
  mergeSha: string | null;
  /** Branch the caller's worktree is on after the attempt; "unknown" without git. */
  worktreeBranch: string;
}

/**
 * Resolve the merge base explicitly, then merge the worker branch into it and
 * assert the base actually moved. Never infers the base from HEAD; never leaves
 * the worktree on a different branch; never claims a merge it did not perform.
 */
export function verifyAndMergeBase(
  workerId: string,
  workerBranch: string,
  base: string,
  repoRoot: string | undefined,
  population: PopulationRead,
): MergeOutcome {
  /** A refusal or no-op: nothing was merged, so nothing may be marked merged. */
  const nothingMerged = (report: string): MergeOutcome => ({
    report,
    mergeSha: null,
    worktreeBranch: getCurrentBranch(repoRoot),
  });

  if (!repoRoot || !gitAvailable(repoRoot)) {
    return nothingMerged(
      `NOT merged: no git repository resolved (pass cwd), so ${workerBranch} cannot be verified. No merge performed.`,
    );
  }
  if (!isSafeRef(base) || !isSafeRef(workerBranch)) {
    return nothingMerged(
      `NOT merged: unsafe ref name (base="${base}", branch="${workerBranch}"); refusing to read it.`,
    );
  }
  if (!branchExists(workerBranch, repoRoot)) {
    return nothingMerged(`NOT merged: branch ${workerBranch} does not exist. No merge performed.`);
  }

  const baseBefore = revParse(base, repoRoot);
  if (!baseBefore) {
    return nothingMerged(`NOT merged: base branch "${base}" not found. No merge performed.`);
  }
  const tip = revParse(workerBranch, repoRoot);
  if (!tip) {
    return nothingMerged(`NOT merged: branch ${workerBranch} has no commit. No merge performed.`);
  }

  const short = (sha: string) => sha.slice(0, 12);
  const diff = getDiff(workerBranch, base, repoRoot);
  const scan = surfaceScanReport(diff);

  // The population read rides directly under the outcome line: it is the
  // reason a refusal happened, and on a merge it is the recorded-versus-git
  // pair the merge claim is certified against.
  const populationNote = population.lines.length > 0 ? `\n${population.lines.join("\n")}` : "";

  const finish = (
    lead: string,
    keptReason: string,
    mergeSha: string | null,
    extraWorktreeNote = "",
    deletedNote = "deleted",
  ): MergeOutcome => {
    // Where the caller's tree sits is part of the merge result, not a detail:
    // this tool never switches the shared worktree's branch, so after a merge
    // made from a tree parked on the worker branch, the next commit lands on
    // that branch, not on the base. Say so on a line of its own.
    const head = getCurrentBranch(repoRoot);
    const onWorkerBranch = head === workerBranch;
    const worktreeNote =
      head === base
        ? `\nWorktree: on ${base} (the merge target).`
        : `\nWorktree: ${repoRoot} stays on ${head}, not ${base} (this tool never switches branches), so a commit made there now lands on ${head}. Switch it first: git -C ${repoRoot} checkout ${base}`;
    const settleBlock = extraWorktreeNote ? `\n${extraWorktreeNote}` : "";

    releaseLock(workerId, repoRoot);
    deleteWorkerBranch(workerBranch, repoRoot);
    const deleted = !branchExists(workerBranch, repoRoot);
    // The third thing a finished merge does, beside releasing locks and
    // dropping the branch: mark the worker's audit row. It rides on the line
    // below the merge claim so a reader cannot take the claim without seeing
    // what the registry now says.
    const audit = mergeAuditNote(workerId, mergeSha, repoRoot);
    return {
      report: `${lead}${audit}${populationNote}\nBranch: ${workerBranch} (${
        deleted ? deletedNote : onWorkerBranch ? "kept: this worktree is on it" : keptReason
      })${worktreeNote}${settleBlock}\nDiff summary:\n${diff.slice(0, 2000)}\n${scan}`,
      mergeSha,
      worktreeBranch: head,
    };
  };

  // The base already holds the worker's work: nothing to merge, and saying
  // "merged" here would be a false success. When the named branch's tip is the
  // base itself the branch carries nothing of its own, so the report also
  // names any other branch for this worker that does hold work the base lacks:
  // a seat that created its own branch leaves exactly that shape behind, and
  // "already contained" alone reads as a completion for work that is not in.
  if (isAncestor(tip, base, repoRoot)) {
    const elsewhere =
      tip === baseBefore ? unmergedWorkerBranches(workerId, workerBranch, base, repoRoot) : [];
    const elsewhereNote =
      elsewhere.length === 0
        ? ""
        : "\n" +
          elsewhere
            .map(
              (b) =>
                `Branch ${b.name} for worker ${workerId} carries work not in ${base}: tip ${short(
                  b.tip,
                )}. Merge it: orchestrate action=verify-and-merge workerId=${workerId} branch=${b.name}`,
            )
            .join("\n");
    const lead =
      tip === baseBefore
        ? `NOTHING merged: worker ${workerId}'s branch ${workerBranch} is already contained in ${base} at ${short(
            baseBefore,
          )} itself; the branch carries no work of its own. No merge was performed.${elsewhereNote}`
        : `NOTHING merged: worker ${workerId}'s branch ${workerBranch} at ${short(
            tip,
          )} is already contained in ${base} (${short(
            baseBefore,
          )}); no work to merge. No merge was performed.${elsewhereNote}`;
    return finish(lead, "kept: still checked out", null, "", "deleted; no merge was performed");
  }

  // A recorded population below the census at its own revision is the claim
  // this read exists to test: the gate certified fewer tracked entries than
  // that revision holds, so the merge waits for a re-run on the staged tree.
  const standingDetail = populationRefusalDetail(population);
  if (standingDetail) {
    return nothingMerged(
      `NOT merged: ${standingDetail}\n` +
        `Base unchanged at ${short(baseBefore)}. Locks and branch kept.\n${population.lines.join(
          "\n",
        )}`,
    );
  }

  // Set when the fast-forward happened in a worktree other than the caller's;
  // the report names where the base's tree moved, so a reader can act on it.
  let settleNote = "";
  const current = getCurrentBranch(repoRoot);

  if (current === base) {
    // The base is the checked-out branch, so merging in place is the only
    // result that keeps index and worktree coherent. Refuse when the worktree
    // carries uncommitted changes: a merge would sweep another worker's edits
    // into the commit.
    const dirty = git(repoRoot, ["status", "--porcelain", "--untracked-files=no"]);
    if (dirty === undefined || dirty.length > 0) {
      return nothingMerged(
        `NOT merged: worktree on ${base} has uncommitted changes; refusing to merge over them. Base unchanged at ${short(baseBefore)}. Locks and branch kept.`,
      );
    }
    // Git derives a merge subject from the branch name, so a merge out of a
    // worker branch would publish that branch's namespace in the one part of a
    // commit a reader keeps. The subject states what landed instead. A tip
    // whose subject cannot be read (missing, or empty) refuses the merge: the
    // fallback is precisely the derived subject this avoids, so a silent
    // fallback would put the leak back.
    const landed = git(repoRoot, ["log", "-1", "--format=%s", workerBranch]);
    if (!landed) {
      return nothingMerged(
        `NOT merged: cannot read the subject of ${workerBranch} at ${short(tip)}; refusing to merge without an explicit subject, since git would derive the merge subject from that branch name. Base unchanged at ${short(baseBefore)}. Locks and branch kept.`,
      );
    }
    if (git(repoRoot, ["merge", "--no-edit", "-m", landed, workerBranch]) === undefined) {
      return nothingMerged(
        `NOT merged: git merge ${workerBranch} into ${base} failed (conflict or refusal). Base unchanged at ${short(baseBefore)}. Locks and branch kept.`,
      );
    }
  } else {
    // The base is not checked out in the caller's worktree. It may still be
    // checked out in another one (the primary checkout holding main while the
    // seat's cwd is a worker worktree is the normal flow). Advancing the ref
    // with plumbing there moves HEAD to the merge commit while leaving that
    // worktree's index and files on the old tip: `git status` reads as a staged
    // inverse of the merge and the merged files are absent from its tree. Merge
    // in the worktree that holds the base so ref and tree move together.
    if (!isAncestor(base, workerBranch, repoRoot)) {
      return nothingMerged(
        `NOT merged: ${base} and ${workerBranch} have diverged, and the caller's worktree is on ${current}. Refusing to change a worktree's checkout to resolve it. Merge ${base} manually. Base unchanged at ${short(baseBefore)}. Locks and branch kept.`,
      );
    }
    const holder = worktreeForBranch(base, repoRoot);
    if (holder) {
      // The holder is a different worktree: `current === base` was handled
      // above. Refuse over uncommitted changes there, since a merge would fold
      // another seat's edits into the ref move.
      const dirty = git(holder, ["status", "--porcelain", "--untracked-files=no"]);
      if (dirty === undefined || dirty.length > 0) {
        return nothingMerged(
          `NOT merged: worktree ${holder} holds ${base} with uncommitted changes; refusing to merge over them. Base unchanged at ${short(baseBefore)}. Locks and branch kept.`,
        );
      }
      if (git(holder, ["merge", "--ff-only", workerBranch]) === undefined) {
        return nothingMerged(
          `NOT merged: fast-forward of ${base} in ${holder} to ${short(tip)} failed. Base unchanged at ${short(baseBefore)}. Locks and branch kept.`,
        );
      }
      settleNote = `The base worktree ${holder} was fast-forwarded in place, so its ref and files moved together.`;
    } else if (git(repoRoot, ["update-ref", `refs/heads/${base}`, tip]) === undefined) {
      // No worktree has the base, so the ref is the only place the merge lives:
      // advancing it alone leaves no tree inconsistent.
      return nothingMerged(
        `NOT merged: fast-forward of ${base} to ${short(tip)} failed. Base unchanged at ${short(baseBefore)}. Locks and branch kept.`,
      );
    }
  }

  // Verify before reporting: the base ref must actually hold the worker's work.
  const baseAfter = revParse(base, repoRoot);
  if (!baseAfter || baseAfter === baseBefore) {
    return nothingMerged(
      `NOT merged: ${base} did not move (still ${short(
        baseBefore,
      )}) after the merge attempt. No merge is claimed. Locks and branch kept.`,
    );
  }

  return finish(
    `MERGED: worker ${workerId}'s branch ${workerBranch} merged into ${base} at ${short(
      baseAfter,
    )} (was ${short(baseBefore)}).`,
    "kept: branch is checked out in a worktree",
    baseAfter,
    settleNote,
  );
}

/**
 * The audit-row half of a merge report, on the line below the merge claim. A
 * merge that moved the base must leave the worker's registry row present and
 * marked with the sha it landed on, so `close-worker` still finds the row and a
 * later reader can see what became of the worker. A merge that finds no row
 * says so here, at merge time, instead of surfacing as an inexplicable "No
 * registry entry" at close time. Empty when no merge happened: a refusal
 * changes no audit state.
 */
function mergeAuditNote(
  workerId: string,
  mergeSha: string | null,
  cwd: string | undefined,
): string {
  if (!mergeSha) return "";
  const stamped = recordWorkerMerge(workerId, { mergeSha, cwd });
  if (!stamped) {
    return `\nAudit row: NO registry entry for ${workerId}; the merge is recorded in git only. Register the row if this worker needs closing.`;
  }
  return `\nAudit row: ${workerId} marked merged at ${mergeSha.slice(0, 12)} (status ${
    stamped.status
  }).`;
}

/**
 * Advisory surface-discipline check over the worker diff. Returns a short
 * report block: findings listed as warnings, or a note that the scan was
 * unavailable. A scanner failure must never fail the merge path — this is
 * a shadow gate until false-positive data justifies hardening it.
 */
function surfaceScanReport(diff: string): string {
  try {
    const hits: SlopHit[] = scanAddedLinesForSlop(diff);
    if (hits.length === 0) return "";
    const listed = hits
      .slice(0, 20)
      .map((h) => `  [${h.pattern}] added-line ${h.line}: ${h.excerpt}`)
      .join("\n");
    const overflow = hits.length > 20 ? `\n  … ${hits.length - 20} more` : "";
    return `Surface-discipline warning (advisory, non-blocking): ${hits.length} added-line hit(s):
${listed}${overflow}
`;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return `Surface-discipline scan unavailable (advisory): ${reason}\n`;
  }
}
