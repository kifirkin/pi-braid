/**
 * Key-ring contract and internal state types: the public config, health and
 * ring interfaces, the in-memory ring state (entries + active index), and the
 * persisted state-file schema with its CAS conflict error.
 */

// Types

export interface KeyRingConfig {
  /** Env var prefix, e.g. "AGENT_ZERO_API_KEY". */
  prefix: string;
  /** Max keys to scan in P0..P{N-1} naming. Default: 10. */
  maxKeys?: number;
  /** Initial backoff in ms. Default: 10_000 (10s). */
  initialBackoffMs?: number;
  /** Max backoff in ms. Default: 300_000 (5 min). */
  maxBackoffMs?: number;
  /** State file name for persistence (stored under ~/.pi/agent/.key-ring-state-{name}.json). */
  stateFile?: string;
  /**
   * Provider/account-specific tail appended to the loud ALL-KEYS-EXHAUSTED
   * warning — e.g. the account daily-quota limit and its
   * reset time so the owner knows when retries will succeed.
   */
  exhaustionNotice?: string;
  /**
   * Repeats of the exhaustion warns are suppressed inside this window
   * (default 5 min). Injectable for tests.
   */
  exhaustWarnWindowMs?: number;
  /**
   * When set, emit ONE warn at creation when fewer than this many keys are
   * configured (the ring needs 4+ keys to survive a
   * daily-quota window). Production rings set 4; tests leave it unset so
   * exact-count log assertions stay exact.
   */
  warnBelowKeyCount?: number;
  /**
   * When set, append a health suffix (usable/total, exhausted, active index)
   * to the rotation INFO lines in getActiveKey so key rotation surfaces
   * keys-remaining. Off by default.
   */
  healthInRotationInfo?: boolean;
  /** Injectable clock for tests (drives the throttle windows). */
  now?: () => number;
}

export interface RingHealth {
  total: number;
  usable: number;
  exhausted: number;
  activeIndex: number;
}

export interface KeyRing {
  /** Get the active (non-exhausted) key, retrying any whose backoff expired. */
  getActiveKey(): string | null;
  /** Mark the currently active key exhausted; returns true if any key remains usable. */
  exhaustActiveKey(): boolean;
  /** Mark the active key as successful — resets its retry count and un-exhausts it. */
  markSuccess(): void;
  /**
   * True when every key is exhausted, ignoring the backoff window (a key past
   * it still counts here). The strict configuration view; selection's own
   * question is canServeNow.
   */
  isFullyExhausted(): boolean;
  /**
   * True when a request now would be served a key: some key is not exhausted,
   * or an exhausted one is past its backoff window. Read-only, unlike
   * getActiveKey: it neither re-enables a key nor persists the expiry, so a
   * caller that only asks (the route walk's eligibility test) can never spend
   * state to learn the answer.
   */
  canServeNow(): boolean;
  /** Snapshot of key ring health for diagnostics. */
  getStatus(): { usable: number; total: number; nextRetryMs: number | null };
  /** Rotation health snapshot: keys remaining / exhausted + active index. */
  health(): RingHealth;
  /** Number of keys loaded. */
  get size(): number;
}

// Internal State

export interface KeyEntry {
  key: string;
  exhausted: boolean;
  exhaustedAt: number;
  retryCount: number;
  /** Persisted pid that last marked this key exhausted (see markSuccess guard). */
  exhaustedByPid?: number;
}

export interface RingState {
  entries: KeyEntry[];
  activeIndex: number;
}

// Persistence

export interface PersistedEntry {
  hash: string;
  exhausted: boolean;
  exhaustedAt: number;
  retryCount: number;
  /** pid that exhausted this key (absent on older files) — cross-process identity for the success-veto guard. */
  exhaustedBy?: number;
}

export interface PersistedState {
  /** Schema version (always 1). */
  version: 1;
  /**
   * Monotonic CAS counter, incremented on every write. The compare-and-swap
   * version for the read-merge-write: a writer aborts (and retries) if the
   * on-disk rev advanced past the base its mutation was built on. Absent on
   * files written by older builds (then treated as 0).
   */
  rev: number;
  savedAt: number;
  activeIndex: number;
  entries: PersistedEntry[];
}

/** Thrown when the on-disk `rev` advanced past the base a mutation assumed (CAS lost). */
export class StateConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StateConflictError";
  }
}
