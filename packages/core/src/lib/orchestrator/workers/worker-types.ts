/**
 * Worker registry shapes: the row, gate, checkpoint, admission and verdict
 * types a caller reads or passes, plus the gate expectation values a row
 * declares.
 */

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
