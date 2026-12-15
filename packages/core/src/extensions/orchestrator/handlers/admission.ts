/**
 * Orchestrator extension — admission action handlers: spawn-worker,
 * register-worker and update-worker.
 */

import type { JsonValue } from "@earendil-works/pi-ai";
import type { OrchestrateParams, ToolResult } from "../types.js";
import { textResult } from "../output-schema.js";
import { reuseReport } from "../format.js";
import { bookWorkerLocks, conflictLines, filesHeldByOthers } from "../lock-helpers.js";
import {
  createWorkerBranch,
  decideAdmission,
  deleteWorkerBranch,
  parseWorkerStatus,
  readWorkers,
  recordAdmissionRefusal,
  registerWorker,
  releaseLock,
  resolveRequestId,
  updateWorker,
  type UpdateWorkerPatch,
} from "../../../lib/orchestrator/index.js";
import { normalizeDependsOn, validateDependencies } from "../../../lib/orchestrator/workers.js";

export function runSpawnWorker(
  params: OrchestrateParams,
  repoRoot: string | undefined,
): ToolResult {
  const { workerId, slug, files, spec, outputFile, priority, dependsOn, requestId } = params;

  if (!workerId || !slug || !files || files.length === 0) {
    throw new Error("spawn-worker requires workerId, slug, and files");
  }
  if (!spec || !outputFile) {
    throw new Error(
      "spawn-worker requires spec and outputFile: both are written into the worker registry " +
        "entry, and a worker with no registry entry is invisible to list-workers and check-worker.",
    );
  }

  // The registry key is the same project key the locks use, so a repo-less
  // spawn still lands beside its lock file and list-workers sees it.
  const projectCwd = repoRoot ?? process.cwd();

  // Identity before admission: a retried spawn carries the same
  // (workerId, step) request id as the submission it is retrying, so it
  // reuses the entry that submission admitted instead of adding a second
  // live row for one worker. A different request, or the same id
  // describing different work, is refused with both ids named.
  const effectiveRequestId = resolveRequestId(workerId, requestId);
  const registryAtSpawn = readWorkers(projectCwd);
  const existing = registryAtSpawn.workers[workerId];
  // Dependencies are part of what the work is, so a retry carries the same
  // set; changing them under the same request id is different work.
  const dependsOnIds = normalizeDependsOn(dependsOn);
  const decision = decideAdmission(existing, effectiveRequestId, {
    spec,
    files,
    dependsOn: dependsOnIds,
  });
  if (decision.action === "reuse" && decision.entry) {
    return textResult(reuseReport(decision.entry, effectiveRequestId), {
      entry: decision.entry,
      reused: true,
    });
  }
  if (decision.action === "refuse") {
    // Record the refusal before it is reported: the fleet's refusal count
    // is registry fact, and this pre-check is where a duplicate spawn is
    // turned away. No branch or lock exists yet, so nothing else to undo.
    recordAdmissionRefusal(workerId, effectiveRequestId, projectCwd);
    throw new Error(`spawn-worker: ${decision.reason}.`);
  }

  // A dependency that cannot be satisfied refuses the spawn before a
  // branch or a lock exists, so a refused spawn leaves nothing to undo.
  const dependencyRefusal = validateDependencies(workerId, dependsOnIds, registryAtSpawn);
  if (dependencyRefusal) {
    throw new Error(`spawn-worker: ${dependencyRefusal.message}.`);
  }

  const conflicts = filesHeldByOthers(files, workerId, repoRoot);
  if (conflicts.length > 0) {
    return textResult(
      `CONFLICT: ${conflicts.length} file(s) already locked by other workers:\n${conflictLines(
        conflicts,
      )}\n\nResolve conflicts before spawning this worker.`,
    );
  }

  const branchName = createWorkerBranch(workerId, slug, undefined, repoRoot);

  // Re-booked after branch creation: a file grabbed between the gate
  // above and here still loses the race, and the branch goes with it.
  if (bookWorkerLocks(workerId, files, branchName, repoRoot).length > 0) {
    deleteWorkerBranch(branchName, repoRoot);
    return textResult("Failed to acquire locks (race condition). Try again.");
  }

  let registered;
  try {
    registered = registerWorker(
      {
        workerId,
        spec,
        cwd: projectCwd,
        files,
        branch: branchName,
        outputFile,
        priority,
        dependsOn: dependsOnIds,
        requestId: effectiveRequestId,
      },
      projectCwd,
    );
  } catch (err) {
    releaseLock(workerId, repoRoot);
    deleteWorkerBranch(branchName, repoRoot);
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `spawn-worker: registering ${workerId} failed (${reason}). Locks released and branch ` +
        `${branchName} deleted; no half-made worker.`,
      { cause: err },
    );
  }
  if (!registered.ok) {
    releaseLock(workerId, repoRoot);
    deleteWorkerBranch(branchName, repoRoot);
    return textResult(
      `Worker ${workerId} not spawned: ${registered.reason}. Locks released and branch ` +
        `${branchName} deleted; no half-made worker.`,
    );
  }
  // The same request landed between the decision above and this write.
  // The entry that request admitted is the worker; the branch created
  // here is stray unless it is that entry's own, and reporting it as the
  // worker's branch would be a false statement about where the work is.
  if (registered.reused && registered.entry) {
    if (registered.entry.branch !== branchName) deleteWorkerBranch(branchName, repoRoot);
    return textResult(reuseReport(registered.entry, effectiveRequestId), {
      entry: registered.entry,
      reused: true,
    });
  }

  return textResult(
    `Worker ${workerId} ready and registered.
Branch: ${branchName}
Files locked: ${files.join(", ")}
Spec: ${spec}
Output: ${outputFile}

To spawn the worker:
1. Split a pane for it: herdr_layout action=pane_split cwd=<project-root>
2. Put the role marker in that pane's shell, before the agent starts:
   herdr_pane action=run pane=<pane-id> command="export BRAID_SESSION_ROLE=worker"
3. Start pi in the same pane through the agent channel, so the exported marker is inherited and the
   seat can still drive and read the worker by name:
   herdr_agent action=start pane=<pane-id> kind=pi name=<worker-id>
4. The worker should: git checkout ${branchName}, make changes, commit, then signal completion

A launch driven without the agent CLI (a one-shot json run, a pane nobody babysits) carries the
marker as a command prefix instead: command="BRAID_SESSION_ROLE=worker pi". Same environment,
no agent entry to prompt or read through.

The marker is what makes the worker session a worker to the extensions that read it: a process
started without it registers the seat's own outbound surfaces, including the Telegram channel.

When the worker signals completion, use orchestrate action=verify-and-merge to review and merge.`,
    { entry: registered.entry },
  );
}

export function runRegisterWorker(params: OrchestrateParams): ToolResult {
  const {
    workerId,
    spec,
    cwd: explicitCwd,
    files,
    branch,
    outputFile,
    priority,
    dependsOn,
    pane,
    workerSession,
    requestId,
  } = params;

  if (!workerId || !spec || !explicitCwd) {
    throw new Error(
      "register-worker requires workerId, spec, and cwd: cwd is the git repo root of the " +
        "project whose worker registry the row belongs to (register-worker names no files " +
        "for the root to be detected from).",
    );
  }

  // A live entry refuses re-registration; surface the canonical refusal
  // before booking anything so a duplicate mutates nothing.
  const live = readWorkers(explicitCwd).workers[workerId];
  if (live && !live.closedAt) {
    const result = registerWorker(
      {
        workerId,
        spec,
        cwd: explicitCwd,
        files,
        branch,
        outputFile,
        priority,
        dependsOn,
        pane,
        workerSession,
        requestId,
      },
      explicitCwd,
    );
    // A reuse is reported in the result itself: `reused: true` with the
    // live entry, so a caller parsing the JSON sees that its request was
    // already admitted and no second row was written.
    return {
      ...textResult(JSON.stringify(result, null, 2)),
      structuredContent: result as unknown as JsonValue,
    };
  }

  // Registering is admission, so the entry is written only once its
  // declared files are actually locked — the same booking spawn-worker
  // performs, at the same project key.
  const conflicts = bookWorkerLocks(workerId, files, branch ?? "", explicitCwd);
  if (conflicts.length > 0) {
    return textResult(
      `CONFLICT: ${conflicts.length} file(s) already locked by other workers:\n${conflictLines(
        conflicts,
      )}\n\nResolve conflicts before registering this worker.`,
    );
  }

  const result = registerWorker(
    {
      workerId,
      spec,
      cwd: explicitCwd,
      files,
      branch,
      outputFile,
      priority,
      dependsOn,
      pane,
      workerSession,
      requestId,
    },
    explicitCwd,
  );

  return {
    ...textResult(JSON.stringify(result, null, 2)),
    structuredContent: result as unknown as JsonValue,
  };
}

export function runUpdateWorker(
  params: OrchestrateParams,
  repoRoot: string | undefined,
): ToolResult {
  const {
    workerId,
    dependsOn,
    pane,
    workspace,
    workerSession,
    outputFile,
    branch,
    files,
    status,
    priority,
    phase,
    lastStep,
  } = params;

  if (!workerId) {
    throw new Error("update-worker requires workerId");
  }
  if (dependsOn !== undefined) {
    throw new Error(
      "update-worker: dependencies are fixed at admission — dependsOn is admitted by " +
        "spawn-worker/register-worker only. A worker that gains a dependency after it " +
        "started is a second unit of work wearing the first one's id; close the entry and " +
        "admit it again.",
    );
  }

  const patch: UpdateWorkerPatch = {};
  if (pane !== undefined) patch.pane = pane;
  if (workspace !== undefined) patch.workspace = workspace;
  if (workerSession !== undefined) patch.workerSession = workerSession;
  if (outputFile !== undefined) patch.outputFile = outputFile;
  if (branch !== undefined) patch.branch = branch;
  if (files !== undefined) patch.files = files;
  if (status !== undefined) patch.status = parseWorkerStatus(status);
  if (priority !== undefined) patch.priority = priority;
  if (phase !== undefined || lastStep !== undefined) {
    if (!phase || !lastStep) {
      throw new Error(
        "update-worker: a checkpoint needs both phase and lastStep (the last completed step within that phase).",
      );
    }
    patch.checkpoint = { phase, step: lastStep };
  }

  const updated = updateWorker(workerId, patch, repoRoot);
  if (!updated) {
    return textResult(`No registry entry for worker ${workerId}.`);
  }

  // Repair/refresh pass: an entry admitted without files has no lock rows,
  // so an update that names files books them here. Rows already held are
  // refreshed with the current branch and never dropped; a closed worker
  // is not re-locked.
  let lockNote = "";
  if (files !== undefined && !updated.closedAt) {
    const conflicts = bookWorkerLocks(workerId, files, updated.branch ?? "", repoRoot);
    if (conflicts.length > 0) {
      lockNote = `\nWARNING: locks not booked for ${conflicts.length} file(s) held by other workers:\n${conflictLines(
        conflicts,
      )}`;
    } else if (files.length > 0) {
      lockNote = `\nLocks booked: ${files.join(", ")}`;
    }
  }

  return textResult(`Worker ${workerId} updated.\n${JSON.stringify(updated, null, 2)}${lockNote}`, {
    entry: updated,
  });
}
