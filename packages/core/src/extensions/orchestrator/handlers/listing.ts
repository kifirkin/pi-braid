/**
 * Orchestrator extension — read-side action handlers: list-workers and the
 * lock-table actions (release-locks, list-locks, check-conflicts, lock-files).
 */

import type { OrchestrateParams, ToolResult } from "../types.js";
import { textResult } from "../output-schema.js";
import { formatFleetListing, formatWorkerStats, workerListLine } from "../format.js";
import { bookLockFiles, normalizeLockFiles } from "../lock-helpers.js";
import {
  computeWorkerStats,
  getConflicts,
  getAllLocks,
  readWorkers,
  releaseLock,
  WORKER_STATUSES,
} from "../../../lib/orchestrator/index.js";
import { locateWorker, orderWorkerRows } from "../../../lib/orchestrator/workers.js";

export function runListWorkers(
  params: OrchestrateParams,
  repoRoot: string | undefined,
): ToolResult {
  const { fleet, includeClosed, includeStats } = params;

  // The fleet is a separate read, not a flag woven through the listing:
  // a caller that does not ask for it gets the byte-for-byte output it
  // always got, and the fleet's own rules cannot leak into it.
  if (fleet === true) {
    const listing = formatFleetListing(repoRoot, {
      includeClosed: includeClosed === true,
      includeStats: includeStats === true,
    });
    return textResult(listing.text, listing.details);
  }

  const registry = readWorkers(repoRoot);
  const all = Object.values(registry.workers);
  const shown = includeClosed ? all : all.filter((entry) => !entry.closedAt);
  // Statistics are opt-in: the ordinary listing stays byte-for-byte the
  // same, and a caller that wants fleet numbers asks for them.
  const stats = includeStats ? computeWorkerStats(registry) : null;
  const statsSuffix = stats ? `\n${formatWorkerStats(stats)}` : "";
  const details = stats ? { stats } : {};

  if (shown.length === 0) {
    return textResult(
      (all.length === 0
        ? "No workers registered."
        : `No live workers (${all.length} closed). Pass includeClosed=true to show them.`) +
        statsSuffix,
      details,
    );
  }

  const counts = new Map<string, number>();
  for (const entry of all) counts.set(entry.status, (counts.get(entry.status) ?? 0) + 1);
  const closedCount = all.filter((entry) => entry.closedAt).length;
  const byStatus = WORKER_STATUSES.map((s) => `${s}=${counts.get(s) ?? 0}`).join(" ");

  // Actionable order over the rows being shown, with satisfaction read
  // against every row: a closed dependency still counts as delivered.
  const ordered = orderWorkerRows(shown, registry);
  const lines = [...ordered.ready, ...ordered.blocked].map(workerListLine).join("\n");
  return textResult(
    `Workers (${repoRoot ?? process.cwd()}):\n${lines}\ncounts: total=${all.length} live=${
      all.length - closedCount
    } closed=${closedCount} | ${byStatus}${statsSuffix}`,
    details,
  );
}

export function runReleaseLocks(
  params: OrchestrateParams,
  repoRoot: string | undefined,
): ToolResult {
  const { workerId } = params;

  if (!workerId) {
    throw new Error("release-locks requires workerId");
  }

  releaseLock(workerId, repoRoot);
  return {
    content: [
      {
        type: "text" as const,
        text: `Released all locks for worker ${workerId}.`,
      },
    ],
    details: {},
  };
}

export function runLockFiles(params: OrchestrateParams, repoRoot: string | undefined): ToolResult {
  const { workerId, files } = params;

  if (!workerId) {
    throw new Error("lock-files requires workerId");
  }
  if (!files || files.length === 0) {
    throw new Error("lock-files requires files: a non-empty array of repo-relative paths");
  }
  const normalized = normalizeLockFiles(files);

  const located = locateWorker(workerId, repoRoot);
  if (!located) {
    const reason = `No registry entry for worker ${workerId}.`;
    return textResult(reason, {
      ok: false,
      refusedBy: "unknown-worker",
      offendingId: workerId,
      reason,
    });
  }
  const entry = located.registry.workers[workerId];
  if (entry.closedAt) {
    const reason = `Worker ${workerId} is closed (${entry.status} at ${entry.closedAt}); a closed worker books no locks.`;
    return textResult(reason, {
      ok: false,
      refusedBy: "closed-worker",
      offendingId: workerId,
      reason,
    });
  }

  // The row's own project key owns the lock table `closeWorker` releases
  // against, so a mid-run booking is freed by the existing release path.
  const existingBranch = Object.values(getAllLocks(located.key)).find(
    (row) => row.workerId === workerId,
  )?.branch;
  const branch = entry.branch ?? existingBranch ?? "";
  const outcome = bookLockFiles(workerId, normalized, branch, located.key);

  if (!outcome.ok) {
    const payload =
      outcome.refusedBy === "conflict"
        ? {
            ok: false as const,
            refusedBy: outcome.refusedBy,
            offendingId: outcome.offendingId,
            conflicts: outcome.conflicts,
          }
        : { ok: false as const, refusedBy: outcome.refusedBy, reason: outcome.reason };
    return textResult(JSON.stringify(payload, null, 2), payload);
  }

  const payload = {
    ok: true as const,
    workerId,
    granted: outcome.granted,
    already: outcome.already,
    locks: outcome.locks,
  };
  return textResult(JSON.stringify(payload, null, 2), payload);
}

export function runListLocks(repoRoot: string | undefined): ToolResult {
  const locks = getAllLocks(repoRoot);
  const entries = Object.entries(locks);

  if (entries.length === 0) {
    return {
      content: [
        {
          type: "text" as const,
          text: "No locks held.",
        },
      ],
      details: {},
    };
  }

  const detail = entries
    .map(([file, entry]) => `  ${file} → ${entry.workerId} (${entry.branch})`)
    .join("\n");

  return {
    content: [
      {
        type: "text" as const,
        text: `Current locks:\n${detail}`,
      },
    ],
    details: {},
  };
}

export function runCheckConflicts(
  params: OrchestrateParams,
  repoRoot: string | undefined,
): ToolResult {
  const { files } = params;

  if (!files) {
    throw new Error("check-conflicts requires files");
  }

  const conflicts = getConflicts(files, repoRoot);

  if (conflicts.length === 0) {
    return {
      content: [
        {
          type: "text" as const,
          text: "No conflicts detected. All files are available.",
        },
      ],
      details: {},
    };
  }

  const detail = conflicts
    .map(
      (c: { file: string; lockedBy: string; branch: string }) =>
        `  ${c.file} → ${c.lockedBy} (${c.branch})`,
    )
    .join("\n");

  return {
    content: [
      {
        type: "text" as const,
        text: `Conflicts detected:\n${detail}`,
      },
    ],
    details: {},
  };
}
