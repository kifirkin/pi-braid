/**
 * Shared vocabulary of the route-order rotation engine: the public constants
 * and retry markers, the engage/probe dependency seams, the engine, plan and
 * death-record types. Types and constants only; no state.
 */

import type { FailureClass } from "./ring-lifecycle-classify";

/** customType for the ONE rotation whisper (and the inert notice). */
export const ROTATION_WHISPER_TYPE = "provider-rotation";

/** Route-generic retry marker for a successful engage (matches pi-ai RETRYABLE_PROVIDER_ERROR_PATTERN). */
export const ROTATION_RETRY_MARKER =
  " — [pi-braid-providers] Provider returned error; the route's key ring is exhausted, rotated to the next configured route, retrying the turn there.";

/**
 * Fail-back probe cadence. At most ONE lightweight primary probe per
 * interval, checked at turn boundaries only (turn_end) — no background
 * timers, no per-request chatter. 10 minutes because it must sit ABOVE the
 * key-ring's 5-minute max backoff (key-ring.ts): a probe that fires while
 * every ring key is still in backoff would resolve the transient-exhaustion
 * sentinel key and 401 against a route that may have already recovered —
 * a false negative. It stays low enough that a recovered primary is adopted
 * within one working block instead of waiting out the session.
 */
export const FAILBACK_PROBE_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Hard ceiling for one probe call. A probe hangs only if the route accepts
 * the connection but never answers; 20s is far above a healthy small
 * completion and turns the hang into an honest probe failure. Without it a
 * hung probe would stall the turn boundary that invoked it.
 */
export const FAILBACK_PROBE_TIMEOUT_MS = 20_000;

/**
 * How many consecutive edge/WAF blocks on one (route, model id) pair mean the
 * route is refusing THIS request rather than blocking a transient edge. One
 * block is still worth today's same-route retry; two in a row is the livelock
 * the walk has to break by moving the turn.
 */
export const WAF_REPEAT_BLOCK = 2;

/**
 * Retry marker for the repeat case. The route refused the SAME request at the
 * edge again, so this turn moves instead of being re-sent there: the same
 * pi-core retry-flip phrase as the markers above, the same "no key exhausted"
 * fact as WAF_RETRY_MARKER, and it names the repeated refusal rather than a
 * dead credential. Key-ring state is untouched either way.
 *
 * It sits with the threshold instead of in the marker cluster at the top of the
 * file, which precedes the settings-reader rows the schema artifact pins by
 * line number.
 */
export const WAF_REPEAT_RETRY_MARKER =
  " — [pi-braid-providers] Provider returned error; this route refused the request at the edge again, rotated to the next configured route, retrying the turn there.";

/**
 * The one-shot state result of a fail-back attempt: "failed-back" (probe
 * succeeded AND the session model returned to the primary), "probed-dead"
 * (the probe ran and the primary is still failing — keep serving the rotated
 * route), or null (no probe attempted: disengaged, or inside the interval).
 */
export type FailBackOutcome = "failed-back" | "probed-dead" | null;

/** Mechanics the engine drives; implemented in index.ts over pi-core APIs. */
export interface RotationEngageDeps {
  /**
   * Activate the target route/model for the SESSION (session-only setModel).
   * Returns false when the model is unknown to the registry or the provider
   * has no configured auth — the graceful-inert path (the walk continues).
   */
  setModel(provider: string, model: string): Promise<boolean> | boolean;
  /** ONE owner-visible message (rotation whisper on engage, inert notice otherwise). */
  notify(text: string): void;
}

/** Mechanics the fail-back probe drives; wired in index.ts over pi-core APIs. */
export interface RotationProbeDeps {
  /**
   * One lightweight request to the primary serving modelId. Returns true only
   * when the request COMPLETED (a healthy completion or any non-error stop —
   * a capped/length stop proves the route works). Failure classification and
   * key-ring feedback are the caller's job.
   */
  probe(source: string, modelId: string): boolean | Promise<boolean>;
  /** Session-only setModel, same contract as RotationEngageDeps. */
  setModel(provider: string, model: string): boolean | Promise<boolean>;
  /** Owner-visible whisper (the fail-back marker). */
  notify(text: string): void;
}

export interface RotationEngine {
  /**
   * One-shot engage decision for a route death. Walks `order` and engages the
   * first route that is not the dead route, is not the route that opened the
   * open episode, has a usable key, can serve modelId, is not currently measured
   * unable by a fresh probe verdict, has not recently rejected the same request,
   * and has not recently refused that model id for capacity. Returns the retry
   * marker to append (engage succeeded), or null (inert: nothing to serve, no
   * route available for this failure class, an ineligible death while an
   * episode is open, or every candidate failed). Async when setModel is async.
   */
  maybeEngage(
    providerId: string,
    errText: string,
    modelId: string,
    engage: RotationEngageDeps,
  ): string | null | Promise<string | null>;
  /**
   * Bounded fail-back decision. While a route episode is active, at most one
   * primary probe per interval — the first one a full interval after the
   * engage, so the just-died primary is not hammered. Probe success swaps the
   * session model back to the captured (fromRoute, modelId), emits ONE
   * whisper, and fully re-arms the engage; probe failure keeps the rotated
   * route and schedules the next probe one interval out. null = no probe
   * attempted. The timestamp is written before the probe is awaited, so
   * overlapping calls can never exceed one probe per interval.
   */
  maybeFailBack(
    engage: RotationProbeDeps,
  ): FailBackOutcome | Promise<FailBackOutcome>;
  /**
   * Count one edge/WAF block for this (route, model id) and report whether it
   * is a REPEAT: true on the second and every later CONSECUTIVE block for that
   * pair. The count is episode-scoped state — a fresh session and a completed
   * fail-back both start every streak from zero — and it is keyed by route, so
   * a block on one route can never be charged to another. The handler
   * owns the policy (first block: today's same-route retry; repeat: consult the
   * walk); this only counts.
   */
  noteWafBlock(providerId: string, modelId: string): boolean;
  /** Test/session observability. */
  isEngaged(): boolean;
  /** Fresh-session reset: the next session re-probes the primary. */
  reset(): void;
}

/** One engage-able route for a dead turn's model id. */
export interface RotationCandidate {
  routeId: string;
  /** The model id to pass to setModel (the route's own id for this turn). */
  providerModelId: string;
}

/** The ordered candidate set for one death (built by the scaffold's resolve). */
export interface RotationPlan {
  from: string;
  modelId: string;
  candidates: RotationCandidate[];
  /** Routes passed over (not registered, no usable key, or can't serve the id). */
  skipped: string[];
  /** Routes passed over because a fresh probe measured them unavailable. */
  probeSkipped: string[];
  /** Routes passed over because they rejected this same request recently. */
  shapeSkipped: string[];
  /** Routes passed over because they refused this model id for capacity. */
  capacitySkipped: string[];
  /** Candidates that were attempted and whose engage returned false. */
  failed: string[];
  /**
   * The configured fallback model id the walk moved the turn to, when no
   * route served the dead turn's model id; null when no fallback was needed
   * or none could be served. Read by onEngaged to name both ids.
   */
  fallbackModelId: string | null;
  /** Fallback model ids consulted and not served, in list order (diagnostics). */
  fallbackTried: string[];
  /** The candidate the engage selected (set by apply, read by onEngaged). */
  engaged?: RotationCandidate;
}

/**
 * One recorded route death, handed to the walk as DATA (the composition layer
 * reads the store; this module never touches a file). `class` is the caller's
 * name for the death; only `SHAPE_DEATH_CLASS` and
 * `MODEL_CAPACITY_DEATH_CLASS` records are consulted.
 */
export interface RouteDeathVerdict {
  class: string;
  /** The model id the route refused, when it is request-scoped. */
  modelId: string | null;
  /** The HTTP status the route answered with, when it is known. */
  status: number | null;
  at: number;
}

/** What the walk records when a route refuses a request (bound in index.ts). */
export interface WalkDeathRecord {
  class: string;
  at: number;
  modelId: string;
  status: number | null;
}

/**
 * What the walk records when it MOVES a turn off a route (bound in index.ts).
 * The class is the one `classifyFailure` returned for this death, carried
 * through the engage as data: a store handed this record never reads the
 * message text again, so the census and the walk cannot disagree.
 */
export interface WalkRotationRecord {
  /** The route the turn was on when it refused. */
  from: string;
  /** The route the engage selected. */
  to: string;
  /** The walk's class for that refusal. */
  class: FailureClass;
  /** The HTTP status the refusal named, when it named one. */
  status: number | null;
  /** Epoch ms of the engage. */
  at: number;
}
