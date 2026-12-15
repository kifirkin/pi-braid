/**
 * Worker vocabulary: accepted statuses, outcomes, verdicts and spec names, the
 * status-layer table, the status and outcome parsers, and the queue value
 * normalizers.
 */

import type {
  WorkerEntry,
  WorkerOutcome,
  WorkerStatus,
  WorkerVerdictStatus,
} from "./worker-types.js";

// ── Constants ──────────────────────────────────────────────────────────────

export const WORKER_REGISTRY_VERSION = 1;

/**
 * Spec names a worker result may declare: the accepted set, and the one source
 * the tool schema renders from. `project` is in the set; the tool prose listed
 * only four before it rendered from here, which is the drift this list ends.
 */
export const WORKER_SPECS: readonly string[] = ["research", "impl", "verify", "audit", "project"];

export const WORKER_STATUSES: readonly WorkerStatus[] = [
  "admitted",
  "working",
  "merged",
  "completed",
  "error",
  "stalled",
  "false-done",
  "closed",
];

/**
 * Statuses only a terminal transition may write: `merged` by the merge
 * recorder, `closed` by close-worker. Every other status is a lifecycle state a
 * caller reports; these two are the end of one.
 */
export const TERMINAL_WORKER_STATUSES: readonly WorkerStatus[] = ["merged", "closed"];

/** True when the status names a terminal transition (see TERMINAL_WORKER_STATUSES). */
export function isTerminalWorkerStatus(status: WorkerStatus): boolean {
  return TERMINAL_WORKER_STATUSES.includes(status);
}

/**
 * The action entitled to write each terminal status, as a refusal names it. A
 * caller told only "refused" tries the same patch again; told which action
 * owns the transition, it can call that one.
 */
export const TERMINAL_STATUS_OWNER: Record<string, string> = {
  closed: "close-worker writes it, stamping closedAt and recording closedBy",
  merged: "verify-and-merge records the merge, and close-worker then ends the row",
};

/**
 * A row the listing cannot place: terminal in status, with no close stamp. The
 * liveness rule reads it live (`!closedAt`), so it is counted there and printed
 * with a mark rather than left to look like work in flight.
 */
export function isTerminalButUnstamped(entry: WorkerEntry): boolean {
  return isTerminalWorkerStatus(entry.status) && !entry.closedAt;
}

export const WORKER_OUTCOMES: readonly WorkerOutcome[] = [
  "completed",
  "error",
  "stalled",
  "false-done",
  "closed",
];

/**
 * Statuses check-worker may report: the stored statuses plus the derived
 * `resumable`, `blocked` and `closed-unverified`, which no row carries on disk.
 */
export const WORKER_VERDICT_STATUSES: readonly WorkerVerdictStatus[] = [
  ...WORKER_STATUSES,
  "resumable",
  "blocked",
  "closed-unverified",
];

/** Statuses a worker's result schema may self-report. */
export const RESULT_SCHEMA_STATUSES: readonly string[] = [
  "completed",
  "partial",
  "blocked",
  "error",
];

/**
 * The four roles a worker lifecycle's values can play. They are distinct
 * vocabularies that share words: `completed` is a stored status, a close
 * outcome, a computed verdict and a result attestation, so a bare value
 * means nothing until the layer names which one it is.
 */
export type WorkerStatusLayerRole =
  | "stored status"
  | "close outcome"
  | "computed verdict"
  | "result attestation";

/** One vocabulary in the status-layer table: its role, writer, and values. */
export interface WorkerStatusLayer {
  /** The role the values play; the four layers are never interchangeable. */
  role: WorkerStatusLayerRole;
  /** Who writes values in this layer. */
  owner: string;
  /** Accepted values, in reporting order. */
  values: readonly string[];
  /** What one value in this layer states, as a clause the tool schema reuses. */
  states: string;
}

/**
 * The four vocabularies a worker lifecycle speaks in, each with its values and
 * its writer. Readers (the tool schema, the tests, the report) render from this
 * table rather than restating the values, so a value added here reaches every
 * reader at once.
 */
export const WORKER_STATUS_LAYERS: readonly WorkerStatusLayer[] = [
  {
    role: "stored status",
    owner: "registry row (spawn admission, update-worker, close and merge writes)",
    values: WORKER_STATUSES,
    states: "the lifecycle state the registry row carries",
  },
  {
    role: "close outcome",
    owner: "close-worker call",
    values: WORKER_OUTCOMES,
    states: "the terminal outcome a close records",
  },
  {
    role: "computed verdict",
    owner: "check-worker",
    values: WORKER_VERDICT_STATUSES,
    states:
      "what check-worker derives from evidence, resumable, blocked and closed-unverified never stored",
  },
  {
    role: "result attestation",
    owner: "worker's own result block",
    values: RESULT_SCHEMA_STATUSES,
    states: "what the worker's result block claims about its own result",
  },
];

export const DEFAULT_STALLED_AFTER_SEC = 600;

/**
 * How many assistant messages back from the newest a result block may sit.
 * A worker that emits its validated block and then one closing prose line is
 * still terminal; a parent must be able to tell that block from a progress
 * note, so the offset is recorded in the verdict.
 */
export const RESULT_SCHEMA_MAX_MESSAGES_BACK = 3;

// ── Status parsing ─────────────────────────────────────────────────────────

export function parseWorkerStatus(raw: string): WorkerStatus {
  const value = raw.trim() as WorkerStatus;
  if (!WORKER_STATUSES.includes(value)) {
    throw new Error(
      `Unknown worker status "${raw}". Expected one of: ${WORKER_STATUSES.join(", ")}`,
    );
  }
  return value;
}

export function parseWorkerOutcome(raw: string): WorkerOutcome {
  const value = raw.trim() as WorkerOutcome;
  if (!WORKER_OUTCOMES.includes(value)) {
    throw new Error(
      `Unknown worker outcome "${raw}". Expected one of: ${WORKER_OUTCOMES.join(", ")}`,
    );
  }
  return value;
}

/** Priority values the registry accepts: finite numbers, or null for unranked. */
export function normalizePriority(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new Error(`priority must be a finite number or null, got ${JSON.stringify(raw)}`);
  }
  return raw;
}

/**
 * Dependency ids as the registry stores them: strings, trimmed, non-empty,
 * first occurrence kept. A malformed or absent value waits for nothing.
 */
export function normalizeDependsOn(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string") continue;
    const id = value.trim();
    if (id.length === 0 || ids.includes(id)) continue;
    ids.push(id);
  }
  return ids;
}
