/**
 * Worker registry for multi-agent orchestration.
 *
 * Admission, lifecycle, and result-location records for agent workers.
 * The parent registers a worker before spawning it, updates the handle as
 * pane/session facts arrive, and closes the entry with an outcome and gate
 * evidence. `checkWorker` computes a verdict from evidence (output file,
 * session growth, branch commits, result schema) — never from the worker's
 * own claim alone.
 *
 * Each row also carries its queue rank and the worker ids it waits for, so the
 * order workers may run in is read from the registry: `orderWorkerRows`
 * prints it, and a verdict says `blocked` while a dependency has not been
 * delivered. Both facts are the registry's own; no caller has to remember
 * which piece of work lands first.
 *
 * Registry file location: ~/.pi/agent/braid/projects/<sanitized-cwd>/workers.json
 * (per-CWD, beside locks.json, shared across all agents on the same project).
 *
 * A terminal completion is also judged for effect evidence — a deliverable
 * written during the run, a branch advance or recorded merge, or a gate that
 * exited 0. A completed close with none of the three is flagged, not refused:
 * the flag travels on the close result and the check verdict.
 *
 * Writes are atomic (temp file + rename) with mode 0600. Reads tolerate a
 * missing or corrupt file by returning an empty registry, like locks.ts.
 */

import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";
import {
  braidDir,
  getWorkersFilePath,
  lexicalProjectKeyForCwd,
  projectKeyForCwd,
  projectStoreFile,
  projectsDir,
  resolveProjectKey,
} from "../config/braid-paths.js";
import { getCloseGateWellFormedness } from "../config/braid-settings.js";
import type { CloseGateWellFormednessMode } from "../config/braid-settings.js";
import { createLogger } from "../core/logger.js";
import { getAllLocks, releaseLock } from "./locks.js";

const log = createLogger("orchestrator:workers");

// ── Types ──────────────────────────────────────────────────────────────────

export type WorkerStatus =
  | "admitted"
  | "working"
  | "merged"
  | "completed"
  | "error"
  | "stalled"
  | "false-done"
  | "closed";

/** Terminal outcomes accepted by closeWorker. */
export type WorkerOutcome = "completed" | "error" | "stalled" | "false-done" | "closed";

/**
 * What a gate row's exit is expected to be. A row expects to pass unless it
 * says otherwise; `fail` records a falsifier: a command that has to exit
 * non-zero for the evidence to mean anything, because a check never seen to
 * refuse has not been shown to check.
 */
export type GateRowExpectation = "pass" | "fail";

/** The expectations a row may declare, in the order they are read. */
export const GATE_ROW_EXPECTATIONS: readonly GateRowExpectation[] = ["pass", "fail"];

export interface WorkerGate {
  cmd: string;
  exit: number;
  at: string;
  /**
   * What the gate's population scan recorded, in the contract's shape
   * (`scanned <n> <unit> at <revision>`). Optional: a gate with no population
   * subject carries none, and a row recorded before the field existed stays
   * valid. Stored verbatim; the read that compares it against the repo lives
   * on the merge path.
   */
  stamp?: string;
  /**
   * What the row's exit was expected to be. Absent on a row that expects to
   * pass, which is every row recorded before the field existed: the default is
   * the old rule, so no stored row changes meaning.
   */
  expect?: GateRowExpectation;
}

/** One duplicate admission a live entry turned away, and the request it refused. */
export interface WorkerAdmissionRefusal {
  /** The request id whose admission this entry refused. */
  requestId: string;
  /** When the refusal was recorded. */
  at: string;
}

/**
 * Checkpoint fields a caller supplies. The registry stamps `at`, so a writer
 * cannot backdate a resume point.
 */
export interface WorkerCheckpointInput {
  /** Lifecycle phase the worker is in (e.g. "impl", "gates"). */
  phase: string;
  /** Last completed step within that phase (e.g. "commit", "typecheck"). */
  step: string;
}

export interface WorkerCheckpoint extends WorkerCheckpointInput {
  /** When the checkpoint was written. */
  at: string;
}

/**
 * Which side of the fleet performed a close. `seat` and `worker` are resolved
 * from evidence (the row's recorded session, the launch-time role marker);
 * `unknown` is what remains when a session cannot be matched to the row.
 */
export type WorkerCloserKind = "seat" | "worker" | "unknown";

/**
 * The closer a close recorded. The registry writes it, never the caller: the
 * handler resolves the evidence and `at` is the registry clock, so a closer
 * cannot name itself or backdate the record.
 */
export interface WorkerClosedBy {
  kind: WorkerCloserKind;
  /** Session file the closer ran in; null when the caller carried none. */
  session: string | null;
  /** When the close was accepted. */
  at: string;
  /** True when a worker-shaped caller used the seat override. */
  forced?: true;
}

/** What a close caller resolved about itself, before the registry writes. */
export interface WorkerCloseCaller {
  /** The caller's session file, when the handler could resolve one. */
  session: string | null;
  /** True when the process carries the launch-time worker role marker. */
  workerRole: boolean;
  /**
   * The caller's context exposed a session manager but no session identity.
   * A close from such a caller is refused: there is nothing to attribute it
   * to, and an unattributed terminal row is worse than a refused close.
   */
  unattributed?: boolean;
  /** The caller asked to close despite resolving as the row's worker. */
  forced?: boolean;
}

export interface WorkerEntry {
  workerId: string;
  spec: string;
  status: WorkerStatus;
  cwd: string;
  pane: string | null;
  workspace: string | null;
  workerSession: string | null;
  outputFile: string | null;
  branch: string | null;
  files: string[];
  /**
   * Queue rank: lower runs sooner. Null is unranked, which sorts after every
   * ranked row. Filled with null on a row admitted before the field existed.
   */
  priority: number | null;
  /**
   * Worker ids this row waits for, in declared order. Empty means it waits for
   * nothing. Fixed at admission: a dependency gained after the work started is
   * a second unit of work wearing the first one's id.
   */
  dependsOn: string[];
  spawnedAt: string;
  lastSeenAt: string | null;
  resultAt: string | null;
  /** Base tip this worker's work merges into; null until a merge lands. */
  mergeSha: string | null;
  /** When that merge landed. */
  mergedAt: string | null;
  closedAt: string | null;
  /**
   * Who closed the row, and in which session. Null on a row written before the
   * field existed; those rows are read, never rewritten.
   */
  closedBy: WorkerClosedBy | null;
  gates: WorkerGate[];
  /**
   * Duplicate admissions this row turned away while it was live: each records
   * the request id that was refused and when. Summed for the fleet's refusal
   * count, so the number is registry fact rather than an inference.
   */
  admissionRefusals: WorkerAdmissionRefusal[];
  /**
   * Exactly-once identity of the unit of work this entry admits, keyed by
   * `(workerId, step)` — see deriveRequestId. Null on a row admitted before
   * request ids existed, and no request ever matches such a row.
   */
  requestId: string | null;
  /**
   * Where the work stood when the entry was last written: the phase and the
   * last step completed in it. Null when the worker never recorded one, which
   * leaves the row with no resume point.
   */
  checkpoint: WorkerCheckpoint | null;
}

export interface WorkerRegistry {
  version: number;
  workers: Record<string, WorkerEntry>;
}

export interface RegisterWorkerInput {
  workerId: string;
  spec: string;
  cwd: string;
  files?: string[];
  branch?: string;
  outputFile?: string;
  /** Queue rank: lower runs sooner; null or absent is unranked. */
  priority?: number | null;
  /**
   * Worker ids this row waits for. Refused when an id is unknown, is this
   * row's own id, or would close a dependency loop.
   */
  dependsOn?: string[];
  /**
   * Worker handle, when the caller already has it at admission time. Absent
   * stays null: a handle is never invented, and a pane is a place to look, not
   * evidence that anything runs there.
   */
  pane?: string;
  /** Path to the worker's session .jsonl; the only liveness evidence the
   * registry holds, read as file mtime by evaluateWorker. */
  workerSession?: string;
  /**
   * Exactly-once request id for this submission. Defaults to the derived
   * `(workerId, step)` key for step 1, so a retried admission of the same work
   * resolves to the same request and reuses the entry it already admitted.
   */
  requestId?: string;
}

export interface RegisterWorkerResult {
  ok: boolean;
  entry?: WorkerEntry;
  reason?: string;
  /** True when a live entry already admitted this request and was reused. */
  reused?: boolean;
  /** Machine-readable reason when the admission itself was refused. */
  refusedBy?: DependencyRefusalReason;
  /** The dependency id the refusal names. */
  offendingId?: string;
}

export interface UpdateWorkerPatch {
  pane?: string;
  workspace?: string;
  workerSession?: string;
  outputFile?: string;
  branch?: string;
  files?: string[];
  status?: WorkerStatus;
  /** Queue rank to set; null clears it back to unranked. */
  priority?: number | null;
  /** Resume point to record; stamped with the write time. */
  checkpoint?: WorkerCheckpointInput;
}

export interface WorkerCheckOptions {
  /** herdr lifecycle state (idle|working|blocked|done|unknown), passed by the parent. */
  liveStatus?: string;
  /** Git repo root used for the branch-ahead count. */
  cwd?: string;
  /**
   * Branch recorded on this worker's lock rows. Used only when the entry has
   * no branch of its own (`entry.branch ?? fallbackBranch`); when omitted,
   * checkWorker reads the project lock table itself.
   */
  fallbackBranch?: string;
  /** Clock override for tests; defaults to Date.now(). */
  now?: number;
  /** Frozen-session threshold in seconds; defaults to 600. */
  stalledAfterSec?: number;
  /**
   * The registry the entry belongs to, which is what its dependencies are
   * resolved against. checkWorker always supplies it; a caller that omits it
   * leaves dependency satisfaction unread, so no row is reported blocked.
   */
  registry?: WorkerRegistry;
  /**
   * Root of the session corpus. Supplied only when the caller wants a closed
   * row that predates the closer stamp read for its closing session; without
   * it a legacy row reports an unknown closer and no session is read.
   */
  sessionsDir?: string;
}

export interface WorkerCheckResult {
  workerId: string;
  status: WorkerVerdictStatus;
  /** The row's own stored status, beside the verdict — never replaced by it. */
  storedStatus: WorkerStatus;
  /** Dependency ids nothing has satisfied yet; empty when the row may run. */
  blockedBy: string[];
  reason: string;
  outputFile: string | null;
  outputExists: boolean;
  outputAgeSec: number | null;
  sessionGrowthAgeSec: number | null;
  branchAhead: number | null;
  schemaValid: boolean;
  /**
   * How many assistant messages back from the newest the result block was
   * found (0 = the last assistant message), or null when none was valid
   * within the scan window. Lets a parent tell a terminal block from a
   * near-terminal one.
   */
  resultSchemaMessageOffset: number | null;
  /** Request id the entry was admitted under, when it recorded one. */
  requestId: string | null;
  /** Resume point the entry carries, when it has one. */
  checkpoint: WorkerCheckpoint | null;
  gateSummary: string;
  /**
   * Effect evidence for a terminal completion, or null when the row is not
   * one (unclosed, or closed with a non-completed outcome). `none` true is
   * the no-effect-evidence flag: the close recorded a completion while the
   * row shows none of the three evidence kinds.
   */
  effectEvidence: WorkerEffectEvidence | null;
  /**
   * Who closed the row: the stamped closer, or — for a row closed before the
   * stamp existed — the closer read from the closing session when a sessions
   * root was supplied. Null while the row is open, and on a legacy row whose
   * closing call could not be found.
   */
  closer: WorkerClosedBy | null;
}

/**
 * Why a dependency edge was refused at admission: the id is not in the registry,
 * the row names itself, or the edge would close a loop.
 */
export type DependencyRefusalReason = "unknown-dependency" | "self-dependency" | "dependency-cycle";

/** One refused dependency edge, as the admission reports it. */
export interface DependencyRefusal {
  reason: DependencyRefusalReason;
  /** The offending id: the unknown one, the row's own, or where a loop starts. */
  id: string;
  /**
   * The loop from the admitted row back to itself, e.g. `[a, b, a]`; empty
   * when the refusal names no loop.
   */
  path: string[];
  /** The refusal in one sentence, prefixed with its reason token. */
  message: string;
}

/** One listing row: the entry, and the dependency ids still blocking it. */
export interface WorkerOrderRow {
  entry: WorkerEntry;
  blockedBy: string[];
}

/**
 * A status the registry reports. `resumable`, `blocked` and
 * `closed-unverified` are derived, never stored: `resumable` says the entry is
 * mid-flight with a checkpoint to resume from, `blocked` that a dependency has
 * not been delivered, and `closed-unverified` that the close is on record
 * without the evidence a seat's close carries. All three are statements about
 * evidence rather than lifecycle states a caller sets, so no stored row carries
 * one and the on-disk status set is unchanged.
 */
export type WorkerVerdictStatus = WorkerStatus | "resumable" | "blocked" | "closed-unverified";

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
const TERMINAL_STATUS_OWNER: Record<string, string> = {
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

const DEFAULT_STALLED_AFTER_SEC = 600;

/**
 * How many assistant messages back from the newest a result block may sit.
 * A worker that emits its validated block and then one closing prose line is
 * still terminal; a parent must be able to tell that block from a progress
 * note, so the offset is recorded in the verdict.
 */
const RESULT_SCHEMA_MAX_MESSAGES_BACK = 3;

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

// ── Registry I/O ───────────────────────────────────────────────────────────

function emptyRegistry(): WorkerRegistry {
  return { version: WORKER_REGISTRY_VERSION, workers: {} };
}

/**
 * Fill in what a row written before these fields existed lacks. The read path
 * writes nothing back: an entry with no request id or checkpoint reports null
 * for both and keeps every other fact it has, so reading a legacy registry
 * migrates nothing.
 */
function normalizeEntry(raw: WorkerEntry): WorkerEntry {
  const requestId =
    typeof raw.requestId === "string" && raw.requestId.length > 0 ? raw.requestId : null;
  return {
    ...raw,
    requestId,
    checkpoint: isCheckpoint(raw.checkpoint) ? raw.checkpoint : null,
    closedBy: normalizeClosedBy(raw.closedBy),
    admissionRefusals: Array.isArray(raw.admissionRefusals) ? raw.admissionRefusals : [],
    // A row admitted before the queue facts existed is unranked and waits for
    // nothing, which is exactly what the absent fields mean.
    priority:
      typeof raw.priority === "number" && Number.isFinite(raw.priority) ? raw.priority : null,
    dependsOn: normalizeDependsOn(raw.dependsOn),
  };
}

/** Validate a recorded closer; a row written before the field existed has null. */
function normalizeClosedBy(raw: unknown): WorkerClosedBy | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as { kind?: unknown; session?: unknown; at?: unknown; forced?: unknown };
  if (value.kind !== "seat" && value.kind !== "worker" && value.kind !== "unknown") return null;
  if (typeof value.at !== "string") return null;
  return {
    kind: value.kind,
    session: typeof value.session === "string" ? value.session : null,
    at: value.at,
    ...(value.forced === true ? { forced: true as const } : {}),
  };
}

function isCheckpoint(raw: unknown): raw is WorkerCheckpoint {
  if (!raw || typeof raw !== "object") return false;
  const value = raw as { phase?: unknown; step?: unknown; at?: unknown };
  return (
    typeof value.phase === "string" &&
    value.phase.length > 0 &&
    typeof value.step === "string" &&
    value.step.length > 0 &&
    typeof value.at === "string"
  );
}

function loadRegistryFile(file: string): WorkerRegistry {
  try {
    if (!existsSync(file)) return emptyRegistry();
    const raw = readFileSync(file, "utf-8").trim();
    if (!raw) return emptyRegistry();
    const parsed = JSON.parse(raw) as WorkerRegistry;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !parsed.workers ||
      typeof parsed.workers !== "object"
    ) {
      return emptyRegistry();
    }
    const workers: Record<string, WorkerEntry> = {};
    for (const [id, entry] of Object.entries(parsed.workers)) {
      if (entry && typeof entry === "object") workers[id] = normalizeEntry(entry);
    }
    return {
      version: typeof parsed.version === "number" ? parsed.version : WORKER_REGISTRY_VERSION,
      workers,
    };
  } catch {
    return emptyRegistry();
  }
}

/** Warned once per process about a registry key that could not be canonicalized. */
let _warnedUnresolvedRegistryKey = false;

/**
 * The path a registry key is resolved from: the real path when it resolves,
 * else the lexical one, stated once. A key written under the lexical spelling
 * is a second store for one directory, so the fallback is never silent.
 */
function registryCwd(cwd: string): string {
  const resolved = resolveProjectKey(cwd);
  if (!resolved.canonical && !_warnedUnresolvedRegistryKey) {
    _warnedUnresolvedRegistryKey = true;
    log.warn(
      `worker registry key: ${resolved.cwd} does not resolve on disk; keying on its lexical ` +
        "path, which the directory's real path will not share once it exists",
    );
  }
  return resolved.cwd;
}

/** One registry file a project read touched, with the rows it holds. */
interface ProjectRegistryFile {
  file: string;
  registry: WorkerRegistry;
  /** True for the canonical key's file; false for a legacy spelling. */
  canonical: boolean;
}

/**
 * Every registry file one project may hold rows in, canonical key first.
 *
 * A row written while the directory was not on disk sits under the lexical
 * spelling, while the same directory now resolves to another key. Reads see
 * both files; writes go back to the file a row was read from, so an old row
 * keeps its key and is never copied into a second file.
 */
function projectRegistryFiles(cwd: string): ProjectRegistryFile[] {
  const canonicalFile = getWorkersFilePath(registryCwd(cwd));
  const files: ProjectRegistryFile[] = [
    { file: canonicalFile, registry: loadRegistryFile(canonicalFile), canonical: true },
  ];
  const legacyFile = projectStoreFile(lexicalProjectKeyForCwd(cwd), "workers.json");
  if (legacyFile !== canonicalFile) {
    files.push({ file: legacyFile, registry: loadRegistryFile(legacyFile), canonical: false });
  }
  return files;
}

/** Every file's rows in one registry, the canonical spelling winning a duplicated id. */
function mergedRegistry(files: ProjectRegistryFile[]): WorkerRegistry {
  const workers: Record<string, WorkerEntry> = {};
  // Legacy files are assigned first so the canonical file overwrites them.
  for (let i = files.length - 1; i >= 0; i--) Object.assign(workers, files[i].registry.workers);
  return { version: WORKER_REGISTRY_VERSION, workers };
}

/** Read the registry for a project cwd (defaults to process.cwd()). */
export function readWorkers(cwd?: string): WorkerRegistry {
  if (cwd === undefined) return loadRegistryFile(getWorkersFilePath());
  return mergedRegistry(projectRegistryFiles(cwd));
}

/**
 * Persist a registry file atomically: temp file in the same directory, then
 * rename. Writes fail loudly (unlike lock writes) — a registry that
 * silently drops admissions is worse than a visible error.
 */
function writeRegistryAt(registry: WorkerRegistry, file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmp, JSON.stringify(registry, null, 2), { encoding: "utf-8", mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } finally {
    if (existsSync(tmp)) rmSync(tmp, { force: true });
  }
}

/** Persist the registry for a project cwd (defaults to process.cwd()). */
export function writeWorkers(registry: WorkerRegistry, cwd?: string): void {
  writeRegistryAt(registry, getWorkersFilePath(cwd === undefined ? undefined : registryCwd(cwd)));
}

// ── Worker lookup ──────────────────────────────────────────────────────────

/** A located row: the file holding it, and a cwd for the lock table reads. */
interface LocatedWorker {
  /** The rows of the one registry file the entry was read from. */
  registry: WorkerRegistry;
  /** That file: every write goes back here, never beside it. */
  file: string;
  /** A cwd whose project key is that file's, so locks resolve to the same store. */
  key: string;
}

/**
 * A cwd that maps to the registry file's own project key, from the candidates
 * a caller has (its own cwd, the row's recorded cwd). Falls back to the caller's
 * own answer when no candidate maps: the lock table is then read at the
 * spelling that answered the lookup, which is the best a caller can do.
 */
function cwdMatching(
  file: string,
  candidates: Array<string | undefined>,
  fallback: string,
): string {
  const key = basename(dirname(file));
  for (const candidate of candidates) {
    if (candidate && projectKeyForCwd(candidate) === key) return candidate;
  }
  return fallback;
}

/**
 * Locate a worker entry. With an explicit cwd the lookup is scoped to that
 * project. Without one, the process cwd is tried first, then every project
 * registry under ~/.pi/agent/braid/projects — the parent often runs in its
 * own workspace while the worker's registry lives under the target repo.
 *
 * An explicit cwd must name an existing directory. A key resolved from a path
 * that is not there is the lexical spelling of a store the directory will not
 * resolve to, so an id-addressed action would read - and close - a different
 * registry while reporting the one it was asked about. It is refused, naming
 * the path.
 *
 * The row is looked for under both spellings of the project key, and the
 * registry returned is the file the row was read from: a close writes the row
 * it found, not a copy under the caller's spelling.
 */
function locateWorker(workerId: string, cwd?: string): LocatedWorker | null {
  if (cwd !== undefined && !isDirectory(cwd)) {
    throw new Error(
      `worker registry: cwd ${cwd} is not an existing directory; refusing to resolve a ` +
        "registry for it (a key derived from it would name a different store than the directory's)",
    );
  }
  const requested = cwd ?? process.cwd();
  const files = projectRegistryFiles(requested);
  for (const candidate of files) {
    const entry = candidate.registry.workers[workerId];
    if (entry) {
      return {
        registry: candidate.registry,
        file: candidate.file,
        key: cwdMatching(candidate.file, [cwd, entry.cwd], requested),
      };
    }
  }

  // A miss in the caller's own project is not proof the worker is unknown. A
  // project can be named differently by different callers while being one
  // directory, and an id-addressed action (check/update/close) that answered
  // "unknown" for a live row would leave it stranded. Walk every project
  // registry first; the caller's own key still wins when it has the row.
  const projectsRoot = projectsDir();
  try {
    for (const dirent of readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      const file = join(projectsRoot, dirent.name, "workers.json");
      if (files.some((candidate) => candidate.file === file)) continue;
      const other = loadRegistryFile(file);
      const entry = other.workers[workerId];
      if (entry)
        return { registry: other, file, key: cwdMatching(file, [cwd, entry.cwd], entry.cwd) };
    }
  } catch {
    /* no projects dir yet */
  }
  return null;
}

/** One project registry, as the fleet read found it. */
export interface FleetRegistryGroup {
  /** The project the group is labelled with: the cwd its rows record, else its key. */
  project: string;
  /** The registry directory under the braid projects root (the registry's identity). */
  key: string;
  /** True for the caller's own project. */
  ownProject: boolean;
  registry: WorkerRegistry;
}

/** One row of the fleet: the entry and the project registry holding it. */
export interface FleetWorkerRow {
  /** The project label the row prints under. */
  project: string;
  /** The registry directory holding the row. */
  key: string;
  ownProject: boolean;
  entry: WorkerEntry;
}

export interface FleetRegistry {
  /** The caller's own registry key, which is read first. */
  ownKey: string;
  /** Every registry that holds at least one row, the caller's own first. */
  groups: FleetRegistryGroup[];
  /** Every row in every group, duplicates included: the population as it stands. */
  all: FleetWorkerRow[];
  /** Rows to print: one per worker id, the caller's own row winning a duplicate. */
  rows: FleetWorkerRow[];
  /** Printed rows as a single registry, for callers that summarize them. */
  registry: WorkerRegistry;
  /** Ids held by more than one registry, with every registry that holds one. */
  collisions: Array<{ workerId: string; projects: string[] }>;
}

/** The label a group prints: the cwd its rows record, else its registry key. */
function projectLabel(registry: WorkerRegistry, fallback: string): string {
  for (const entry of Object.values(registry.workers)) {
    if (typeof entry.cwd === "string" && entry.cwd.length > 0) return entry.cwd;
  }
  return fallback;
}

/**
 * Read every project registry the way `locateWorker` finds one, so a listing
 * can show the workers the caller's own registry does not hold. The caller's
 * registry is read first and wins a duplicate id: an id-addressed action
 * resolves that row first, so the listing prints the row the action would act
 * on. A duplicate is not dropped silently, though: it comes back in
 * `collisions`, and it stays in `all` so a reader can still find the row a
 * collision hid.
 *
 * Read-only. No registry is created, repaired or written, and a machine with no
 * projects root reads as the caller's own registry alone. Groups are ordered by
 * registry directory name so two runs print the same listing.
 */
export function readFleetWorkers(cwd?: string): FleetRegistry {
  const ownKey = cwd ?? process.cwd();
  const ownFile = getWorkersFilePath(ownKey);
  const roots: Array<{ key: string; registry: WorkerRegistry; ownProject: boolean }> = [
    { key: basename(dirname(ownFile)), registry: loadRegistryFile(ownFile), ownProject: true },
  ];

  let names: string[] = [];
  try {
    names = readdirSync(projectsDir(), { withFileTypes: true })
      .filter((dirent) => dirent.isDirectory())
      .map((dirent) => dirent.name)
      .sort();
  } catch {
    /* no projects root yet: the caller's own registry is the whole fleet */
  }
  for (const name of names) {
    const file = join(projectsDir(), name, "workers.json");
    if (file === ownFile || !existsSync(file)) continue;
    roots.push({ key: name, registry: loadRegistryFile(file), ownProject: false });
  }

  const groups: FleetRegistryGroup[] = [];
  const all: FleetWorkerRow[] = [];
  const rows: FleetWorkerRow[] = [];
  const heldBy = new Map<string, string[]>();
  const registry: WorkerRegistry = { version: WORKER_REGISTRY_VERSION, workers: {} };
  for (const root of roots) {
    const project = projectLabel(root.registry, root.key);
    const entries = Object.values(root.registry.workers);
    if (entries.length === 0) continue;
    groups.push({ project, key: root.key, ownProject: root.ownProject, registry: root.registry });
    for (const entry of entries) {
      const row: FleetWorkerRow = { project, key: root.key, ownProject: root.ownProject, entry };
      all.push(row);
      const projects = heldBy.get(entry.workerId);
      if (projects) {
        projects.push(project);
        continue;
      }
      heldBy.set(entry.workerId, [project]);
      rows.push(row);
      registry.workers[entry.workerId] = entry;
    }
  }

  return {
    ownKey,
    groups,
    all,
    rows,
    registry,
    collisions: [...heldBy]
      .filter(([, projects]) => projects.length > 1)
      .map(([workerId, projects]) => ({ workerId, projects })),
  };
}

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
function appendAdmissionRefusal(entry: WorkerEntry, requestId: string): void {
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
  const entry = located.registry.workers[workerId];
  if (entry.closedAt) return false;
  appendAdmissionRefusal(entry, requestId);
  writeRegistryAt(located.registry, located.file);
  return true;
}

// ── Queue facts: priority and dependencies ─────────────────────────────────
// The registry owns the ids, so it owns what a wait means. A dependency is
// satisfied by `merged` or `completed` and by nothing else: a worker that
// failed, stalled or was closed without delivering did not produce the thing
// the next one waits for. Edges are decided at admission, where an unknown id,
// a self-edge or a loop is refused before anything is written; satisfaction is
// read at every check, because the answer changes as the rows it names move.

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

/** Statuses that satisfy a dependency edge; a failed worker delivered nothing. */
export const WORKER_SATISFYING_STATUSES: readonly WorkerStatus[] = ["merged", "completed"];

/** Look a row up by id, without reading the prototype chain as a registry row. */
function knownWorker(registry: WorkerRegistry, workerId: string): WorkerEntry | undefined {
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
      writeRegistryAt(holder.registry, holder.file);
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
  writeRegistryAt(target.registry, target.file);
  return { ok: true, entry };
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
  const entry = located.registry.workers[workerId];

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

  writeRegistryAt(located.registry, located.file);
  return entry;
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
  const entry = located.registry.workers[workerId];

  const nowIso = new Date().toISOString();
  // A closed row keeps its terminal status: the merge is recorded on it, but
  // the outcome of the close stands.
  if (!entry.closedAt) entry.status = "merged";
  entry.mergeSha = info.mergeSha;
  entry.mergedAt = nowIso;
  entry.lastSeenAt = nowIso;
  if (!entry.resultAt) entry.resultAt = nowIso;

  writeRegistryAt(located.registry, located.file);
  return entry;
}

/**
 * Refuse close-time gate evidence that cannot describe a real run: a
 * completed close with nothing recorded, a non-array value, or an entry whose
 * `cmd` is not a non-empty string or whose `exit` is not a number. Throws on
 * the first violation, before the caller writes anything.
 */
function assertGateEvidence(
  workerId: string,
  outcome: WorkerOutcome,
  gates:
    | Array<{ cmd: string; exit: number; stamp?: string; expect?: GateRowExpectation }>
    | undefined,
): void {
  if (gates !== undefined && !Array.isArray(gates)) {
    throw new Error(
      `closeWorker: gates must be an array of { cmd, exit } entries (worker ${workerId})`,
    );
  }
  if (outcome === "completed" && (!gates || gates.length === 0)) {
    throw new Error(
      `closeWorker: a completed close requires non-empty gate evidence (worker ${workerId})`,
    );
  }
  if (!gates) return;
  for (let i = 0; i < gates.length; i++) {
    const gate: unknown = gates[i];
    if (!gate || typeof gate !== "object" || Array.isArray(gate)) {
      throw new Error(
        `closeWorker: gates[${i}] must be an object carrying cmd and exit (worker ${workerId})`,
      );
    }
    const {
      cmd,
      exit,
      stamp,
      expect: expected,
    } = gate as {
      cmd?: unknown;
      exit?: unknown;
      stamp?: unknown;
      expect?: unknown;
    };
    if (typeof cmd !== "string" || cmd.trim() === "") {
      throw new Error(
        `closeWorker: gates[${i}].cmd must be a non-empty string (worker ${workerId})`,
      );
    }
    if (typeof exit !== "number" || !Number.isFinite(exit)) {
      throw new Error(`closeWorker: gates[${i}].exit must be a number (worker ${workerId})`);
    }
    // Only the field's type is decided here: whether a stamp is the contract's
    // shape, or is missing from a gate that scanned a population, is the
    // readers' business (the result validator warns; the merge path compares).
    // A non-string stamp cannot be read by either, so it is a shape refusal.
    if (stamp !== undefined && typeof stamp !== "string") {
      throw new Error(`closeWorker: gates[${i}].stamp must be a string (worker ${workerId})`);
    }
    // The expectation is read by the (d) predicate and printed by the close
    // report. A value neither reader can classify is a shape refusal, for the
    // same reason an unreadable stamp is: it would silently fall back to
    // `pass` and record a falsifier as a gate that failed.
    if (expected !== undefined && parseGateRowExpectation(expected) === null) {
      throw new Error(
        `closeWorker: gates[${i}].expect must be "${GATE_ROW_EXPECTATIONS.join('" or "')}" ` +
          `(worker ${workerId})`,
      );
    }
  }
}

// ── Gate-row well-formedness (the close path) ──────────────────────────────
// Four string predicates over each recorded row, none of which reads what the
// command does and none of which re-runs it: (a) the cmd parses under
// `sh -n`; (b) after leading `VAR=x` assignments are stripped, the first token
// resolves to an executable, looked up in the directory the command ran in and
// not in this process's own; (c) the field is the command alone, with no
// top-level decoration by which the recorded exit would belong to another
// command; (d) under a completed close the exit is the one the row declared it
// would produce - zero for a row that expects to pass, non-zero for a row that
// declares itself a falsifier. A failing row is logged, and in enforce mode
// refused; shadow mode is the shipped default. Replay stays the sampler's
// sampled job: nothing here executes a cmd, `sh -n` parses only and
// `command -v` only looks a token up.

/** Predicate letters, in the order the four are evaluated. */
export type GateRowPredicate = "a" | "b" | "c" | "d" | "e";

export interface GateRowViolation {
  predicate: GateRowPredicate;
  detail: string;
}

/** The expectation a raw field declares, or null when it is absent or unreadable. */
export function parseGateRowExpectation(raw: unknown): GateRowExpectation | null {
  return raw === "pass" || raw === "fail" ? raw : null;
}

/**
 * The expectation a recorded row declares, defaulting to `pass`: an absent or
 * unreadable field leaves the row under the old rule rather than inventing one.
 */
export function gateRowExpectation(row: { expect?: unknown }): GateRowExpectation {
  return parseGateRowExpectation(row.expect) ?? "pass";
}

/** True when the row's exit met the expectation the row declares. */
export function gateRowExpectationMet(row: { exit: number; expect?: unknown }): boolean {
  return gateRowExpectation(row) === "fail" ? row.exit !== 0 : row.exit === 0;
}

/** One leading `VAR=value` assignment, quoted value or not. */
const ENV_ASSIGNMENT_RE = /^\s*[A-Za-z_][A-Za-z0-9_]*=(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s]*)(?=\s|$)/;

/**
 * Strip leading env assignments one at a time. A single-assignment regex
 * applied in a loop, rather than one repeated group: the repeated form
 * backtracks over the whole field when it fails to match, and this runs before
 * any row is judged, on a field a caller controls.
 */
function stripLeadingEnvAssignments(cmd: string): string {
  let rest = cmd;
  for (;;) {
    const match = rest.match(ENV_ASSIGNMENT_RE);
    if (!match) return rest;
    rest = rest.slice(match[0].length);
  }
}

/** The first whitespace-delimited token after leading env assignments, or null. */
export function firstCommandToken(cmd: string): string | null {
  const rest = stripLeadingEnvAssignments(cmd).trimStart();
  const token = rest.split(/\s+/, 1)[0];
  return token.length > 0 ? token : null;
}

/** One `sh` look-up outcome: ok, row-fail with the shell's own line, or no shell. */
type ShellCheck = { ok: true } | { ok: false; detail: string } | { unavailable: true };

function runShell(args: string[], cwd?: string): ShellCheck {
  try {
    execFileSync("sh", args, {
      stdio: ["ignore", "ignore", "pipe"],
      encoding: "utf8",
      timeout: 5000,
      ...(cwd === undefined ? {} : { cwd }),
    });
    return { ok: true };
  } catch (error) {
    const e = error as { code?: unknown; status?: unknown; stderr?: unknown };
    if (e.code === "ENOENT") return { unavailable: true };
    if (e.code === "ERR_INVALID_ARG_VALUE") {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, detail: `sh rejected the field (${message})` };
    }
    if (e.status == null) return { unavailable: true };
    const stderr = typeof e.stderr === "string" ? e.stderr : "";
    const line = stderr
      .split("\n")
      .map((candidate) => candidate.trim())
      .find((candidate) => candidate.length > 0);
    return { ok: false, detail: line ?? `sh exited ${String(e.status)}` };
  }
}

/**
 * The (c) instrument: a top-level decoration that makes the field more than
 * the command, so the recorded exit cannot be attributed to what the field
 * names: an unquoted `;` or newline (whatever follows owns the exit), a
 * background `&` (the shell owns it), or a word-starting `#` (the field
 * carries a comment). Quotes, command substitutions and redirections are
 * shell syntax rather than decorations and are skipped, so `2>&1 | tail`,
 * `cd x && npm run ci:check` and a quoted `';'` stay accepted. Returns the
 * decoration found, or null when the field carries none.
 */
export function findTopLevelDecoration(cmd: string): string | null {
  type Frame = "top" | "subst";
  type Quote = "single" | "double" | "backtick";
  const frames: Frame[] = ["top"];
  let quote: Quote | null = null;
  let wordStart = true;

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    const next = cmd[i + 1];

    if (quote === "single") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === "backtick") {
      if (ch === "\\") i++;
      else if (ch === "`") quote = null;
      continue;
    }
    if (quote === "double") {
      if (ch === "\\") i++;
      else if (ch === '"') quote = null;
      else if (ch === "$" && next === "(") {
        frames.push("subst");
        i++;
      } else if (ch === "`") quote = "backtick";
      continue;
    }

    // Unquoted: at the top level, or inside a command substitution.
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "'") {
      quote = "single";
      wordStart = false;
      continue;
    }
    if (ch === '"') {
      quote = "double";
      wordStart = false;
      continue;
    }
    if (ch === "`") {
      quote = "backtick";
      wordStart = false;
      continue;
    }
    if (ch === "$" && next === "(") {
      frames.push("subst");
      i++;
      wordStart = false;
      continue;
    }

    if (frames[frames.length - 1] === "subst") {
      if (ch === "(") frames.push("subst");
      else if (ch === ")") frames.pop();
      continue;
    }

    if (ch === ";") return ";";
    if (ch === "\n") return "newline";
    if (ch === "#" && wordStart) return "comment";
    if (ch === "&") {
      const previous = cmd[i - 1];
      const andAnd = next === "&";
      const redirection = previous === ">" || previous === "<" || next === ">";
      if (!andAnd && !redirection) return "&";
      if (andAnd) i++;
      wordStart = false;
      continue;
    }
    wordStart = ch === " " || ch === "\t";
  }
  return null;
}

/** What a row says about where it ran and what its exit was meant to be. */
export interface GateRowReadOptions {
  /** The expectation the row declared; `pass` when absent. */
  expect?: GateRowExpectation;
  /**
   * The directory the command ran in, so the first token is looked up where
   * the command ran and not in this process's directory. A directory that no
   * longer exists resolves nothing: the look-up falls back to this process's
   * directory, and the message still names the row's own.
   */
  cwd?: string;
}

/**
 * Run the four predicates over one recorded row and return the first
 * violation, or null when the row is well formed. (a)/(b) need `sh`; when the
 * shell cannot be spawned they are left unjudged (the string-only (c) and (d)
 * still run), so a missing instrument cannot fail every row.
 */
export function findGateRowViolation(
  cmd: string,
  exit: number,
  outcome: WorkerOutcome,
  opts: GateRowReadOptions = {},
): GateRowViolation | null {
  const parse = runShell(["-n", "-c", cmd]);
  if ("ok" in parse && !parse.ok) {
    return { predicate: "a", detail: `does not parse under sh -n (${parse.detail})` };
  }
  if ("ok" in parse) {
    const token = firstCommandToken(cmd);
    if (token === null) {
      return { predicate: "b", detail: "no command token after the env prefixes" };
    }
    const resolved = runShell(
      ["-c", 'command -v "$1" >/dev/null 2>&1', "sh", token],
      isDirectory(opts.cwd) ? opts.cwd : undefined,
    );
    if ("ok" in resolved && !resolved.ok) {
      const where = typeof opts.cwd === "string" ? ` in ${opts.cwd}` : "";
      return {
        predicate: "b",
        detail: `first token "${token}" does not resolve to an executable${where}`,
      };
    }
  }
  const decoration = findTopLevelDecoration(cmd);
  if (decoration !== null) {
    return {
      predicate: "c",
      detail: `top-level ${decoration}: not the command alone`,
    };
  }
  if (outcome === "completed" && gateRowExpectation({ expect: opts.expect }) === "fail") {
    // A falsifier is recorded for the exit it produced. One that exits 0 proves
    // nothing about the check it was meant to redden, so that is the violation:
    // the register would otherwise say a control was planted and leave no way
    // to see that it never went red.
    if (exit === 0) {
      return {
        predicate: "d",
        detail:
          "exit 0 recorded under a row expected to fail: a falsifier that passes proves nothing",
      };
    }
  } else if (outcome === "completed" && exit !== 0) {
    return { predicate: "d", detail: `exit ${exit} recorded under a completed outcome` };
  }
  // (e) A row that names a session file is a receipt for a command someone can
  // re-run. A path that does not exist cannot be re-run at all, and a hand-typed
  // near-copy of a real name reads exactly like the real thing: three closes in
  // one day recorded a session path that had never existed, and nothing but the
  // reader noticed. Only `.jsonl` references are read, because that is what a
  // recorded check names; outputs a step writes are not references and are not
  // judged.
  const missing = missingSessionPathIn(cmd);
  if (missing !== null) {
    return {
      predicate: "e",
      detail: `refers to a session file that does not exist: ${missing}`,
    };
  }
  return null;
}

/** True when the path is an existing directory. */
function isDirectory(path: string | undefined): path is string {
  if (typeof path !== "string" || path === "") return false;
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Absolute-ish `.jsonl` references in a row that are not on disk. */
function missingSessionPathIn(cmd: string): string | null {
  for (const raw of cmd.split(/\s+/u)) {
    const token = raw.replace(/^["']|["',;)]+$/gu, "");
    if (!token.endsWith(".jsonl")) continue;
    if (!token.includes("/")) continue;
    if (!existsSync(token)) return token;
  }
  return null;
}

/** Where close-gate refusals land: one JSONL line per failing row. */
export function closeGateRefusalLogPath(): string {
  return join(braidDir(), "orchestrator", "close-gate-refusals.jsonl");
}

export interface CloseGateRefusalRecord {
  at: string;
  workerId: string;
  /** Zero-based index into the close's gate evidence rows. */
  row: number;
  predicate: GateRowPredicate;
  cmd: string;
  mode: CloseGateWellFormednessMode;
  outcome: WorkerOutcome;
  detail: string;
}

/** Warned once per process about an unwritable refusal log. */
let _warnedRefusalLogFailure = false;

/**
 * Append one refusal line. Never throws: a failed append warns once and
 * leaves the close's own behavior untouched, so an unwritable braid root
 * cannot refuse a close that shadow mode would have accepted.
 */
export function logCloseGateRefusal(record: CloseGateRefusalRecord): void {
  try {
    const file = closeGateRefusalLogPath();
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    if (_warnedRefusalLogFailure) return;
    _warnedRefusalLogFailure = true;
    const message = error instanceof Error ? error.message : String(error);
    log.warn(`close-gate refusal log not writable; refusals continue unlogged: ${message}`);
  }
}

// ── Production writes (the close-side preflight read) ─────────────────────
// A command that creates or mutates state visible outside the repo is a
// production write, and a close that records one may not pass without a
// preflight row: the credential's identity, the target registry or endpoint,
// and a dry-run result, recorded as named pieces. The class is not this
// module's knowledge; the seat that owns the vendor verbs publishes the table
// as data (production-writes.json under the braid home's orchestrator
// directory), and this reader is only the mechanism: member patterns decide
// what is a write, piece patterns decide what the close recorded about it, and
// the missing pieces are named from the data. A missing or unreadable data file
// leaves the class empty and refuses nothing, deliberately: a false refusal is
// the failure this read exists to avoid. Read-only verbs stay safe through the
// member patterns themselves (the seat's whitelist pins them), and a field
// carrying a write beside reads is still a write, because the members match the
// write verbs only.

/** One named pattern in the production-write table, as the seat publishes it. */
export interface ProductionWriteRule {
  id: string;
  label: string;
  pattern: string;
  /** Seat-side metadata (its guard prints this default); unread here. */
  registry?: string;
}

/** The seat-owned table: what is a write, and what a preflight records. */
export interface ProductionWriteClass {
  members: ProductionWriteRule[];
  pieces: ProductionWriteRule[];
}

/** One write row and what the close recorded for it. */
export interface ProductionWriteRowRead {
  row: number;
  cmd: string;
  member: string;
  /** Indices of the rows carrying at least one preflight piece. */
  preflightRows: number[];
  /** Piece ids no row in the close carries. */
  missingPieces: string[];
}

export interface ProductionWriteRead {
  rows: ProductionWriteRowRead[];
  /** The write rows still missing at least one piece; the first one refuses. */
  unsatisfied: ProductionWriteRowRead[];
}

/** Where the seat publishes the production-write class it owns. */
export function productionWriteClassPath(): string {
  return join(braidDir(), "orchestrator", "production-writes.json");
}

/** Warned once per process about an unreadable class file. */
let _warnedProductionWriteClass = false;

function warnProductionWriteClass(detail: string): void {
  if (_warnedProductionWriteClass) return;
  _warnedProductionWriteClass = true;
  log.warn(
    `production-write class not read (${detail}); closes are not refused for recorded writes`,
  );
}

/**
 * Read one array of rules out of the class table, keeping only entries a reader
 * can use: a non-empty id, a non-empty pattern that compiles, and a label
 * (falling back to the id). Junk entries are dropped rather than thrown: the
 * file is seat-edited data, and an unusable one must fail open.
 */
function readRuleList(raw: unknown): ProductionWriteRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: ProductionWriteRule[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const { id, label, pattern, registry } = entry as {
      id?: unknown;
      label?: unknown;
      pattern?: unknown;
      registry?: unknown;
    };
    if (typeof id !== "string" || id.trim() === "") continue;
    if (typeof pattern !== "string" || pattern === "") continue;
    try {
      new RegExp(pattern);
    } catch {
      continue;
    }
    rules.push({
      id,
      label: typeof label === "string" && label !== "" ? label : id,
      pattern,
      ...(typeof registry === "string" ? { registry } : {}),
    });
  }
  return rules;
}

/**
 * Load the class table the seat owns. Never throws: a braid home that cannot be
 * resolved, a missing file, an unreadable file and a malformed one all yield an
 * empty class, which refuses nothing.
 */
export function readProductionWriteClass(file?: string): ProductionWriteClass {
  const empty: ProductionWriteClass = { members: [], pieces: [] };
  let path: string;
  try {
    path = file ?? productionWriteClassPath();
  } catch (error) {
    warnProductionWriteClass(error instanceof Error ? error.message : String(error));
    return empty;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code !== "ENOENT") {
      warnProductionWriteClass(
        `${path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return empty;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    warnProductionWriteClass(`${path}: top level is not an object`);
    return empty;
  }
  const table = parsed as { members?: unknown; preflight?: unknown };
  const pieces = (table.preflight as { pieces?: unknown } | null | undefined)?.pieces;
  return { members: readRuleList(table.members), pieces: readRuleList(pieces) };
}

/** Compile a rule list, dropping any pattern that does not compile. */
function compileProductionWriteRules(
  rules: ProductionWriteRule[],
): Array<{ rule: ProductionWriteRule; re: RegExp }> {
  const compiled: Array<{ rule: ProductionWriteRule; re: RegExp }> = [];
  for (const rule of rules) {
    try {
      compiled.push({ rule, re: new RegExp(rule.pattern) });
    } catch {
      // readRuleList already dropped these; a caller-supplied table may not have.
    }
  }
  return compiled;
}

/**
 * Read a close's gate rows for production writes and their preflight evidence.
 * A row is a write when any member pattern matches its cmd — a field carrying a
 * write beside reads is still a write, because the members match the write
 * verbs only. A piece is recorded when any row's cmd matches its pattern, so
 * one composed preflight row and several separate ones both satisfy. Pure over
 * the rows and the table.
 */
export function readProductionWrites(
  rows: Array<{ cmd: string; exit: number; stamp?: string }> | undefined,
  table: ProductionWriteClass = readProductionWriteClass(),
): ProductionWriteRead {
  if (!rows || rows.length === 0) return { rows: [], unsatisfied: [] };
  const members = compileProductionWriteRules(table.members);
  const pieces = compileProductionWriteRules(table.pieces);
  if (members.length === 0) return { rows: [], unsatisfied: [] };

  const cmdAt = (row: { cmd?: unknown } | undefined): string =>
    typeof row?.cmd === "string" ? row.cmd : "";
  const writes: ProductionWriteRowRead[] = [];
  for (let i = 0; i < rows.length; i++) {
    const cmd = cmdAt(rows[i]);
    const member = members.find(({ re }) => re.test(cmd));
    if (!member) continue;
    const missing: string[] = [];
    const preflightRows = new Set<number>();
    for (const piece of pieces) {
      let recorded = false;
      for (let j = 0; j < rows.length; j++) {
        if (piece.re.test(cmdAt(rows[j]))) {
          recorded = true;
          preflightRows.add(j);
        }
      }
      if (!recorded) missing.push(piece.rule.id);
    }
    writes.push({
      row: i,
      cmd,
      member: member.rule.id,
      preflightRows: [...preflightRows].sort((a, b) => a - b),
      missingPieces: missing,
    });
  }
  return { rows: writes, unsatisfied: writes.filter((row) => row.missingPieces.length > 0) };
}

/**
 * The refusal sentence for the first write row missing a piece: its index, the
 * member, the missing piece ids and the command. Null when every write row is
 * satisfied, so a caller cannot refuse on an empty read.
 */
export function productionWriteRefusalDetail(read: ProductionWriteRead): string | null {
  const row = read.unsatisfied[0];
  if (!row) return null;
  return (
    `gates[${row.row}] records a production write ("${row.member}") without a complete ` +
    `preflight row: missing pieces: ${row.missingPieces.join(", ")}; cmd: ${row.cmd}`
  );
}

// ── Population stamps (the merge-side census read) ────────────────────────
// A gate whose subject is a population of files or rows may record what it
// scanned, and at which revision, as an optional `stamp` on its evidence row:
//
//   scanned <n> <unit> at <revision>
//
// `n` is a non-negative integer, `unit` one lowercase word (`files`, `rows`,
// `test-files` — lowercase letters and digits, hyphen/underscore-joined), and
// `revision` a 7-to-40-char hex sha or a ref name. The stamp is the reporter's
// own claim, so it is worth exactly what one comparison against git makes it
// worth: the merge path resolves the named revision, counts the entries that
// revision's tree holds, and refuses the merge when the recorded number sits
// below that census (a scan that ran before staging, certifying fewer tracked
// entries than the commit carries). The parse and the comparison are pure,
// with the count supplied by the caller; nothing here reads what the scanned
// files mean.

export interface PopulationStamp {
  /** Population size the gate recorded. */
  n: number;
  /** The population's unit, one lowercase word. */
  unit: string;
  /** Commit sha or ref name the gate read. */
  revision: string;
}

/**
 * Bare-token revision rules: an all-hex token is a sha only at 7-40 chars, so
 * a six-char prefix does not slip through the ref-name alternative as a
 * revision git can never resolve.
 *
 * The unit is one token of lowercase letters and digits, joined by single
 * hyphens or underscores and starting with a letter: a reporter writes
 * `test-files` as readily as `files`, and the earlier letters-only rule threw
 * that evidence away as unreadable. A unit is never a phrase — `scanned 5 test
 * files at main` stays refused, because a two-word unit cannot be told from a
 * malformed stamp.
 */
const POPULATION_STAMP_RE =
  /^scanned (\d+) ([a-z][a-z0-9]*(?:[_-][a-z0-9]+)*) at ([0-9a-fA-F]{7,40}|[A-Za-z0-9][A-Za-z0-9._/-]*)$/;
const ALL_HEX_RE = /^[0-9a-fA-F]+$/;

/** Parse the stamp shape above; null when the value is not that shape. */
export function parsePopulationStamp(value: unknown): PopulationStamp | null {
  if (typeof value !== "string") return null;
  const match = POPULATION_STAMP_RE.exec(value);
  if (!match) return null;
  const [, rawN, unit, revision] = match;
  if (ALL_HEX_RE.test(revision) && (revision.length < 7 || revision.length > 40)) return null;
  return { n: Number(rawN), unit, revision };
}

/** What one gate row's stamp read decided. */
export type PopulationVerdict =
  | "absent"
  | "unreadable"
  | "other-subject"
  | "unresolved"
  | "match"
  | "below"
  | "above";

export interface PopulationRowRead {
  /** Zero-based index into the close's gate rows. */
  row: number;
  /** The row's command, as recorded (empty when the row carries none). */
  cmd: string;
  /** The raw stamp value, as recorded; undefined when the field is absent. */
  raw: unknown;
  /** True when the row carries a stamp field at all (even an unreadable one). */
  present: boolean;
  /** The parsed stamp, or null when absent or unreadable. */
  stamp: PopulationStamp | null;
  /** The census at the stamp's revision, or null when not compared. */
  census: number | null;
  /** `census - recorded`, or null when there is no comparison. */
  delta: number | null;
  verdict: PopulationVerdict;
}

export interface PopulationRead {
  rows: PopulationRowRead[];
  /** Rows whose unit is `files` and whose revision resolved (the comparisons). */
  comparisons: PopulationRowRead[];
  /** The first comparison recorded below its census; null when none stands. */
  standing: PopulationRowRead | null;
  /** True when any row carries a parseable `files` stamp. */
  recorded: boolean;
  /** The report lines, one per readable row, in row order. */
  lines: string[];
}

/** The census lookup the caller supplies: revision to tree size, or null. */
export type PopulationCensus = (revision: string) => number | null;

function populationLines(rows: PopulationRowRead[]): string[] {
  const lines: string[] = [];
  for (const row of rows) {
    if (row.verdict === "unreadable") {
      lines.push(`population stamp unreadable: row ${row.row} ${JSON.stringify(row.raw)}`);
      continue;
    }
    if (row.stamp === null) continue;
    if (row.stamp.unit !== "files") {
      // A stamp names the population it scanned. Only `files` is a census
      // subject here (the tracked-entry count at the revision), so another
      // unit is read and named but never compared — and never dropped as if it
      // had been unreadable, which is what the old unit pattern did to
      // `test-files`.
      lines.push(
        `population recorded: ${row.stamp.n} ${row.stamp.unit} at ${row.stamp.revision} ` +
          `(row ${row.row}; unit is not the tracked-entry census, not compared)`,
      );
      continue;
    }
    if (row.verdict === "unresolved") {
      lines.push(
        `population delta: recorded ${row.stamp.n} at ${row.stamp.revision} ` +
          `(row ${row.row}; revision unresolved, not compared)`,
      );
    } else if (row.census !== null) {
      lines.push(
        `population delta: recorded ${row.stamp.n} vs census ${row.census} at ` +
          `${row.stamp.revision} (row ${row.row})`,
      );
    }
  }
  if (!rows.some((row) => row.stamp !== null && row.stamp.unit === "files")) {
    lines.push("no recorded population");
  }
  return lines;
}

/**
 * Read every gate row for a population stamp and compare the `files` ones
 * against the census the caller supplies for their named revision. Pure: the
 * count is a lookup parameter, so the parse and the comparison are testable
 * without a repository. Rows of another unit are not census subjects: they are
 * read, named in the lines, and left uncompared; an unreadable stamp is named,
 * never silently dropped.
 */
export function readPopulationStamps(gates: unknown, censusAt: PopulationCensus): PopulationRead {
  const rows: PopulationRowRead[] = [];
  const list = Array.isArray(gates) ? gates : [];
  for (let i = 0; i < list.length; i++) {
    const gate: unknown = list[i];
    const record =
      gate && typeof gate === "object" && !Array.isArray(gate)
        ? (gate as Record<string, unknown>)
        : null;
    const cmd = typeof record?.cmd === "string" ? record.cmd : "";
    const present = record !== null && record.stamp !== undefined;
    const raw: unknown = present ? record.stamp : undefined;
    const stamp = present ? parsePopulationStamp(raw) : null;

    let census: number | null = null;
    let delta: number | null = null;
    let verdict: PopulationVerdict;
    if (!present) verdict = "absent";
    else if (stamp === null) verdict = "unreadable";
    else if (stamp.unit !== "files") verdict = "other-subject";
    else {
      census = censusAt(stamp.revision);
      if (census === null) verdict = "unresolved";
      else {
        delta = census - stamp.n;
        verdict = delta === 0 ? "match" : delta > 0 ? "below" : "above";
      }
    }
    rows.push({ row: i, cmd, raw, present, stamp, census, delta, verdict });
  }

  return {
    rows,
    comparisons: rows.filter((row) => row.stamp !== null && row.census !== null),
    standing: rows.find((row) => row.verdict === "below") ?? null,
    recorded: rows.some((row) => row.stamp !== null && row.stamp.unit === "files"),
    lines: populationLines(rows),
  };
}

/**
 * The refusal sentence for the first standing delta: row index, stamp, census,
 * delta, and the remedy. Null when no comparison sits below its census, so a
 * caller cannot refuse on an empty read.
 */
export function populationRefusalDetail(read: PopulationRead): string | null {
  const row = read.standing;
  if (!row || row.stamp === null || row.census === null || row.delta === null) return null;
  return (
    `row ${row.row} stamp "scanned ${row.stamp.n} ${row.stamp.unit} at ${row.stamp.revision}" ` +
    `records ${row.stamp.n} but the census at ${row.stamp.revision} is ${row.census} ` +
    `(delta ${row.delta}); re-run the gate on the staged tree and re-issue the close`
  );
}

/**
 * Close an entry with a terminal outcome and optional gate evidence.
 * Already-closed entries are left untouched (first close wins); the checks
 * below run only on a close that would actually stamp the row, so a retried
 * close stays a silent no-op and an unknown worker still returns null.
 *
 * A completed close carries evidence: the reporter contract requires a
 * non-empty `gate_evidence` block, and a probe measured this path storing a
 * bare `completed` with no gates at all. That contradiction is refused now,
 * and each provided gate is shape-checked (non-empty `cmd`, numeric `exit`,
 * string `stamp` when present) before any write — a violation leaves the row
 * and the lock table untouched. A valid `stamp` is stored verbatim, so the
 * merge path can read the recorded population off the row.
 *
 * Every provided row is then read for well-formedness: its `cmd` must parse
 * under `sh -n`, resolve its first token, and name the command alone, and a
 * completed close's exits must be 0. The mode is settings-driven
 * (`braid.orchestrator.closeGateWellFormedness`): "shadow" (default) records
 * a refusal line and proceeds, "enforce" refuses before any write or lock
 * release, "off" skips the read. No gate is re-run; replay stays the
 * sampler's sampled job.
 *
 * Every row is also read against the seat's production-write class: a row the
 * class marks as a write is refused unless the close records every named
 * preflight piece (identity, registry, dry-run) somewhere in its rows. The
 * class lives in the seat's data file; when it is absent the class is empty and
 * nothing is refused.
 *
 * Releases the worker's file locks: close is terminal, and a lock that
 * survives it blocks the next spawn on the same files. The release runs with
 * the entry's own project key so the lock table read is the same one
 * `acquireLock` wrote; `release-locks` stays the explicit override.
 *
 * A close also records who performed it. The caller's handler resolves the
 * evidence (the caller's session against the row's `workerSession`, the
 * launch-time role marker) and this function classifies it, refuses a caller
 * that resolves as the row's worker, and stamps `closedBy` on the accepted
 * close. A caller that supplies no identity at all is recorded `unknown`: that
 * is what a direct library call is, and the tool always supplies one.
 */
export function closeWorker(
  workerId: string,
  outcome: WorkerOutcome,
  gates?: Array<{ cmd: string; exit: number; stamp?: string; expect?: GateRowExpectation }>,
  cwd?: string,
  caller?: WorkerCloseCaller,
): WorkerEntry | null {
  const parsed = parseWorkerOutcome(outcome);
  const located = locateWorker(workerId, cwd);
  if (!located) return null;
  const entry = located.registry.workers[workerId];
  if (entry.closedAt) return entry;

  const closer = caller ?? { session: null, workerRole: false };
  // An unattributed close is refused before anything else: the row is the
  // artifact a later reader trusts, and a terminal row with no closer is the
  // state this rule exists to end.
  if (closer.unattributed && !closer.session && !closer.workerRole) {
    throw new Error(
      `closeWorker: the close of worker ${workerId} is unattributed. The caller's session context ` +
        "carries a session manager but no session identity and no role marker, so the row would " +
        "record a terminal outcome no session can be asked about. Run the close from the seat's session.",
    );
  }
  const kind = resolveCloserKind(entry, closer);
  if (kind === "worker" && !closer.forced) {
    throw new Error(
      `closeWorker: worker ${workerId} may not close its own row - ${
        closer.workerRole
          ? "the caller runs with the worker role marker"
          : `the caller session is the row's worker session (${closer.session})`
      }. A worker signals completion by ending its turn with a result block; the seat checks the ` +
        "result, re-runs the gates and closes the row with orchestrate action=close-worker.",
    );
  }

  assertGateEvidence(workerId, parsed, gates);

  const wellFormedness = getCloseGateWellFormedness();
  if (wellFormedness.mode !== "off" && gates && gates.length > 0) {
    for (let i = 0; i < gates.length; i++) {
      // The row's own directory, not the seat's: a worker's `./binary` is valid
      // in the worktree it ran in, and resolving it anywhere else refuses a
      // command that ran exactly as written.
      const violation = findGateRowViolation(gates[i].cmd, gates[i].exit, parsed, {
        expect: gates[i].expect,
        cwd: entry.cwd,
      });
      if (!violation) continue;
      logCloseGateRefusal({
        at: new Date().toISOString(),
        workerId,
        row: i,
        predicate: violation.predicate,
        cmd: gates[i].cmd,
        mode: wellFormedness.mode,
        outcome: parsed,
        detail: violation.detail,
      });
      if (wellFormedness.mode === "enforce") {
        throw new Error(
          `closeWorker: gates[${i}] fails predicate (${violation.predicate}): ${violation.detail}; ` +
            `cmd: ${gates[i].cmd} (worker ${workerId}, outcome ${parsed})`,
        );
      }
    }
  }

  // A recorded production write must carry its preflight evidence. The class
  // table is the seat's data, and an absent one reads as empty (fail-open), so
  // this refuses only what the seat has declared a write without its pieces.
  const productionRefusal = productionWriteRefusalDetail(
    readProductionWrites(gates, readProductionWriteClass()),
  );
  if (productionRefusal) {
    throw new Error(`closeWorker: ${productionRefusal} (worker ${workerId}, outcome ${parsed})`);
  }

  releaseLock(workerId, located.key);

  const nowIso = new Date().toISOString();
  entry.status = parsed;
  entry.closedAt = nowIso;
  entry.closedBy = {
    kind,
    session: closer.session,
    at: nowIso,
    ...(kind === "worker" && closer.forced ? { forced: true as const } : {}),
  };
  entry.lastSeenAt = nowIso;
  if (parsed === "completed" && !entry.resultAt) entry.resultAt = nowIso;
  if (gates && gates.length > 0) {
    for (const gate of gates) {
      entry.gates.push({
        cmd: gate.cmd,
        exit: gate.exit,
        at: nowIso,
        ...(gate.stamp === undefined ? {} : { stamp: gate.stamp }),
        ...(gate.expect === undefined ? {} : { expect: gate.expect }),
      });
    }
  }

  writeRegistryAt(located.registry, located.file);
  return entry;
}

// ── Close provenance ───────────────────────────────────────────────────────

/** Two session paths name the same session; resolved so a relative call matches. */
function sameSessionFile(a: string, b: string): boolean {
  return resolve(a) === resolve(b);
}

/**
 * Classify a close caller against the row it is closing. The role marker is
 * read first because it is launch-time truth no tool call can add: a process
 * carrying it is a worker whatever session it opened. With no marker, the
 * row's own session handle decides: the same file is the worker, a different
 * file is a seat, and no handle at all leaves the caller unattributable —
 * recorded `unknown` rather than guessed.
 */
function resolveCloserKind(entry: WorkerEntry, caller: WorkerCloseCaller): WorkerCloserKind {
  if (caller.workerRole) return "worker";
  if (caller.session) {
    if (entry.workerSession && sameSessionFile(caller.session, entry.workerSession))
      return "worker";
    if (entry.workerSession) return "seat";
    return "unknown";
  }
  return "unknown";
}

/** One orchestrate call found in a session file, and when its message ran. */
interface SessionCloseCall {
  session: string;
  at: string;
  /** The session also admitted the row, which only a seat's session does. */
  admitted: boolean;
}

/**
 * The start time encoded in a session file's name
 * (`2026-01-02T03-04-05-678Z_<id>.jsonl`), or null when the name is not one.
 */
function sessionStartMs(file: string): number | null {
  const match = basename(file).match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/);
  if (!match) return null;
  const ms = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`);
  return Number.isNaN(ms) ? null : ms;
}

/** Every session file under the corpus root, one project level plus archives. */
function listSessionFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (dir: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 2) visit(full, depth + 1);
      } else if (entry.name.endsWith(".jsonl")) {
        files.push(full);
      }
    }
  };
  visit(root, 0);
  return files;
}

/**
 * Read one session file for the calls that name this worker: close calls
 * (with their message times) and whether the session ever admitted the row.
 * Only lines carrying a tool call are parsed, so a long session costs a
 * substring scan plus its orchestrate calls.
 */
function readSessionCalls(file: string, workerId: string): { closes: string[]; admitted: boolean } {
  const closeTimes: string[] = [];
  let admitted = false;
  let lines: string[];
  try {
    lines = readFileSync(file, "utf-8").split("\n");
  } catch {
    return { closes: closeTimes, admitted };
  }
  for (const line of lines) {
    if (!line.includes('"toolCall"') || !line.includes(workerId)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const at = (parsed as { timestamp?: unknown }).timestamp;
    for (const call of orchestrateCalls(parsed)) {
      if (call.workerId !== workerId) continue;
      if (call.action === "spawn-worker" || call.action === "register-worker") admitted = true;
      if (call.action === "close-worker" && typeof at === "string") closeTimes.push(at);
    }
  }
  return { closes: closeTimes, admitted };
}

/** Orchestrate tool calls anywhere in one parsed session line. */
function orchestrateCalls(node: unknown, depth = 0): Array<{ action: string; workerId: string }> {
  if (depth > 12 || !node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap((item) => orchestrateCalls(item, depth + 1));
  const record = node as { type?: unknown; name?: unknown; arguments?: unknown };
  const found: Array<{ action: string; workerId: string }> = [];
  if (record.type === "toolCall" && record.name === "orchestrate") {
    const args = record.arguments;
    const value =
      typeof args === "string"
        ? (safeJsonObject(args) ?? {})
        : ((args ?? {}) as Record<string, unknown>);
    const action = typeof value.action === "string" ? value.action : "";
    const workerId = typeof value.workerId === "string" ? value.workerId : "";
    if (action && workerId) found.push({ action, workerId });
  }
  for (const value of Object.values(record)) found.push(...orchestrateCalls(value, depth + 1));
  return found;
}

function safeJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * The latest close call that could have closed this row, from the sessions
 * that were alive during its life. Null when the corpus has none, which is a
 * row closed by a write no session recorded.
 */
function findClosingCall(entry: WorkerEntry, sessionsDir: string): SessionCloseCall | null {
  const spawned = Date.parse(entry.spawnedAt);
  const closed = entry.closedAt ? Date.parse(entry.closedAt) : Number.NaN;
  const lifetimeSkewMs = 120_000;
  let best: (SessionCloseCall & { ms: number }) | null = null;
  for (const file of listSessionFiles(sessionsDir)) {
    const start = sessionStartMs(file);
    // A session created after the row closed cannot have closed it, and one
    // created long before the row spawned kept running only if its file was
    // still written during the row's life (checked below by mtime).
    if (start !== null && Number.isFinite(closed) && start > closed + lifetimeSkewMs) continue;
    let mtimeMs: number;
    try {
      mtimeMs = statSync(file).mtimeMs;
    } catch {
      continue;
    }
    // A file written during the row's life has an mtime at or after the spawn,
    // but only on a filesystem that records sub-second times: ext4 with small
    // inodes and several overlay filesystems truncate to the second, which puts
    // a file written moments after the spawn below it. The same skew the call
    // timestamps use absorbs that granularity, so a coarse clock reports a
    // session that closed the row instead of an unknown closer.
    if (Number.isFinite(spawned) && mtimeMs < spawned - lifetimeSkewMs) continue;
    const read = readSessionCalls(file, entry.workerId);
    for (const at of read.closes) {
      const ms = Date.parse(at);
      if (Number.isNaN(ms)) continue;
      if (Number.isFinite(spawned) && ms < spawned - lifetimeSkewMs) continue;
      if (Number.isFinite(closed) && ms > closed + lifetimeSkewMs) continue;
      if (!best || ms >= best.ms) {
        best = { session: file, at, admitted: read.admitted, ms };
      }
    }
  }
  return best ? { session: best.session, at: best.at, admitted: best.admitted } : null;
}

/**
 * The closer of a row that predates the stamp, read from its closing session.
 * Only reached for a closed row with no `closedBy` and a caller-supplied
 * sessions root; a stamped row never consults the corpus.
 */
function derivedCloser(entry: WorkerEntry, sessionsDir: string): WorkerClosedBy | null {
  const call = findClosingCall(entry, sessionsDir);
  if (!call || !entry.closedAt) return null;
  let kind: WorkerCloserKind;
  if (entry.workerSession) {
    kind = sameSessionFile(call.session, entry.workerSession) ? "worker" : "seat";
  } else if (call.admitted) {
    // A session that admitted the row is the seat that spawned it.
    kind = "seat";
  } else {
    const start = sessionStartMs(call.session);
    const spawned = Date.parse(entry.spawnedAt);
    // A session that began at or after the spawn and never admitted the row is
    // the row's own worker session: the worker opened it to do the work.
    kind =
      start !== null && Number.isFinite(spawned) && start >= spawned - 60_000
        ? "worker"
        : "unknown";
  }
  return { kind, session: call.session, at: entry.closedAt };
}

// ── Result schema ──────────────────────────────────────────────────────────

function tryParseObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function isResultSchema(obj: Record<string, unknown>): boolean {
  return (
    typeof obj.worker === "string" &&
    obj.worker.length > 0 &&
    typeof obj.spec === "string" &&
    obj.spec.length > 0 &&
    typeof obj.status === "string" &&
    RESULT_SCHEMA_STATUSES.includes(obj.status) &&
    typeof obj.output_file === "string" &&
    obj.output_file.length > 0
  );
}

/**
 * Pull the newest valid result block out of one assistant message, or null.
 * Fenced ```json blocks are tried newest-first, then a bare JSON body.
 */
function extractResultBlock(content: unknown): Record<string, unknown> | null {
  const texts: string[] = [];
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
        const text = (part as { text?: unknown }).text;
        if (typeof text === "string") texts.push(text);
      }
    }
  } else if (typeof content === "string") {
    texts.push(content);
  }
  const joined = texts.join("\n");

  const blocks = [...joined.matchAll(/```json[ \t]*\r?\n([\s\S]*?)```/gi)].map((m) => m[1]);
  for (let b = blocks.length - 1; b >= 0; b--) {
    const parsed = tryParseObject(blocks[b]);
    if (parsed && isResultSchema(parsed)) return parsed;
  }
  const bare = tryParseObject(joined.trim());
  if (bare && isResultSchema(bare)) return bare;
  return null;
}

/** A located result block plus where it sat in the assistant-message tail. */
export interface ResultSchemaLocation {
  schema: Record<string, unknown>;
  /** Assistant messages back from the newest (0 = the last assistant message). */
  messageOffset: number;
}

/**
 * Locate the worker's result-schema block in the session file.
 *
 * Scans the last assistant message first. A worker that emits its validated
 * block and then one closing prose line still produced a terminal result, so
 * when that message yields no block the scan continues through at most
 * `maxMessagesBack` assistant messages and takes the most recent valid one.
 * The offset is returned so a caller can distinguish a terminal block (0) from
 * a near-terminal one. No valid block within the window is still a failure.
 */
export function locateResultSchema(
  sessionPath: string | null,
  maxMessagesBack = RESULT_SCHEMA_MAX_MESSAGES_BACK,
): ResultSchemaLocation | null {
  if (!sessionPath || !existsSync(sessionPath)) return null;
  try {
    const lines = readFileSync(sessionPath, "utf-8").split("\n");
    let seen = 0;
    for (let i = lines.length - 1; i >= 0 && seen < maxMessagesBack; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const message = record.message as { role?: string; content?: unknown } | undefined;
      if (record.type !== "message" || message?.role !== "assistant") continue;

      const offset = seen;
      seen++;
      const parsed = extractResultBlock(message.content);
      if (parsed) return { schema: parsed, messageOffset: offset };
    }
    return null;
  } catch {
    return null;
  }
}

/** True when the session carries a valid result block within the scan window. */
export function validateResultSchema(sessionPath: string | null): boolean {
  return locateResultSchema(sessionPath) !== null;
}

// ── Effect evidence ────────────────────────────────────────────────────────

/**
 * The phrase a terminal completion without effect evidence is flagged with,
 * in the close-worker result and in check-worker's verdict output. One
 * declared source: the renderers and the tests read it from here, so the
 * phrase cannot drift between the two surfaces.
 */
export const WORKER_EFFECT_EVIDENCE_FLAG = "no effect evidence";

/**
 * The three kinds of effect evidence a terminal completion is judged by. A
 * completion that produced none of them — no deliverable written during the
 * run, no commit landed, no gate reproduced — is the claims-without-artifacts
 * class the flag names.
 */
export interface WorkerEffectEvidence {
  /** The deliverable exists and its mtime is not before the worker spawned. */
  outputWritten: boolean;
  /** The worker's branch is ahead of its base, or a merge sha is recorded. */
  branchAdvanced: boolean;
  /** At least one recorded gate exited 0. */
  gatePassed: boolean;
  /** True when none of the three kinds holds. */
  none: boolean;
}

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

// ── Verdict computation ────────────────────────────────────────────────────

function fileAgeSec(file: string | null, now: number): number | null {
  if (!file) return null;
  try {
    return Math.max(0, Math.round((now - statSync(file).mtimeMs) / 1000));
  } catch {
    return null;
  }
}

/** The file's mtime in ms, or null when it does not exist. */
function fileMtimeMs(file: string | null): number | null {
  if (!file) return null;
  try {
    return statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

function countBranchAhead(branch: string | null, cwd?: string): number | null {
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

function summarizeGates(gates: WorkerGate[]): string {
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

function normalizeLiveStatus(raw?: string): "working" | "blocked" | "done" | "idle" | null {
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
function describeBlockers(ids: readonly string[], registry: WorkerRegistry | undefined): string {
  return ids
    .map((id) => {
      const dependency = registry ? knownWorker(registry, id) : undefined;
      return dependency ? `${id} (status ${dependency.status})` : `${id} (no row)`;
    })
    .join(", ");
}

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

// ── Fleet statistics ───────────────────────────────────────────────────────

/** Spawn→result latency over the entries that recorded a result time. */
export interface WorkerLatencySummary {
  /** How many entries contributed a delta; the sample the median is over. */
  sample: number;
  /** Median delta in milliseconds, or null when the sample is empty. */
  medianMs: number | null;
  minMs: number | null;
  maxMs: number | null;
}

/** A registry's fleet numbers: what a seat needs to judge its own health. */
export interface WorkerStats {
  /** Every row in the registry. */
  total: number;
  /** Rows with no close time — still in flight, or never closed. */
  live: number;
  /** Rows with a close time; the denominator of the completion rate. */
  closed: number;
  /** Closed rows whose terminal status is `completed`. */
  completed: number;
  /** completed / closed, or null when nothing is closed — no rate to state. */
  completionRate: number | null;
  /** Spawn→result latency; the sample is stated, never implied by a number. */
  latency: WorkerLatencySummary;
  /** Duplicate admissions refused across all rows, summed from their records. */
  admissionRefusals: number;
}

/** Median of a non-empty list; the mean of the middle pair on an even count. */
function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? Math.round((sorted[mid - 1] + sorted[mid]) / 2) : sorted[mid];
}

/**
 * The spawn→result delta an entry recorded, or null when it has none. A row
 * with no result time — a worker still in flight, or one that closed without a
 * result — contributes nothing: it must not enter the median. A malformed or
 * backwards pair is no delta either.
 */
function resultLatencyMs(entry: WorkerEntry): number | null {
  if (!entry.spawnedAt || !entry.resultAt) return null;
  const spawned = Date.parse(entry.spawnedAt);
  const result = Date.parse(entry.resultAt);
  if (!Number.isFinite(spawned) || !Number.isFinite(result)) return null;
  const delta = result - spawned;
  return delta >= 0 ? delta : null;
}

/**
 * Compute a registry's fleet statistics. Pure over the registry value: no
 * clock, no disk, no verdicts. The latency sample is the entries that recorded
 * a result time, so an in-flight row is excluded rather than counted at its
 * close; the completion rate is over closed rows. Every number states its own
 * denominator, so a small sample reads as small.
 */
export function computeWorkerStats(registry: WorkerRegistry): WorkerStats {
  const entries = Object.values(registry.workers);
  const closed = entries.filter((entry) => Boolean(entry.closedAt));
  const completed = closed.filter((entry) => entry.status === "completed").length;
  const latencies: number[] = [];
  let admissionRefusals = 0;
  for (const entry of entries) {
    const delta = resultLatencyMs(entry);
    if (delta !== null) latencies.push(delta);
    if (Array.isArray(entry.admissionRefusals)) admissionRefusals += entry.admissionRefusals.length;
  }
  return {
    total: entries.length,
    live: entries.length - closed.length,
    closed: closed.length,
    completed,
    completionRate: closed.length === 0 ? null : completed / closed.length,
    latency: {
      sample: latencies.length,
      medianMs: median(latencies),
      minMs: latencies.length === 0 ? null : Math.min(...latencies),
      maxMs: latencies.length === 0 ? null : Math.max(...latencies),
    },
    admissionRefusals,
  };
}
