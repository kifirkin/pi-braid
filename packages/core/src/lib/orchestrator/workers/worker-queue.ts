/**
 * Worker queue facts: exactly-once request identity, admission decisions and
 * refusal records, and the dependency edges the registry validates, orders and
 * reads for satisfaction.
 */

import {
  loadRegistryFile,
  locateWorker,
  withRegistryLock,
  writeRegistryAtUnlocked,
} from "./worker-store.js";
import type {
  DependencyRefusal,
  WorkerEntry,
  WorkerOrderRow,
  WorkerRegistry,
  WorkerStatus,
} from "./worker-types.js";
import { normalizeDependsOn } from "./worker-vocabulary.js";

// ── Request identity ───────────────────────────────────────────────────────

/**
 * The exactly-once identity of a unit of work: `(workerId, step)`. The step is
 * the submission attempt — 1 for the first — so a caller that retries the same
 * submission composes the same id and is recognized, while work admitted under
 * a later step gets its own id. Admission records the id on the entry, and a
 * submission whose id matches a live entry reuses that entry rather than
 * admitting a second one.
 */
export function deriveRequestId(workerId: string, step = 1): string {
  return `${workerId}:${step}`;
}

/** The request id an admission carries: the caller's, or the derived key. */
export function resolveRequestId(workerId: string, requestId?: string): string {
  const explicit = requestId?.trim();
  return explicit ? explicit : deriveRequestId(workerId);
}

/**
 * True when this entry admits the same request. A row with no recorded id
 * predates request identity, so nothing matches it: a legacy live entry keeps
 * refusing re-admission instead of being adopted silently by a new request.
 */
function isSameRequest(entry: WorkerEntry, requestId: string): boolean {
  return typeof entry.requestId === "string" && entry.requestId === requestId;
}

/** What a request states about the work, against what the entry recorded. */
function requestDifferences(
  entry: WorkerEntry,
  request: { spec?: string; files?: string[]; dependsOn?: readonly string[] },
): string[] {
  const differences: string[] = [];
  if (request.spec !== undefined && request.spec !== entry.spec) {
    differences.push(`spec "${entry.spec}" vs "${request.spec}"`);
  }
  if (request.files !== undefined) {
    const recorded = [...entry.files].sort();
    const requested = [...request.files].sort();
    const same =
      recorded.length === requested.length && recorded.every((file, i) => file === requested[i]);
    if (!same) {
      differences.push(`files [${recorded.join(", ")}] vs [${requested.join(", ")}]`);
    }
  }
  // Dependencies are part of what the work is, so a retry that changes them is
  // a different request, not the same one resubmitted.
  if (request.dependsOn !== undefined) {
    const recorded = [...normalizeDependsOn(entry.dependsOn)].sort();
    const requested = [...normalizeDependsOn(request.dependsOn)].sort();
    const same =
      recorded.length === requested.length && recorded.every((id, i) => id === requested[i]);
    if (!same) {
      differences.push(`dependsOn [${recorded.join(", ")}] vs [${requested.join(", ")}]`);
    }
  }
  return differences;
}

export interface WorkerAdmissionDecision {
  action: "admit" | "reuse" | "refuse";
  entry?: WorkerEntry;
  reason?: string;
}

/**
 * What admitting `requestId` does to the live entry that may hold this worker.
 * Reuse only when the ids match *and* the request describes the same work: a
 * second live row for one worker is the duplicate this identity prevents, and
 * the same id carrying a different payload is a contradiction, not a retry. A
 * closed entry is no obstacle — retries past a close are countable.
 */
export function decideAdmission(
  existing: WorkerEntry | undefined,
  requestId: string,
  request: { spec?: string; files?: string[]; dependsOn?: readonly string[] },
): WorkerAdmissionDecision {
  if (!existing || existing.closedAt) return { action: "admit" };
  if (!isSameRequest(existing, requestId)) {
    return {
      action: "refuse",
      entry: existing,
      reason:
        `worker ${existing.workerId} is live (status ${existing.status}, ` +
        `${existing.requestId ? `requestId ${existing.requestId}` : "no requestId recorded"}); ` +
        `requestId ${requestId} is a different request — close the live entry to admit it`,
    };
  }
  const differences = requestDifferences(existing, request);
  if (differences.length > 0) {
    return {
      action: "refuse",
      entry: existing,
      reason:
        `requestId ${requestId} is already admitted and describes different work ` +
        `(${differences.join("; ")}) — a retry carries the same payload; close the live ` +
        `entry before admitting changed work`,
    };
  }
  return { action: "reuse", entry: existing };
}

/** Append a refusal to the live entry it was made against; no I/O. */
export function appendAdmissionRefusal(entry: WorkerEntry, requestId: string): void {
  const refusals = Array.isArray(entry.admissionRefusals) ? entry.admissionRefusals : [];
  refusals.push({ requestId, at: new Date().toISOString() });
  entry.admissionRefusals = refusals;
}

/**
 * Persist a refused admission against the live worker that refused it. A
 * refusal leaves the row's lifecycle untouched — no status, no handle, no
 * lastSeenAt — and records only the request id and the time, so the count of
 * turned-away duplicates is readable from the registry instead of inferred.
 * Returns false when the worker is unknown or already closed: a closed row
 * refuses nothing.
 */
export function recordAdmissionRefusal(workerId: string, requestId: string, cwd?: string): boolean {
  const located = locateWorker(workerId, cwd);
  if (!located) return false;
  return withRegistryLock(located.file, () => {
    const registry = loadRegistryFile(located.file);
    const entry = registry.workers[workerId];
    if (!entry || entry.closedAt) return false;
    appendAdmissionRefusal(entry, requestId);
    writeRegistryAtUnlocked(registry, located.file);
    return true;
  });
}

// ── Queue facts: priority and dependencies ─────────────────────────────────
// The registry owns the ids, so it owns what a wait means. A dependency is
// satisfied by `merged` or `completed` and by nothing else: a worker that
// failed, stalled or was closed without delivering did not produce the thing
// the next one waits for. Edges are decided at admission, where an unknown id,
// a self-edge or a loop is refused before anything is written; satisfaction is
// read at every check, because the answer changes as the rows it names move.

/** Statuses that satisfy a dependency edge; a failed worker delivered nothing. */
export const WORKER_SATISFYING_STATUSES: readonly WorkerStatus[] = ["merged", "completed"];

/** Look a row up by id, without reading the prototype chain as a registry row. */
export function knownWorker(registry: WorkerRegistry, workerId: string): WorkerEntry | undefined {
  return Object.prototype.hasOwnProperty.call(registry.workers, workerId)
    ? registry.workers[workerId]
    : undefined;
}

/** True when the row that id names delivered the work a dependent waits for. */
export function isDependencySatisfied(entry: WorkerEntry | undefined): boolean {
  return entry !== undefined && WORKER_SATISFYING_STATUSES.includes(entry.status);
}

/**
 * The dependency ids of one row that nothing has satisfied yet, in declared
 * order. An id with no row at all is unsatisfied: admission refuses unknown ids,
 * so a missing one means the row was hand-edited or removed, and neither is a
 * delivery.
 */
export function unsatisfiedDependencies(entry: WorkerEntry, registry: WorkerRegistry): string[] {
  return normalizeDependsOn(entry.dependsOn).filter(
    (id) => !isDependencySatisfied(knownWorker(registry, id)),
  );
}

/**
 * The loop an admission would close, as ids from the new row back to itself,
 * or null when it closes none. Walks the graph as it would stand after the
 * write: the admitted row contributes only its declared edges (a rolled-over
 * row's old ones die with it), every other row its recorded ones.
 */
function dependencyCyclePath(
  workerId: string,
  dependsOn: readonly string[],
  registry: WorkerRegistry,
): string[] | null {
  const edgesOf = (id: string): string[] =>
    id === workerId
      ? [...dependsOn]
      : normalizeDependsOn(knownWorker(registry, id)?.dependsOn ?? []);
  const seen = new Set<string>([workerId]);
  const walk = (from: string, path: string[]): string[] | null => {
    for (const next of edgesOf(from)) {
      if (next === workerId) return [...path, workerId];
      if (seen.has(next)) continue;
      seen.add(next);
      const found = walk(next, [...path, next]);
      if (found) return found;
    }
    return null;
  };
  return walk(workerId, [workerId]);
}

/**
 * Decide whether `dependsOn` may be recorded for `workerId`, against the graph
 * the registry holds now. Null means the edges stand. A refused edge writes
 * nothing: the caller reports the reason and the id, and the row is untouched.
 *
 * A row naming itself is refused as a self-dependency before the unknown check,
 * which would otherwise answer `unknown-dependency` for an id that is by
 * construction not admitted yet and hide the actual defect.
 */
export function validateDependencies(
  workerId: string,
  dependsOn: readonly string[],
  registry: WorkerRegistry,
): DependencyRefusal | null {
  const ids = normalizeDependsOn(dependsOn);
  if (ids.includes(workerId)) {
    return {
      reason: "self-dependency",
      id: workerId,
      path: [workerId, workerId],
      message:
        `self-dependency: worker ${workerId} names itself in dependsOn; a worker ` +
        `cannot wait for its own result`,
    };
  }
  for (const id of ids) {
    if (!knownWorker(registry, id)) {
      return {
        reason: "unknown-dependency",
        id,
        path: [],
        message:
          `unknown-dependency: worker ${workerId} depends on ${id}, which is not in the ` +
          `registry and never was`,
      };
    }
  }
  const path = dependencyCyclePath(workerId, ids, registry);
  if (path) {
    return {
      reason: "dependency-cycle",
      id: path[1] ?? workerId,
      path,
      message:
        `dependency-cycle: worker ${workerId}'s dependsOn would close a loop: ` +
        `${path.join(" -> ")}`,
    };
  }
  return null;
}

/**
 * Split listing rows into the order they may be acted on: rows whose
 * dependencies are all satisfied first, then blocked rows, each group ranked by
 * priority ascending with unranked rows after every ranked one, ties by
 * admission time and then id so the order is total.
 *
 * Satisfaction is read against the whole registry rather than the rows being
 * printed: a closed row still satisfies its dependents, so it must be read
 * before a listing that hides closed rows is filtered.
 */
export function orderWorkerRows(
  entries: readonly WorkerEntry[],
  registry: WorkerRegistry,
): { ready: WorkerOrderRow[]; blocked: WorkerOrderRow[] } {
  const rows: WorkerOrderRow[] = entries.map((entry) => ({
    entry,
    blockedBy: unsatisfiedDependencies(entry, registry),
  }));
  rows.sort(compareOrderRows);
  return {
    ready: rows.filter((row) => row.blockedBy.length === 0),
    blocked: rows.filter((row) => row.blockedBy.length > 0),
  };
}

/** Actionable order inside one group; both priorities null falls through to time. */
function compareOrderRows(a: WorkerOrderRow, b: WorkerOrderRow): number {
  const pa = a.entry.priority ?? Number.POSITIVE_INFINITY;
  const pb = b.entry.priority ?? Number.POSITIVE_INFINITY;
  if (pa !== pb) return pa - pb;
  const bySpawn = a.entry.spawnedAt.localeCompare(b.entry.spawnedAt);
  if (bySpawn !== 0) return bySpawn;
  return a.entry.workerId.localeCompare(b.entry.workerId);
}
