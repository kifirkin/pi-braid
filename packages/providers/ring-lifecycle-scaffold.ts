/**
 * The bounded-walk scaffold shared by the rotation engine: it owns the episode
 * chain, the one-shot inert and convergence notices, promise transparency, and
 * delegates every decision to its spec. Each scaffold instance carries its
 * own state; nothing lives at module level.
 */

import type { FailureClassification } from "./ring-lifecycle-classify";
import type { RotationEngageDeps } from "./ring-lifecycle-rotation-shared";

/**
 * Shared bounded-walk scaffold. Owns the state machine every engage needs —
 * the episode chain (`primary`/`current`/`visited`), the one-shot inert and
 * convergence notices, promise transparency — and delegates every decision to
 * its spec: what an attempt targets, how it engages, and what it emits on
 * either outcome. The rotation engine below is its sole user: the engine
 * supplies the ordered walk and the route-generic texts; the scaffold owns the
 * episode and the one-shot flags.
 *
 * The episode chain replaces a lifetime latch: an episode is open from the
 * first successful engage until a reset or a successful fail-back, and only the
 * death of the route the walk is CURRENTLY serving advances it. Two properties
 * follow, and both matter: a death reported for any other route cannot storm the
 * walk, and a route the episode already engaged (or that its own ring already
 * reported unusable) is not stepped back onto.
 */
export interface EngageScaffold {
  /**
   * One engage attempt for a death of `providerId`. Opens an episode when none
   * is open; while one is open it continues only for the route the walk is
   * currently serving, and stops with the one-shot convergence notice when that
   * route reports the same status for the same model id. Returns the retry
   * marker when the engage succeeded, or null: silently for the unset/
   * malformed/not-ours/anti-storm cases, via the one-shot inert notice when a
   * configured engage failed. Async when the engage is async.
   */
  attempt(
    providerId: string,
    engage: RotationEngageDeps,
    modelId?: string,
    signal?: FailureClassification,
  ): string | null | Promise<string | null>;
  /** Test/session observability. */
  isEngaged(): boolean;
  /**
   * The open episode BY REFERENCE (identity is the fail-back race check), or
   * null when none is open.
   */
  episode(): EngageEpisode | null;
  /** Fresh-session reset: the next session re-probes the primary. */
  reset(): void;
}

/** The episode a walked death opens: who opened it, and whom the walk serves. */
export interface EngageEpisode {
  /** The route whose death opened the episode (the fail-back target). */
  primary: string;
  /** The route the walk engaged last; null when the engage could not name it. */
  current: string | null;
  /** The dead turn's own model id, restored on fail-back. */
  modelId: string;
  /** Routes this episode already engaged (never re-engaged within it). */
  visited: ReadonlySet<string>;
}

/**
 * What an `apply` reports: a string NAMES the route it engaged, `true` engages
 * one the spec cannot name (the episode then has no continue-able `current`),
 * `false` means the engage was not usable.
 */
export type EngageOutcome = boolean | string;

/** No failure facts: a caller that knows only that the route died. */
const NO_FAILURE: FailureClassification = { class: "none", status: null };

export function createEngageScaffold<T>(spec: {
  /** Null → silent inert (unset/malformed, not this attempt's death, nothing to serve). */
  resolve(
    providerId: string,
    modelId: string,
    signal: FailureClassification,
    episode: EngageEpisode | null,
  ): T | null;
  /** Perform the engage; false → unusable (one-shot inert notice). */
  apply(
    target: T,
    modelId: string,
    engage: RotationEngageDeps,
  ): EngageOutcome | Promise<EngageOutcome>;
  /** Engage succeeded: emit the ONE escalation whisper and return the retry marker. */
  onEngaged(
    target: T,
    modelId: string,
    engage: RotationEngageDeps,
    engagedRoute: string | null,
    signal: FailureClassification,
  ): string;
  /** Engage failed: the one-shot inert notice. */
  onInert(
    target: T,
    modelId: string,
    engage: RotationEngageDeps,
    signal: FailureClassification,
  ): void;
  /**
   * Two routes returned the same status for the same model id: the walk stops
   * on purpose. One-shot per episode; absent ⇒ the stop is silent.
   */
  onConverged?(
    episode: EngageEpisode,
    modelId: string,
    signal: FailureClassification,
    engage: RotationEngageDeps,
  ): void;
}): EngageScaffold {
  let episode: EngageEpisode | null = null;
  /** The shape leg that advanced the walk — the convergence rule's memory. */
  let lastLeg: { modelId: string; status: number } | null = null;
  let notifiedInert = false;
  let notifiedConverged = false;

  const named = (outcome: EngageOutcome): string | null =>
    typeof outcome === "string" && outcome ? outcome : null;

  const finish = (
    outcome: EngageOutcome,
    target: T,
    modelId: string,
    engage: RotationEngageDeps,
    signal: FailureClassification,
    providerId: string,
  ): string | null => {
    const routeId = named(outcome);
    if (!routeId && outcome !== true) {
      if (!notifiedInert) {
        notifiedInert = true;
        spec.onInert(target, modelId, engage, signal);
      }
      return null;
    }
    const visited = new Set(episode?.visited ?? []);
    if (routeId) visited.add(routeId);
    episode = {
      primary: episode?.primary ?? providerId,
      current: routeId,
      modelId: episode?.modelId ?? modelId,
      visited,
    };
    lastLeg =
      signal.class === "shape" && signal.status !== null
        ? { modelId, status: signal.status }
        : null;
    return spec.onEngaged(target, modelId, engage, routeId, signal);
  };

  return {
    attempt(providerId, engage, modelId = "", signal = NO_FAILURE) {
      if (episode) {
        // Anti-storm: only the death of the route the walk serves now may
        // advance the walk. An episode whose serve route could not be named
        // cannot be continued at all.
        if (!episode.current || providerId !== episode.current) return null;
        // Convergence: a second route agreeing on the same status for the same
        // model id is the walk's stop condition — the request is at fault.
        if (
          signal.class === "shape" &&
          lastLeg !== null &&
          lastLeg.modelId === modelId &&
          signal.status !== null &&
          lastLeg.status === signal.status
        ) {
          if (!notifiedConverged) {
            notifiedConverged = true;
            spec.onConverged?.(episode, modelId, signal, engage);
          }
          return null;
        }
      }
      const target = spec.resolve(providerId, modelId, signal, episode);
      if (!target) return null; // unset/malformed → byte-identical inert
      const outcome = spec.apply(target, modelId, engage);
      if (outcome instanceof Promise) {
        return outcome.then((settled) =>
          finish(settled, target, modelId, engage, signal, providerId),
        );
      }
      return finish(outcome, target, modelId, engage, signal, providerId);
    },
    isEngaged: () => episode !== null,
    episode: () => episode,
    reset: () => {
      episode = null;
      lastLeg = null;
      notifiedInert = false;
      notifiedConverged = false;
    },
  };
}
