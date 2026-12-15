// Context-Manager Compaction Health Metrics
// Tracks compaction outcomes across sessions for analytics and retry tuning.

export interface CompactionHealth {
  totalCompactions: number;
  totalFailures: number;
  /** Total aborted (user-cancelled) compactions, counted distinctly from failures. */
  totalAborted: number;
  /** Aborted compactions where another compaction was in-flight when the aborted cycle began. */
  inFlightAborted: number;
  totalTokensBefore: number;
  totalTokensAfter: number;
  totalEntriesRemoved: number;
  /** Verify-stage rejections (rollback count): a compaction the coherence/budget verify rejected. */
  totalVerifyFailures: number;
  /** Option B always-on originals archives actually appended to disk (coverage, NOT loss). */
  totalArchivesWritten: number;
  /**
   * Last successful compaction (surface): raw summarization-input
   * message count from the cycle's originals capture. Absent = never measured
   * (degrade-to-absent telemetry, never wrong).
   */
  lastCompactedMessages?: number;
  /** Last successful compaction: live messages kept from the first-kept anchor. Absent = never measured. */
  lastKeptMessages?: number;
  lastOutcome: "success" | "failure" | "partial" | "aborted" | null;
  lastErrorMessage?: string;
}

const compactionHealth: CompactionHealth = {
  totalCompactions: 0,
  totalFailures: 0,
  totalAborted: 0,
  inFlightAborted: 0,
  totalTokensBefore: 0,
  totalTokensAfter: 0,
  totalEntriesRemoved: 0,
  totalVerifyFailures: 0,
  totalArchivesWritten: 0,
  lastOutcome: null,
};

export function getCompactionHealth(): CompactionHealth {
  return compactionHealth;
}

/** Reset all compaction-health counters. Used by tests and session-start resets. */
export function resetCompactionHealth(): void {
  compactionHealth.totalCompactions = 0;
  compactionHealth.totalFailures = 0;
  compactionHealth.totalAborted = 0;
  compactionHealth.inFlightAborted = 0;
  compactionHealth.totalTokensBefore = 0;
  compactionHealth.totalTokensAfter = 0;
  compactionHealth.totalEntriesRemoved = 0;
  compactionHealth.totalVerifyFailures = 0;
  compactionHealth.totalArchivesWritten = 0;
  compactionHealth.lastOutcome = null;
  delete compactionHealth.lastCompactedMessages;
  delete compactionHealth.lastKeptMessages;
  delete compactionHealth.lastErrorMessage;
}

/**
 * One-line compaction summary for context_inspect / heartbeat analytics.
 * Returns null only when there is nothing worth reporting: no loss signals
 * AND no originals archives written (i.e. no compaction activity at all).
 *
 * Loss gate: ONLY loss signals (aborts, generic failures, verify rollbacks)
 * keep the loss portion alive. Archives-written is COVERAGE, not loss — it
 * never contributes to the gate, but is reported as non-loss telemetry
 * whenever compaction activity happened (even with zero failures), so the
 * always-on archive surface is measurable.
 */
export function formatCompactionLossLine(): string | null {
  const bad =
    compactionHealth.totalAborted +
    compactionHealth.totalFailures +
    compactionHealth.inFlightAborted +
    compactionHealth.totalVerifyFailures;
  const archives = compactionHealth.totalArchivesWritten;
  const lastCompacted = compactionHealth.lastCompactedMessages;
  // A last-compaction measurement is compaction activity worth surfacing —
  // include it in the gate alongside loss signals and archive coverage.
  if (bad === 0 && archives === 0 && lastCompacted === undefined) return null;
  const parts: string[] = [];
  if (bad > 0) {
    parts.push(
      `compaction loss: ${compactionHealth.inFlightAborted} in-flight aborts, ` +
        `${compactionHealth.totalFailures} failures, ${compactionHealth.totalCompactions} compacts`,
    );
  }
  // A verify rejection is a loss signal (a rollback happened) — report it
  // next to the failure counts.
  if (compactionHealth.totalVerifyFailures > 0) {
    parts.push(`verify rollbacks: ${compactionHealth.totalVerifyFailures}`);
  }
  // Coverage telemetry, NOT loss: emitted only when archives actually exist —
  // still reported when failures are zero, so a bare abort/loss with no
  // archives never gains an `archives: 0` suffix.
  if (archives > 0) {
    parts.push(`archives: ${archives}`);
  }
  // The compacted-vs-kept counters of the last successful
  // compaction (kept side degrades to "?" when its source was absent).
  if (lastCompacted !== undefined) {
    parts.push(
      `last compaction: ${lastCompacted} compacted → ${compactionHealth.lastKeptMessages ?? "?"} kept`,
    );
  }
  return parts.join(" · ");
}

export function recordCompactionOutcome(
  outcome: CompactionHealth["lastOutcome"],
  details?: {
    tokensBefore?: number;
    tokensAfter?: number;
    entriesRemoved?: number;
    errorMessage?: string;
    /** Whether another compaction was in-flight when this cycle began (abort tagging, P2a). */
    inFlight?: boolean;
    /** Surface: this cycle's raw summarization-input count (absent = not measured). */
    compactedMessages?: number;
    /** Surface: live messages kept from the first-kept anchor (absent = not measured). */
    keptMessages?: number;
  },
): void {
  compactionHealth.lastOutcome = outcome;
  if (outcome === "success") {
    compactionHealth.totalCompactions++;
    if (details?.tokensBefore) compactionHealth.totalTokensBefore += details.tokensBefore;
    if (details?.tokensAfter) compactionHealth.totalTokensAfter += details.tokensAfter;
    if (details?.entriesRemoved) compactionHealth.totalEntriesRemoved += details.entriesRemoved;
    // Last-compaction counters (reassigned every success so a
    // stale value from an earlier cycle can never masquerade as current).
    compactionHealth.lastCompactedMessages = details?.compactedMessages;
    compactionHealth.lastKeptMessages = details?.keptMessages;
  } else if (outcome === "aborted") {
    // P2a: aborts are counted distinctly from failures and successes.
    compactionHealth.totalAborted++;
    if (details?.inFlight) compactionHealth.inFlightAborted++;
    compactionHealth.lastErrorMessage = details?.errorMessage;
  } else {
    compactionHealth.totalFailures++;
    compactionHealth.lastErrorMessage = details?.errorMessage;
  }
}

/**
 * Increment a non-outcome CompactionHealth counter.
 * Distinct from recordCompactionOutcome (which encodes the cycle outcome as a
 * whole): these two counters measure the real state — every verify
 * rejection is a rollback (loss), every originals archive append is coverage
 * (not loss). Callers only bump the archive counter AFTER a successful
 * appendFileSync so a failed write never inflates coverage.
 */
export function recordCompactionHealth(
  counter: "totalVerifyFailures" | "totalArchivesWritten",
): void {
  compactionHealth[counter]++;
}
