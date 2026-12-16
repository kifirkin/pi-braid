/**
 * Route-state record shapes: the persisted document version and the five
 * public interfaces the store reads and writes.
 *
 * A sibling part of the route-state module (`./route-state.ts` is the entry
 * and re-exports this surface). Types only, plus the document version the
 * envelope validator and the empty-document constructor both compare against.
 */

// Defaults

export const STATE_VERSION = 1;

// Types

/**
 * One probe snapshot as persisted. Deliberately opaque: `state` is a string
 * because the vocabulary belongs to the probe layer, and unknown extra fields
 * are preserved by the caller's own type, not by this module.
 */
export interface RouteProbeRecord {
  state: string;
  at: number;
  headroomPct?: number;
  spendUsd?: number;
  capUsd?: number;
  remainingUsd?: number;
  resetAt?: number;
  reason?: string;
}

/** A recorded route death. `keyHash` identifies the key WITHOUT carrying it. */
export interface RouteDeathRecord {
  /** Caller-supplied class name (the classifier owns the vocabulary). */
  class: string;
  /** Hash of the key that died, when one did; absent when no key was at fault. */
  keyHash?: string;
  at: number;
  /** The model id the route refused, when the death is request-scoped. */
  modelId?: string | null;
  /** The HTTP status the route answered with, when the caller knew it. */
  status?: number | null;
}

/** A recorded fail-back onto another route. */
export interface RouteFailbackRecord {
  target: string;
  at: number;
}

/** Everything remembered about one route. */
export interface RouteStateEntry {
  lastProbe: RouteProbeRecord | null;
  deathClass: string | null;
  deathAt: number;
  deathKeyHash: string | null;
  /** Model id of a request-scoped death; null when the death was not one. */
  deathModelId: string | null;
  /** HTTP status of a request-scoped death; null when the caller knew none. */
  deathStatus: number | null;
  failback: RouteFailbackRecord | null;
  warmModels: string[];
}

/** The persisted document. */
export interface RouteState {
  version: 1;
  /** Monotonic compare-and-swap counter, incremented on every write. */
  rev: number;
  savedAt: number;
  routes: Record<string, RouteStateEntry>;
}
