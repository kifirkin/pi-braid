/**
 * Orchestrator extension — worker lifecycle handlers: close-worker,
 * check-worker and verify-and-merge.
 */

import type { OrchestrateParams, ToolResult } from "../types.js";
import { textResult } from "../output-schema.js";
import {
  closeClosedWorkerPane,
  effectEvidenceGaps,
  formatCheckVerdict,
  formatGateRows,
} from "../format.js";
import { callerSessionsRoot, readCallerIdentity } from "../caller-identity.js";
import { censusAt, closeGateRows, verifyAndMergeBase } from "../merge.js";
import { paneIsClear } from "../../../lib/orchestrator/pane-lifecycle.js";
import {
  checkWorker,
  closeWorker,
  getAllLocks,
  getCurrentBranch,
  parseWorkerOutcome,
  readPopulationStamps,
  readWorkers,
  updateWorker,
  workerEffectEvidenceForEntry,
  WORKER_EFFECT_EVIDENCE_FLAG,
} from "../../../lib/orchestrator/index.js";

export function runCloseWorker(
  params: OrchestrateParams,
  ctx: unknown,
  repoRoot: string | undefined,
): ToolResult {
  const { workerId, outcome, pane, gates, forcedBySeat } = params;

  if (!workerId || !outcome) {
    throw new Error("close-worker requires workerId and outcome");
  }

  // The pane handle is settled on the row the close returned, which is
  // the authoritative one (a row can live under a project other than the
  // caller's). A row that records no pane is a row no later reader can
  // pair, so a handle the caller supplies is written onto it: a seat that
  // closes fourteen workers in one turn otherwise leaves fourteen panes
  // nothing can name. A row that already records one is never overwritten.
  const requestedPane = typeof pane === "string" ? pane.trim() : "";

  const closed = closeWorker(workerId, parseWorkerOutcome(outcome), gates, repoRoot, {
    ...readCallerIdentity(ctx),
    forced: forcedBySeat === true,
  });
  if (!closed) {
    return textResult(`No registry entry for worker ${workerId}.`);
  }
  const entry =
    requestedPane && !closed.pane
      ? (updateWorker(workerId, { pane: requestedPane }, repoRoot) ?? closed)
      : closed;

  // A terminal completion carries its effect evidence on the close
  // result: a completed close whose row shows none of the three kinds
  // is flagged in the report. The flag is advisory — the close itself
  // stands, and the parent decides what the missing evidence means.
  const effectEvidence =
    entry.closedAt && entry.status === "completed"
      ? workerEffectEvidenceForEntry(entry, { cwd: repoRoot })
      : null;
  const flagNote =
    effectEvidence && effectEvidence.none
      ? `\n${WORKER_EFFECT_EVIDENCE_FLAG}: ${effectEvidenceGaps(effectEvidence)}`
      : "";

  // The other half of the terminal transition: the pane the worker ran in
  // does not close itself, and the row that named it has just become
  // terminal. The step runs after the row is closed so a refused close
  // (gate evidence, production preflight) never touches a pane, and it
  // reports its own outcome beside the registry one.
  const paneStep = closeClosedWorkerPane(entry, requestedPane);

  return textResult(
    `Worker ${workerId} closed: ${entry.status}.${flagNote}\nGates: ${formatGateRows(
      entry.gates,
    )}\nPane: ${paneStep.detail}.\n${JSON.stringify(entry, null, 2)}`,
    {
      entry,
      effectEvidence,
      pane: {
        result: paneStep.result,
        detail: paneStep.detail,
        cleared: paneIsClear(paneStep),
      },
    },
  );
}

export function runCheckWorker(
  params: OrchestrateParams,
  ctx: unknown,
  repoRoot: string | undefined,
): ToolResult {
  const { workerId, liveStatus } = params;

  if (!workerId) {
    throw new Error("check-worker requires workerId");
  }

  // The lock table is the fallback branch source for an entry whose own
  // branch is null; checkWorker reads it at the entry's own project key.
  const verdict = checkWorker(workerId, {
    liveStatus,
    cwd: repoRoot,
    sessionsDir: callerSessionsRoot(ctx),
  });
  if (verdict) {
    return textResult(formatCheckVerdict(verdict), { ...verdict });
  }

  const locks = getAllLocks(repoRoot);
  const workerFiles = Object.entries(locks).filter(([, entry]) => entry.workerId === workerId);

  if (workerFiles.length === 0) {
    return textResult(
      `No registry entry and no locks for worker ${workerId}. Register it with orchestrate action=register-worker.`,
    );
  }

  const wBranch = workerFiles[0][1].branch;
  const currentBranch = getCurrentBranch(repoRoot);

  return textResult(
    `Worker ${workerId} has no registry entry (lock-only).
Branch: ${wBranch}
Current branch: ${currentBranch}
Locked files: ${workerFiles.map(([f]) => f).join(", ")}

Register the worker (orchestrate action=register-worker) for a structured verdict.`,
  );
}

export function runVerifyAndMerge(
  params: OrchestrateParams,
  repoRoot: string | undefined,
): ToolResult {
  const { workerId, branch, baseBranch } = params;

  if (!workerId) {
    throw new Error("verify-and-merge requires workerId");
  }

  // Locks are a conflict-prevention device, not the statement of which
  // branch to merge: resolve the branch from the explicit argument, the
  // registry entry, or the worker's lock rows, and block only when none
  // of the three yields one.
  const lockRows = getAllLocks(repoRoot);
  const lockBranch = Object.values(lockRows).find((row) => row.workerId === workerId)?.branch;
  const entry = readWorkers(repoRoot).workers[workerId];
  const entryBranch = entry?.branch ?? undefined;
  const workerBranch = branch ?? entryBranch ?? lockBranch;

  if (!workerBranch) {
    return textResult(
      `NOTHING merged: worker ${workerId} has no branch to verify: no branch argument, no ` +
        `branch on its registry entry, and no lock rows.`,
    );
  }

  // The close's population record is read before the merge: the stamped
  // rows are the reporter's own numbers, and the census they are compared
  // against comes from git alone.
  const population = readPopulationStamps(closeGateRows(entry), (revision) =>
    censusAt(revision, repoRoot),
  );
  const outcome = verifyAndMergeBase(
    workerId,
    workerBranch,
    baseBranch ?? "main",
    repoRoot,
    population,
  );
  // The merge sha travels in details as well as in the report, so a
  // parent can verify the claim it was handed without parsing prose; the
  // worktree branch travels with it, because a merge that leaves the
  // caller parked on the worker branch is a fact the caller acts on.
  return textResult(outcome.report, {
    ...(outcome.mergeSha ? { mergeSha: outcome.mergeSha } : {}),
    baseBranch: baseBranch ?? "main",
    worktreeBranch: outcome.worktreeBranch,
  });
}
