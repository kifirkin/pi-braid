/**
 * Orchestrator extension — renderers for the worker listing, fleet, stats,
 * check verdict, gate rows, effect evidence and close report, plus the
 * closed-worker pane step and the reused-admission report.
 */

import { reapWorkerPane, type PaneReapOutcome } from "../../lib/orchestrator/pane-lifecycle.js";
import {
  computeWorkerStats,
  gateRowExpectation,
  gateRowExpectationMet,
  WORKER_EFFECT_EVIDENCE_FLAG,
  WORKER_STATUSES,
  type WorkerCheckResult,
  type WorkerEffectEvidence,
  type WorkerEntry,
  type WorkerStats,
  type WorkerGate,
} from "../../lib/orchestrator/index.js";
import {
  orderWorkerRows,
  readFleetWorkers,
  isTerminalButUnstamped,
  type FleetRegistry,
  type WorkerOrderRow,
} from "../../lib/orchestrator/workers.js";

/** One-line registry listing for a worker entry. */
function workerLine(entry: WorkerEntry): string {
  const closed = entry.closedAt ? `  closed=${entry.closedAt}` : "";
  // The closer sits next to the status it explains: a closed row whose
  // closure no seat performed is the reading this line exists to expose.
  const closer = entry.closedBy
    ? `  closer=${entry.closedBy.kind}${entry.closedBy.forced ? "(forced)" : ""}${
        entry.closedBy.session ? ` session=${entry.closedBy.session}` : ""
      }`
    : "";
  // Printed only when the row carries one: an unranked, wait-free row keeps the
  // line it had before the queue facts existed.
  const priority = typeof entry.priority === "number" ? `  priority=${entry.priority}` : "";
  const dependsOn =
    Array.isArray(entry.dependsOn) && entry.dependsOn.length > 0
      ? `  depends-on=${entry.dependsOn.join(", ")}`
      : "";
  return `  ${entry.workerId}  spec=${entry.spec}  status=${entry.status}${closer}  pane=${
    entry.pane ?? "-"
  }  session=${entry.workerSession ?? "-"}  output=${
    entry.outputFile ?? "-"
  }  branch=${entry.branch ?? "-"}${closed}${priority}${dependsOn}`;
}

/**
 * One listing entry: the row line, plus the ids holding it after it, indented
 * under the row so the marker can never be read as a row of its own.
 */
export function workerListLine(row: WorkerOrderRow): string {
  const line = workerLine(row.entry);
  if (row.blockedBy.length === 0) return line;
  return `${line}\n    blocked-by: ${row.blockedBy.join(", ")}`;
}

/**
 * The fleet listing: every project registry an id-addressed action can find,
 * one row per worker under the project holding it. `includeClosed` and
 * `includeStats` apply to the fleet, not to one registry.
 *
 * Liveness stays the rule the ordinary listing uses (`!closedAt`), so a row
 * whose status is terminal with no close stamp is counted live. The listing
 * names those rows instead of leaving the count to imply they are work in
 * flight, and it names them over the whole population: a colliding id holds a
 * row back from the printed lines, and a stranded row it hid would be the
 * second way for this listing to lie. A worker id held by two projects is
 * printed once, from the caller's own registry, with the other project named
 * beside it.
 */
export function formatFleetListing(
  repoRoot: string | undefined,
  opts: { includeClosed: boolean; includeStats: boolean },
): { text: string; details: Record<string, unknown> } {
  // The caller's own project is named the way the ordinary header names it.
  const ownProject = repoRoot ?? process.cwd();
  const fleet: FleetRegistry = readFleetWorkers(ownProject);
  const shown = opts.includeClosed ? fleet.rows : fleet.rows.filter((row) => !row.entry.closedAt);
  const stats = opts.includeStats ? computeWorkerStats(fleet.registry) : null;
  const statsSuffix = stats ? `\n${formatWorkerStats(stats)}` : "";
  const unstamped = fleet.all.filter((row) => isTerminalButUnstamped(row.entry));
  const details: Record<string, unknown> = {
    fleet: {
      ownProject,
      projects: fleet.groups.length,
      rows: fleet.all.length,
      printed: fleet.rows.length,
      shown: shown.length,
      terminalUnstamped: unstamped.map((row) => ({
        workerId: row.entry.workerId,
        project: row.project,
        status: row.entry.status,
      })),
      collisions: fleet.collisions,
    },
    ...(stats ? { stats } : {}),
  };

  if (shown.length === 0) {
    const text =
      fleet.rows.length === 0
        ? "No workers registered in any project."
        : `No live workers in the fleet (${fleet.rows.length} closed across ${fleet.groups.length} projects). Pass includeClosed=true to show them.`;
    return { text: `${text}${collisionNote(fleet)}${statsSuffix}`, details };
  }

  const counts = new Map<string, number>();
  for (const row of fleet.rows)
    counts.set(row.entry.status, (counts.get(row.entry.status) ?? 0) + 1);
  const closedCount = fleet.rows.filter((row) => row.entry.closedAt).length;
  const byStatus = WORKER_STATUSES.map((s) => `${s}=${counts.get(s) ?? 0}`).join(" ");

  const blocks = fleet.groups
    .map((group) => {
      const groupRows = shown.filter((row) => row.key === group.key);
      if (groupRows.length === 0) return null;
      const closedHere = fleet.rows.filter(
        (row) => row.key === group.key && row.entry.closedAt,
      ).length;
      // Ordered inside the project: a dependency names an id in the project's
      // own registry, so a fleet-wide pass would read every edge as blocked.
      const ordered = orderWorkerRows(
        groupRows.map((row) => row.entry),
        group.registry,
      );
      const lines = [...ordered.ready, ...ordered.blocked]
        .map((row) => {
          const line = workerListLine(row);
          return isTerminalButUnstamped(row.entry) ? `${line}  terminal-unstamped` : line;
        })
        .join("\n");
      return `[${group.project}] ${groupRows.length} shown, ${closedHere} closed\n${lines}`;
    })
    .filter((block): block is string => block !== null);

  const unstampedNote =
    unstamped.length === 0
      ? ""
      : `\nterminal-unstamped: ${unstamped
          .map((row) => `${row.entry.workerId} at ${row.project} (${row.entry.status})`)
          .join(", ")}. A terminal status with no closedAt, so the closedAt rule counts them live.`;

  // The row count and the printed count differ exactly when a colliding id held
  // a row back, so the header states both rather than letting one number stand
  // for the whole fleet.
  const population =
    fleet.all.length === fleet.rows.length
      ? `${fleet.rows.length} rows`
      : `${fleet.all.length} rows, ${fleet.rows.length} printed`;

  return {
    text:
      `Workers (fleet: ${fleet.groups.length} projects, ${population}):\n` +
      `${blocks.join("\n")}${unstampedNote}${collisionNote(fleet)}` +
      `\ncounts: total=${fleet.rows.length} live=${fleet.rows.length - closedCount} closed=${closedCount} | ${byStatus}${statsSuffix}`,
    details,
  };
}

/**
 * The line naming ids two projects hold. A collision with a live side is
 * itemized, because a reader has work to reconcile; the rest are counted,
 * because two projects that once ran the same numbered worker are history
 * rather than a queue.
 */
function collisionNote(fleet: FleetRegistry): string {
  if (fleet.collisions.length === 0) return "";
  const live = fleet.collisions.filter((collision) =>
    fleet.all.some((row) => row.entry.workerId === collision.workerId && !row.entry.closedAt),
  );
  const quiet = fleet.collisions.length - live.length;
  const entries = live.map(
    (collision) =>
      `${collision.workerId} also held by ${collision.projects.slice(1).join(", ")} (printed once, from ${collision.projects[0]})`,
  );
  if (quiet > 0) entries.push(`${quiet} more closed on every side`);
  return `\ncollisions: ${entries.join("; ")}`;
}

/**
 * Render the fleet statistics as the block `list-workers` appends when stats
 * are requested. The latency line prints its sample, so a median over a
 * handful of rows cannot read as a distribution.
 */
export function formatWorkerStats(stats: WorkerStats): string {
  const rate =
    stats.completionRate === null
      ? "no closed rows"
      : `${(stats.completionRate * 100).toFixed(1)}%`;
  const latency =
    stats.latency.sample === 0
      ? "no result times recorded"
      : `median=${stats.latency.medianMs}ms min=${stats.latency.minMs}ms max=${stats.latency.maxMs}ms`;
  return [
    `stats: closed=${stats.closed}/${stats.total} completed=${stats.completed} (${rate})`,
    `  spawn->result: ${latency} (sample ${stats.latency.sample})`,
    `  duplicate admissions refused: ${stats.admissionRefusals}`,
  ].join("\n");
}

/** Render the check-worker verdict as a labeled block (details carry the object). */
export function formatCheckVerdict(verdict: WorkerCheckResult): string {
  const age = verdict.outputExists ? `age ${verdict.outputAgeSec}s` : "missing";
  return [
    `Worker ${verdict.workerId}`,
    `status: ${verdict.status}`,
    `storedStatus: ${verdict.storedStatus}`,
    `blockedBy: ${verdict.blockedBy.length > 0 ? verdict.blockedBy.join(", ") : "-"}`,
    `reason: ${verdict.reason}`,
    `outputFile: ${verdict.outputFile ?? "-"} (${age})`,
    `sessionGrowthAgeSec: ${verdict.sessionGrowthAgeSec ?? "-"}`,
    `branchAhead: ${verdict.branchAhead ?? "-"}`,
    `schemaValid: ${verdict.schemaValid}`,
    `resultSchemaMessageOffset: ${verdict.resultSchemaMessageOffset ?? "-"}`,
    `requestId: ${verdict.requestId ?? "-"}`,
    `checkpoint: ${
      verdict.checkpoint
        ? `${verdict.checkpoint.phase}/${verdict.checkpoint.step} (${verdict.checkpoint.at})`
        : "-"
    }`,
    `gateSummary: ${verdict.gateSummary}`,
    `effectEvidence: ${formatEffectEvidence(verdict.effectEvidence)}`,
  ].join("\n");
}

/**
 * Gate rows as the close report prints them. Each row carries the mark it
 * declared: `ok` for a row that expects to pass, `fail` for a planted
 * falsifier, so a reader can tell a close whose gates were proven able to
 * refuse from one whose were never tried. A row that missed its expectation
 * says so beside the exit it produced.
 */
export function formatGateRows(gates: WorkerGate[]): string {
  if (!Array.isArray(gates) || gates.length === 0) return "none recorded";
  const rows = gates.map((gate) => {
    const mark = gateRowExpectation(gate) === "fail" ? "fail" : "ok";
    const missed = gateRowExpectationMet(gate) ? "" : ", expectation missed";
    return `  ${mark}: ${gate.cmd} (exit ${gate.exit}${missed})`;
  });
  return `${gates.length} recorded\n${rows.join("\n")}`;
}

/**
 * Render the effect-evidence field of a verdict: the three kinds as flags,
 * or the declared flag phrase when none holds. Null (not a terminal
 * completion) reads like the other absent fields.
 */
function formatEffectEvidence(evidence: WorkerEffectEvidence | null): string {
  if (!evidence) return "-";
  const parts = [
    `output=${evidence.outputWritten}`,
    `branch=${evidence.branchAdvanced}`,
    `gate=${evidence.gatePassed}`,
  ];
  return evidence.none ? `${WORKER_EFFECT_EVIDENCE_FLAG} (${parts.join(" ")})` : parts.join(" ");
}

/** The gaps a no-effect-evidence flag names, as the close report prints them. */
export function effectEvidenceGaps(evidence: WorkerEffectEvidence): string {
  const gaps: string[] = [];
  if (!evidence.outputWritten) gaps.push("no output file written during the run");
  if (!evidence.branchAdvanced) gaps.push("no branch advance or recorded merge");
  if (!evidence.gatePassed) gaps.push("no passing gate");
  return gaps.join(", ");
}

/**
 * End the pane of the worker just closed: the row's own handle, or the caller's
 * argument when the row records none.
 *
 * A row and an argument that name different panes is a contradiction, and the
 * entries are reported rather than resolved by preference: the pane step is
 * destructive, and a wrong close kills a run.
 */
export function closeClosedWorkerPane(closed: WorkerEntry, requested: string): PaneReapOutcome {
  const recorded = typeof closed.pane === "string" ? closed.pane.trim() : "";
  if (recorded && requested && recorded !== requested) {
    return {
      result: "refused",
      detail:
        `the row records pane ${recorded} and the argument names ${requested}, so neither was ` +
        `closed; the row is closed, and a re-close with the row's own handle ends its pane`,
    };
  }
  return reapWorkerPane({
    pane: recorded || requested || null,
    workerSession: closed.workerSession,
  });
}

/**
 * What a reused admission reports: the live entry's own facts, so the caller
 * resumes the worker that already exists instead of the one it thought it was
 * creating. Reuse is read-only — no branch, no lock, no second row.
 */
export function reuseReport(entry: WorkerEntry, requestId: string): string {
  const checkpoint = entry.checkpoint
    ? `${entry.checkpoint.phase}/${entry.checkpoint.step} (${entry.checkpoint.at})`
    : "none recorded";
  return `Worker ${entry.workerId} is already admitted under requestId ${requestId} (status ${entry.status}); reusing that entry, no duplicate was created.
Branch: ${entry.branch ?? "-"} (existing)
Files locked: ${entry.files.length > 0 ? entry.files.join(", ") : "-"}
Spec: ${entry.spec}
Output: ${entry.outputFile ?? "-"}
Checkpoint: ${checkpoint}

Resume the worker from its checkpoint, or close it (orchestrate action=close-worker) to admit a fresh attempt.`;
}
