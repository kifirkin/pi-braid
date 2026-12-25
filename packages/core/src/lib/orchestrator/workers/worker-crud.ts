/**
 * Worker registry writes that move a row's lifecycle: admission, handle and
 * checkpoint patches, and the merge record.
 */

import {
  appendAdmissionRefusal,
  decideAdmission,
  resolveRequestId,
  validateDependencies,
} from "./worker-queue.js";
import {
  loadRegistryFile,
  locateWorker,
  mergedRegistry,
  projectRegistryFiles,
  withRegistryLock,
  withRegistryLocks,
  writeRegistryAtUnlocked,
} from "./worker-store.js";
import type {
  RegisterWorkerInput,
  RegisterWorkerResult,
  UpdateWorkerPatch,
  WorkerCheckpoint,
  WorkerCheckpointInput,
  WorkerEntry,
} from "./worker-types.js";
import {
  isTerminalWorkerStatus,
  normalizeDependsOn,
  normalizePriority,
  parseWorkerStatus,
  TERMINAL_STATUS_OWNER,
} from "./worker-vocabulary.js";

// ── CRUD ───────────────────────────────────────────────────────────────────

/**
 * Admit a worker. Refuses when a live (not closed) entry exists for the
 * same workerId; a closed entry is rolled over (retries are countable).
 */
export function registerWorker(input: RegisterWorkerInput, cwd?: string): RegisterWorkerResult {
  if (!input.workerId) throw new Error("workerId is required");
  if (!input.spec) throw new Error("spec is required");
  if (!input.cwd) throw new Error("cwd is required");

  const key = cwd ?? input.cwd;
  // Lock every registry file this admission can touch: the canonical file a
  // new row lands in, and a legacy file that may hold the row being rolled
  // over or refused. Locks are taken in path order to avoid deadlocks.
  const lockFiles = projectRegistryFiles(key).map((candidate) => candidate.file);
  return withRegistryLocks(lockFiles, () => {
    const files = projectRegistryFiles(key);
    const registry = mergedRegistry(files);
    const existing = registry.workers[input.workerId];
    const requestId = resolveRequestId(input.workerId, input.requestId);
    const priority = normalizePriority(input.priority);
    const dependsOn = normalizeDependsOn(input.dependsOn);
    const decision = decideAdmission(existing, requestId, {
      spec: input.spec,
      files: input.files,
      dependsOn,
    });
    if (decision.action === "reuse") {
      return { ok: true, entry: decision.entry, reused: true };
    }
    if (decision.action === "refuse") {
      // Record the refusal on the live entry so the fleet's refusal count is a
      // registry fact; a refusal changes no lifecycle field. The write goes to
      // the file that holds the entry: a legacy row keeps its key.
      const holder = files.find((candidate) => candidate.registry.workers[input.workerId]);
      if (existing && !existing.closedAt && holder) {
        appendAdmissionRefusal(existing, requestId);
        writeRegistryAtUnlocked(holder.registry, holder.file);
      }
      return { ok: false, reason: decision.reason, entry: decision.entry };
    }

    // A dependency that cannot be satisfied refuses the admission before any
    // write: the row, the branch and the locks the caller made for it stand as
    // they were, and the reason names what is wrong with the edge.
    const dependencyRefusal = validateDependencies(input.workerId, dependsOn, registry);
    if (dependencyRefusal) {
      return {
        ok: false,
        reason: dependencyRefusal.message,
        refusedBy: dependencyRefusal.reason,
        offendingId: dependencyRefusal.id,
      };
    }

    const nowIso = new Date().toISOString();
    const entry: WorkerEntry = {
      workerId: input.workerId,
      spec: input.spec,
      status: "admitted",
      cwd: input.cwd,
      pane: input.pane ?? null,
      workspace: null,
      workerSession: input.workerSession ?? null,
      outputFile: input.outputFile ?? null,
      branch: input.branch ?? null,
      files: input.files ?? [],
      priority,
      dependsOn,
      spawnedAt: nowIso,
      lastSeenAt: nowIso,
      resultAt: null,
      mergeSha: null,
      mergedAt: null,
      closedAt: null,
      closedBy: null,
      gates: [],
      admissionRefusals: [],
      requestId,
      checkpoint: null,
    };
    // A new admission is a new write: it lands under the canonical key only, so
    // a legacy row read for the decision above is never copied into that file.
    const target = files[0];
    target.registry.workers[input.workerId] = entry;
    writeRegistryAtUnlocked(target.registry, target.file);
    return { ok: true, entry };
  });
}

/** Stamp a caller's checkpoint with the write time; reject an empty phase/step. */
function stampCheckpoint(input: WorkerCheckpointInput): WorkerCheckpoint {
  const phase = input.phase?.trim();
  const step = input.step?.trim();
  if (!phase) throw new Error("checkpoint.phase is required");
  if (!step) throw new Error("checkpoint.step is required");
  return { phase, step, at: new Date().toISOString() };
}

/** Merge handle fields into an entry; refreshes lastSeenAt. Null when unknown. */
export function updateWorker(
  workerId: string,
  patch: UpdateWorkerPatch,
  cwd?: string,
): WorkerEntry | null {
  const located = locateWorker(workerId, cwd);
  if (!located) return null;
  return withRegistryLock(located.file, () => {
    const registry = loadRegistryFile(located.file);
    const entry = registry.workers[workerId];
    if (!entry) return null;

    // A closed row is terminal: its outcome is the record a later reader trusts,
    // so a status or checkpoint patch after the close would state a lifecycle
    // the close never witnessed. Handle fields still fill in — the close's own
    // pane step writes one after the row lands — but not the judgement fields.
    if (entry.closedAt && patch.status !== undefined) {
      throw new Error(
        `updateWorker: ${workerId} is already closed (${entry.status} at ${entry.closedAt}); ` +
          "a closed row's status is terminal.",
      );
    }
    if (entry.closedAt && patch.checkpoint !== undefined) {
      throw new Error(
        `updateWorker: ${workerId} is already closed (${entry.status} at ${entry.closedAt}); ` +
          "a closed row carries no resume point.",
      );
    }

    // Terminality has one writer per status, and this is not it. A patch that
    // lands one writes a terminal state whose transition never ran, leaving a row
    // that reads terminal and carries no closedAt: live by the listing's rule,
    // unpairable by every reader that trusts the stamp.
    if (patch.status !== undefined) {
      const requested = parseWorkerStatus(patch.status);
      if (isTerminalWorkerStatus(requested)) {
        throw new Error(
          `updateWorker: ${workerId} cannot take status "${requested}". ` +
            `A terminal status has one writer: ${TERMINAL_STATUS_OWNER[requested] ?? "its owning action"}. ` +
            "Call that action; a status patch here would leave the row terminal with no transition behind it.",
        );
      }
    }

    if (patch.pane !== undefined) entry.pane = patch.pane;
    if (patch.workspace !== undefined) entry.workspace = patch.workspace;
    if (patch.workerSession !== undefined) entry.workerSession = patch.workerSession;
    if (patch.outputFile !== undefined) entry.outputFile = patch.outputFile;
    if (patch.branch !== undefined) entry.branch = patch.branch;
    if (patch.files !== undefined) entry.files = patch.files;
    if (patch.status !== undefined) entry.status = parseWorkerStatus(patch.status);
    if (patch.priority !== undefined) entry.priority = normalizePriority(patch.priority);
    if (patch.checkpoint !== undefined) entry.checkpoint = stampCheckpoint(patch.checkpoint);
    entry.lastSeenAt = new Date().toISOString();

    writeRegistryAtUnlocked(registry, located.file);
    return entry;
  });
}

/**
 * Record that this worker's work was merged into a base branch.
 *
 * The write goes to the row's own project key rather than to the caller's
 * cwd, so the mark cannot land beside the row instead of on it. Returns null
 * when the worker has no row at all: a merge records what admission already
 * established and never invents an entry, because `spec` and `outputFile` are
 * facts only admission knows.
 */
export function recordWorkerMerge(
  workerId: string,
  info: { mergeSha: string; cwd?: string },
): WorkerEntry | null {
  const located = locateWorker(workerId, info.cwd);
  if (!located) return null;
  return withRegistryLock(located.file, () => {
    const registry = loadRegistryFile(located.file);
    const entry = registry.workers[workerId];
    if (!entry) return null;

    const nowIso = new Date().toISOString();
    // A closed row keeps its terminal status: the merge is recorded on it, but
    // the outcome of the close stands.
    if (!entry.closedAt) entry.status = "merged";
    entry.mergeSha = info.mergeSha;
    entry.mergedAt = nowIso;
    entry.lastSeenAt = nowIso;
    if (!entry.resultAt) entry.resultAt = nowIso;

    writeRegistryAtUnlocked(registry, located.file);
    return entry;
  });
}
