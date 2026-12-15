/**
 * Verdict evidence: effect evidence for a terminal completion and the file,
 * branch, gate and blocker measurements the verdict reads.
 */

import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { gateRowExpectation, gateRowExpectationMet } from "./worker-gate-rows.js";
import { knownWorker } from "./worker-queue.js";
import type {
  WorkerEffectEvidence,
  WorkerEntry,
  WorkerGate,
  WorkerRegistry,
} from "./worker-types.js";

// ── Effect evidence ────────────────────────────────────────────────────────

/**
 * The phrase a terminal completion without effect evidence is flagged with,
 * in the close-worker result and in check-worker's verdict output. One
 * declared source: the renderers and the tests read it from here, so the
 * phrase cannot drift between the two surfaces.
 */
export const WORKER_EFFECT_EVIDENCE_FLAG = "no effect evidence";

/** The facts effect evidence needs that the registry row alone cannot supply. */
export interface WorkerEffectFacts {
  /** The output file's mtime in ms, or null when it does not exist. */
  outputMtimeMs: number | null;
  /** Commits on the worker's branch beyond its base, or null when uncountable. */
  branchAhead: number | null;
}

/**
 * Judge a terminal completion's effect evidence. Pure over the entry and the
 * gathered facts: the deliverable was written during the run (mtime not
 * before spawnedAt), the branch advanced (ahead >= 1) or a merge sha stands
 * in for it, or a recorded gate exited 0. Any one kind is evidence; none is
 * the flag.
 */
export function workerEffectEvidence(
  entry: Pick<WorkerEntry, "spawnedAt" | "mergeSha" | "gates">,
  facts: WorkerEffectFacts,
): WorkerEffectEvidence {
  const spawnedAt = Date.parse(entry.spawnedAt);
  const outputWritten =
    facts.outputMtimeMs !== null && Number.isFinite(spawnedAt)
      ? facts.outputMtimeMs >= spawnedAt
      : false;
  const branchAdvanced =
    (typeof facts.branchAhead === "number" && facts.branchAhead >= 1) || Boolean(entry.mergeSha);
  const gatePassed = Array.isArray(entry.gates)
    ? entry.gates.some(
        (gate) =>
          gate !== null &&
          typeof gate === "object" &&
          typeof gate.exit === "number" &&
          Number.isFinite(gate.exit) &&
          gate.exit === 0,
      )
    : false;
  return {
    outputWritten,
    branchAdvanced,
    gatePassed,
    none: !outputWritten && !branchAdvanced && !gatePassed,
  };
}

/**
 * Gather the facts effect evidence needs and judge the entry: one stat for
 * the deliverable's mtime, one git rev-list for the branch count. The branch
 * is the entry's own — the worker's lock rows are released before a close is
 * judged, and a merge sha stands in for an advanced branch once the work
 * landed.
 */
export function workerEffectEvidenceForEntry(
  entry: WorkerEntry,
  opts: { cwd?: string } = {},
): WorkerEffectEvidence {
  return workerEffectEvidence(entry, {
    outputMtimeMs: fileMtimeMs(entry.outputFile),
    branchAhead: countBranchAhead(entry.branch, opts.cwd),
  });
}

export function fileAgeSec(file: string | null, now: number): number | null {
  if (!file) return null;
  try {
    return Math.max(0, Math.round((now - statSync(file).mtimeMs) / 1000));
  } catch {
    return null;
  }
}

/** The file's mtime in ms, or null when it does not exist. */
export function fileMtimeMs(file: string | null): number | null {
  if (!file) return null;
  try {
    return statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

export function countBranchAhead(branch: string | null, cwd?: string): number | null {
  if (!branch || !cwd) return null;
  try {
    const out = execFileSync("git", ["rev-list", "--count", `HEAD..${branch}`], {
      cwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const count = Number.parseInt(out.trim(), 10);
    return Number.isFinite(count) ? count : null;
  } catch {
    return null;
  }
}

export function summarizeGates(gates: WorkerGate[]): string {
  if (!gates || gates.length === 0) return "no gates recorded";
  // A row is judged against what it declared: a falsifier that exited non-zero
  // met its expectation, and a row that expects to pass and exited 0 met its
  // own. Counting raw exit codes would report a working control as a failure.
  const unmet = gates.filter((gate) => !gateRowExpectationMet(gate));
  const falsifiers = gates.filter((gate) => gateRowExpectation(gate) === "fail").length;
  const base =
    unmet.length === 0
      ? `${gates.length}/${gates.length} passed`
      : `${gates.length - unmet.length}/${gates.length} passed; failing: ${unmet
          .map((gate) => gate.cmd)
          .join(", ")}`;
  return falsifiers === 0 ? base : `${base} (${falsifiers} expected to fail)`;
}

export function normalizeLiveStatus(raw?: string): "working" | "blocked" | "done" | "idle" | null {
  if (!raw) return null;
  const value = raw.trim().toLowerCase();
  if (value === "working" || value === "blocked" || value === "done" || value === "idle") {
    return value;
  }
  return null;
}

/**
 * Say what is holding a row, per blocking id: the status of the row it waits
 * for, or that no row carries the id at all.
 */
export function describeBlockers(
  ids: readonly string[],
  registry: WorkerRegistry | undefined,
): string {
  return ids
    .map((id) => {
      const dependency = registry ? knownWorker(registry, id) : undefined;
      return dependency ? `${id} (status ${dependency.status})` : `${id} (no row)`;
    })
    .join(", ");
}
