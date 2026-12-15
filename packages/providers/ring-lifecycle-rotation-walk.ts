/**
 * The route walk's plan builder: one ordered scan over the registered routes
 * per model id, applying the episode bounds, ring usability, model surface,
 * capacity/shape/probe skips, and the cross-model fallback list.
 */

import type { FailureClassification } from "./ring-lifecycle-classify";
import {
  getRegisteredRoute,
  type RegisteredRoute,
} from "./ring-lifecycle-registry";
import type {
  RotationCandidate,
  RotationPlan,
  RouteDeathVerdict,
} from "./ring-lifecycle-rotation-shared";
import {
  isFreshCapacityDeath,
  isFreshShapeDeath,
  isMeasuredUnavailable,
  reportCapacitySkip,
  reportProbeSkip,
  reportShapeSkip,
} from "./ring-lifecycle-rotation-skip";
import type { RouteProbeVerdict } from "./ring-lifecycle-settings";
import type { EngageEpisode } from "./ring-lifecycle-scaffold";

/**
 * The model id a route serves for a dead turn's id: the id itself when the
 * route shares it natively, otherwise the route's own id from its models map.
 * Null when the route cannot serve the id.
 */
function resolveRouteModel(
  route: RegisteredRoute,
  modelId: string,
): string | null {
  if (route.modelIds.includes(modelId)) return modelId;
  const mapped = route.models?.[modelId];
  return mapped && mapped.trim() ? mapped : null;
}

/** Everything the plan builder reads from the engine's captured settings. */
export interface RotationWalkContext {
  order: readonly string[];
  now: () => number;
  probeFreshnessMs: number;
  modelCapacityFreshnessMs: number;
  modelFallback: readonly string[];
  probeStates?: () => ReadonlyMap<string, RouteProbeVerdict>;
  routeDeaths?: () => ReadonlyMap<string, RouteDeathVerdict>;
}

export function buildPlan(
  ctx: RotationWalkContext,
  providerId: string,
  modelId: string,
  signal: FailureClassification,
  episode: EngageEpisode | null,
): RotationPlan | null {
  const {
    order,
    now,
    probeFreshnessMs,
    modelCapacityFreshnessMs,
    modelFallback,
  } = ctx;
  if (!providerId || !modelId) return null; // nothing to serve / look up
  // A transport failure reaches the walk only as a repeated failure, and it
  // is not a route decision: the route never answered, so no plan is built,
  // nothing rotates and no notice (engaged or inert) claims the route refused
  // the request. Silence is the answer here; the connectivity watchdog owns
  // the route pause and pi-core owns the turn retry.
  if (signal.class === "transport") return null;
  // One verdict snapshot per engage, one clock reading: the whole walk judges
  // every candidate against the same instant.
  const at = now();
  const probeStates = probeFreshnessMs > 0 ? ctx.probeStates?.() : undefined;
  const deaths = probeFreshnessMs > 0 ? ctx.routeDeaths?.() : undefined;

  /**
   * The ordered scan for ONE model id: every route judged by the same rules,
   * in table order. `collect` records the pass-overs (and their throttled
   * lines) for the plan's diagnostics: true for the dead turn's own model id,
   * false for a fallback model, which is tried quietly.
   */
  const scan = (
    targetModelId: string,
    collect: boolean,
  ): {
    candidates: RotationCandidate[];
    skipped: string[];
    probeSkipped: string[];
    shapeSkipped: string[];
    capacitySkipped: string[];
  } => {
    const found: RotationCandidate[] = [];
    const skipped: string[] = [];
    const probeSkipped: string[] = [];
    const shapeSkipped: string[] = [];
    const capacitySkipped: string[] = [];
    for (const routeId of order) {
      if (routeId === providerId) continue; // the dead route is never re-engaged
      // One engage per route per episode: a route this episode already engaged
      // is not stepped back onto (the bound that makes a walk terminate even
      // when another route's ring still has keys).
      if (episode?.visited.has(routeId)) {
        if (collect) skipped.push(routeId);
        continue;
      }
      // The walk is one-directional within an episode: the route whose death
      // opened it is the fail-back target, never a candidate, or the walk could
      // step back onto a route that already refused this request and the
      // episode would not stay inside |order| - 1 engages.
      if (routeId === episode?.primary) {
        if (collect) skipped.push(routeId);
        continue;
      }
      const route = getRegisteredRoute(routeId);
      if (!route) {
        if (collect) skipped.push(routeId); // not registered this build
        continue;
      }
      // The ring's own selection answer, not its strict health count: a key
      // whose backoff window elapsed is servable (getActiveKey would
      // re-enable it), so a route must never be passed over only because it
      // sits inside a window that has already ended. An unconfigured ring
      // (total === 0) answers false the same way.
      if (!route.ring.canServeNow()) {
        if (collect) skipped.push(routeId);
        continue;
      }
      const providerModelId = resolveRouteModel(route, targetModelId);
      if (!providerModelId) {
        if (collect) skipped.push(routeId); // cannot serve this model id
        continue;
      }
      // The route is otherwise eligible; skip it only when its cell refused
      // THIS model id recently. Scoped to the id on purpose: the same route may
      // still serve another model id from its map, and a death past the (short)
      // capacity bound says the cell has had time to recover.
      const capacityDeath = deaths?.get(routeId);
      if (
        signal.class === "capacity" &&
        isFreshCapacityDeath(
          capacityDeath,
          at,
          modelCapacityFreshnessMs,
          targetModelId,
        )
      ) {
        if (collect) {
          capacitySkipped.push(routeId);
          reportCapacitySkip(
            routeId,
            capacityDeath,
            at,
            modelCapacityFreshnessMs,
          );
        }
        continue;
      }
      // The route is otherwise eligible; skip it only when it recently refused
      // this same request. Recorded so the no-route diagnostic still fires
      // when this leaves nothing to engage.
      const death = deaths?.get(routeId);
      if (
        signal.class === "shape" &&
        signal.status !== null &&
        isFreshShapeDeath(
          death,
          at,
          probeFreshnessMs,
          targetModelId,
          signal.status,
        )
      ) {
        if (collect) {
          shapeSkipped.push(routeId);
          reportShapeSkip(routeId, death, at, probeFreshnessMs);
        }
        continue;
      }
      // The route is otherwise eligible; skip it only when a fresh probe
      // says it cannot serve. Recorded so the no-route diagnostic still fires
      // when probe steering leaves nothing to engage.
      const verdict = probeStates?.get(routeId);
      if (isMeasuredUnavailable(verdict, at, probeFreshnessMs)) {
        if (collect) {
          probeSkipped.push(routeId);
          reportProbeSkip(routeId, verdict, at, probeFreshnessMs);
        }
        continue;
      }
      found.push({ routeId, providerModelId });
    }
    return {
      candidates: found,
      skipped,
      probeSkipped,
      shapeSkipped,
      capacitySkipped,
    };
  };

  const primary = scan(modelId, true);
  let candidates = primary.candidates;
  // Cross-model fallback: a key-class death that leaves nothing serving the
  // dead turn's model id may move the turn to another model the owner listed,
  // in list order, on the first route that serves it with a key available
  // now. The other classes are facts about the request or the cell, and they
  // never consult it.
  let fallbackModelId: string | null = null;
  const fallbackTried: string[] = [];
  if (candidates.length === 0 && signal.class === "key") {
    for (const id of modelFallback) {
      if (id === modelId || fallbackTried.includes(id)) continue;
      fallbackTried.push(id);
      const alt = scan(id, false);
      if (alt.candidates.length > 0) {
        candidates = alt.candidates;
        fallbackModelId = id;
        break;
      }
    }
  }
  // No other route exists at all → nothing is configured to rotate to:
  // byte-identical silent inert.
  if (
    candidates.length === 0 &&
    primary.skipped.length === 0 &&
    primary.probeSkipped.length === 0 &&
    primary.shapeSkipped.length === 0 &&
    primary.capacitySkipped.length === 0
  )
    return null;
  return {
    from: providerId,
    modelId,
    candidates,
    skipped: primary.skipped,
    probeSkipped: primary.probeSkipped,
    shapeSkipped: primary.shapeSkipped,
    capacitySkipped: primary.capacitySkipped,
    failed: [],
    fallbackModelId,
    fallbackTried,
  };
}
