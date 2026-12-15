/**
 * The route-order rotation engine: builds the candidate plan, scaffolds the
 * engage episode, emits the rotation notice and marker, and runs the bounded
 * fail-back probe. Its per-engine state (lastProbeAt, wafBlocks) lives in the
 * returned closure, never at module level.
 */

import { providerLog } from "./log";
import {
  MODEL_CAPACITY_DEATH_CLASS,
  MODEL_CAPACITY_FRESHNESS_MS,
  SHAPE_DEATH_CLASS,
  classifyFailure,
} from "./ring-lifecycle-classify";
import {
  capacityRetryMarker,
  shapeRetryMarker,
} from "./ring-lifecycle-markers";
import {
  FAILBACK_PROBE_INTERVAL_MS,
  ROTATION_RETRY_MARKER,
  WAF_REPEAT_BLOCK,
  WAF_REPEAT_RETRY_MARKER,
  type FailBackOutcome,
  type RotationEngine,
  type RotationPlan,
  type RotationProbeDeps,
  type RouteDeathVerdict,
  type WalkDeathRecord,
  type WalkRotationRecord,
} from "./ring-lifecycle-rotation-shared";
import {
  buildPlan,
  type RotationWalkContext,
} from "./ring-lifecycle-rotation-walk";
import { createEngageScaffold } from "./ring-lifecycle-scaffold";
import {
  DEFAULT_PROBE_FRESHNESS_MS,
  type RouteProbeVerdict,
} from "./ring-lifecycle-settings";

// Route-order rotation engine
// ONE engine, consulted for two failure
// classes: a key-rotation-class death whose owning ring reports usable === 0,
// and a shape-class (HTTP 4xx) rejection that no key is at fault for. In both
// cases it walks the registered routes IN TABLE ORDER and engages the first
// route that is not the dead route, has a usable key, can serve the dead
// turn's model id — directly (present in the route's modelIds) or through its
// models map — is not currently measured unable, and has not just refused this
// same request. The route table's array order IS the rotation order; there is
// no separate priority knob.
//
// The walk is bounded by the episode, not by a latch: an episode opens on the
// first successful engage and only the death of the route the walk is serving
// advances it (one engage per route per episode, and never back onto the route
// whose death opened the episode — that route is the fail-back target), so a
// repeated death of the route that opened the episode, or of any route the walk
// did not choose, is inert. Two routes answering the same status for the same
// model id stop the walk — that agreement is about the request, not about a
// credential.
//
// Seam (measured against the shipped pi dist): the session model is per-run
// request state (agent.state.model read per streamSimple); ExtensionAPI.setModel
// swaps it session-only (auth check only, no persist, enabledModels not
// consulted). A message_end replacement carrying the marker phrase flips
// pi-core's retry classification, and the retry re-prompts with the
// ALREADY-SWAPPED session model. So the engage ordering is: setModel during the
// message_end handler, then hand back the marker.
//
// The marker reuses the vehicle but states the rotation factually. Only
// appended when canReclassifyForTurnRetry(errText) — a NON_RETRYABLE raw error
// is never retried by pi-ai regardless of the marker, and rewriting history
// would be a lie. The engage itself is NOT gated on reclassifiability: even a
// non-retryable turn benefits future turns on the rotated route.
//
// State discipline: the shared scaffold owns the episode chain and the two
// one-shot notices (inert, convergence); the engine adds the fail-back cadence
// stamp. No lists/maps — nothing to bound. No module-level let (lib/state
// AGENTS.md contract). Reset on session_start (wired in index.ts) = fresh-
// session re-probe of the primary; only the route-death STORE crosses sessions
// (the session's model_change entry persists the switch naturally; a resumed
// session stays rotated).

/**
 * Create the rotation engine over an explicit route order. The order is the
 * provider ids of the same routes array the registration loop used, so the
 * walk matches registration order by construction (the module-level
 * registration map is consulted for each route's ring and model surface).
 *
 * Probe steering and the route-death memory are DATA the caller resolves and
 * hands over: `probeStates` and `routeDeaths` are read ONCE per engage (not per
 * candidate) and map a route id to its recorded facts, and `recordRouteDeath`
 * is the store's writer, injected for the same reason. `recordRotation` is the
 * same seam for the census: one call per successful engage, carrying the class
 * this walk already decided. So this module never reaches for a provider table
 * or a state-file path of its own, and absent these readers (or with
 * `probeFreshnessMs` at `0` or less) the walk is byte-identical to a build
 * without steering. The order is captured at load, so a settings change takes
 * effect on reload.
 */
export function createRotationEngine(deps: {
  order: readonly string[];
  now?: () => number;
  /** How long a recorded verdict stays actionable; ≤ 0 disables both readings. */
  probeFreshnessMs?: number;
  /** Fresh per-route probe verdicts; absent ⇒ probe steering is inert. */
  probeStates?: () => ReadonlyMap<string, RouteProbeVerdict>;
  /** Recorded per-route deaths; absent ⇒ the shape-death skip is inert. */
  routeDeaths?: () => ReadonlyMap<string, RouteDeathVerdict>;
  /** The route-death store's writer; absent ⇒ nothing is recorded. */
  recordRouteDeath?: (providerId: string, death: WalkDeathRecord) => void;
  /**
   * The rotation census's writer; absent ⇒ no rotation is counted. Called once
   * per successful engage, never for an inert walk or a fail-back.
   */
  recordRotation?: (rotation: WalkRotationRecord) => void;
  /**
   * How long a `model-capacity` death keeps a route out of the walk for that
   * model id; defaults to `MODEL_CAPACITY_FRESHNESS_MS`. Separate from
   * `probeFreshnessMs` on purpose: a full cell recovers in minutes, so it is
   * held to minutes.
   */
  modelCapacityFreshnessMs?: number;
  /**
   * Ordered model ids a key-class death may move the turn to when no route
   * serves the dead turn's model id; absent/empty ⇒ the walk is unchanged.
   * Never consulted for the shape, WAF or capacity classes.
   */
  modelFallback?: readonly string[];
}): RotationEngine {
  const order = deps.order;
  const now = deps.now ?? Date.now;
  const probeFreshnessMs = deps.probeFreshnessMs ?? DEFAULT_PROBE_FRESHNESS_MS;
  const modelCapacityFreshnessMs =
    deps.modelCapacityFreshnessMs ?? MODEL_CAPACITY_FRESHNESS_MS;
  const modelFallback = deps.modelFallback ?? [];
  /** The bound as the diagnostics state it. */
  const capacityMinutes = `${Math.max(1, Math.round(modelCapacityFreshnessMs / 60_000))}`;

  let lastProbeAt = 0;

  /**
   * Consecutive edge/WAF blocks per (route, model id). Episode-scoped: cleared
   * by reset() and by a completed fail-back, so the streak cannot outlive the
   * excursion it belongs to. The stored value is capped at the threshold, so
   * the map holds one small entry per pair and nothing here grows with time.
   */
  const wafBlocks = new Map<string, number>();

  const walkCtx: RotationWalkContext = {
    order,
    now,
    probeFreshnessMs,
    modelCapacityFreshnessMs,
    modelFallback,
    probeStates: deps.probeStates,
    routeDeaths: deps.routeDeaths,
  };

  const scaffold = createEngageScaffold<RotationPlan>({
    resolve: (providerId, modelId, signal, episode) =>
      buildPlan(walkCtx, providerId, modelId, signal, episode),
    apply: async (plan, _modelId, engage) => {
      for (const candidate of plan.candidates) {
        const ok = await engage.setModel(
          candidate.routeId,
          candidate.providerModelId,
        );
        if (ok) {
          plan.engaged = candidate; // read by onEngaged, never module-global
          return candidate.routeId;
        }
        plan.failed.push(candidate.routeId); // remembered for the inert notice
      }
      return false;
    },
    onEngaged: (plan, _modelId, engage, _engagedRoute, signal) => {
      const target = plan.engaged!;
      // The engage moment counts as probe activity: the first fail-back probe
      // waits a full interval, so a just-died primary is not hammered by a
      // probe that can only fail.
      lastProbeAt = now();
      // One census row per rotation, written where the walk has already decided
      // both the class and the target. The store is handed the class rather
      // than the message text, so this is the only place a rotation's reason is
      // ever named. It never throws (see rotation-census.ts) and an absent
      // writer simply records nothing.
      deps.recordRotation?.({
        from: plan.from,
        to: target.routeId,
        class: signal.class,
        status: signal.status,
        at: lastProbeAt,
      });
      const mapped =
        target.providerModelId !== plan.modelId
          ? ` as ${target.providerModelId}`
          : "";
      // Three vocabularies, never mixed: a key-class death is a credential
      // failure, a shape-class death is a fact about the (route, request)
      // pair, and a WAF-class death is the edge refusing that route's request.
      if (signal.class === "waf") {
        engage.notify(
          `[pi-braid-providers] ${plan.from} refused this request at the edge again ` +
            `(WAF/infra block, no key exhausted) — rotated to ${target.routeId} serving ` +
            `${plan.modelId}${mapped}. The failed turn is retrying there; the key ring ` +
            `is untouched, and a bounded fail-back probe re-checks ${plan.from} at turn ` +
            `boundaries.`,
        );
        return WAF_REPEAT_RETRY_MARKER;
      }
      if (signal.class === "shape") {
        engage.notify(
          `[pi-braid-providers] ${plan.from} rejected this request (HTTP ${signal.status ?? "4xx"}, ` +
            `no key exhausted) — rotated to ${target.routeId} serving ${plan.modelId}${mapped}. ` +
            `The failed turn is retrying there; a bounded fail-back probe re-checks ${plan.from} ` +
            `at turn boundaries.`,
        );
        return shapeRetryMarker(signal.status);
      }
      if (signal.class === "capacity") {
        // The cell, not the credential: the same logical model id moves, and
        // the key ring is named as untouched so a later reader does not read
        // this notice as a quota event.
        engage.notify(
          `[pi-braid-providers] ${plan.from} refused ${plan.modelId}: the serving cell is at capacity ` +
            `(no key exhausted) — rotated to ${target.routeId} serving ${plan.modelId}${mapped}. ` +
            `The failed turn is retrying there; ${plan.from}'s key ring is untouched, and ` +
            `${plan.from} is passed over for ${plan.modelId} for ${capacityMinutes} minute(s) ` +
            `after a refusal.`,
        );
        return capacityRetryMarker(signal.status);
      }
      if (plan.fallbackModelId) {
        // Cross-model fallback: the dead route's ring is spent AND no
        // configured route serves the dead turn's model id, so the turn moves
        // to a model the owner listed. One notice, naming both ids.
        const fallbackMapped =
          target.providerModelId !== plan.fallbackModelId
            ? ` as ${target.providerModelId}`
            : "";
        engage.notify(
          `[pi-braid-providers] ${plan.from} route ring exhausted (no usable key; quota/auth-class denial) ` +
            `and no configured route serves ${plan.modelId} — moved the turn from ${plan.modelId} to ` +
            `${plan.fallbackModelId}: rotated to ${target.routeId} serving ${plan.fallbackModelId}${fallbackMapped}. ` +
            `The failed turn is retrying there; a bounded fail-back probe re-checks ${plan.from} at turn boundaries.`,
        );
        return ROTATION_RETRY_MARKER;
      }
      // The classifier saw only the error text, never the reason behind it: a
      // spent subscription allowance and a dead key both arrive here, so the
      // notice states the fact the ring reports (this route has no usable key),
      // not a diagnosis of the keys themselves.
      engage.notify(
        `[pi-braid-providers] ${plan.from} route ring exhausted (no usable key; quota/auth-class denial) — rotated to ` +
          `${target.routeId} serving ${plan.modelId}${mapped}. The failed turn is retrying there; a ` +
          `bounded fail-back probe re-checks ${plan.from} at most once per 10 minutes at turn ` +
          `boundaries and fails back automatically when it recovers.`,
      );
      return ROTATION_RETRY_MARKER;
    },
    onInert: (plan, _modelId, engage, signal) => {
      const detail = [
        plan.skipped.length > 0
          ? `passed over: ${plan.skipped.join(", ")}`
          : "",
        plan.probeSkipped.length > 0
          ? `probe-measured unavailable: ${plan.probeSkipped.join(", ")}`
          : "",
        plan.shapeSkipped.length > 0
          ? `rejected this request (fresh): ${plan.shapeSkipped.join(", ")}`
          : "",
        plan.capacitySkipped.length > 0
          ? `cell at capacity for this model (fresh): ${plan.capacitySkipped.join(", ")}`
          : "",
        plan.fallbackTried.length > 0
          ? `model fallback tried: ${plan.fallbackTried.join(", ")}`
          : "",
        plan.failed.length > 0
          ? `engage failed: ${plan.failed.join(", ")}`
          : "",
      ]
        .filter(Boolean)
        .join("; ");
      if (signal.class === "waf") {
        engage.notify(
          `[pi-braid-providers] ${plan.from} refused this request at the edge again ` +
            `(WAF/infra block, no key exhausted) and no configured route could serve ` +
            `${plan.modelId}${detail ? ` (${detail})` : ""}. The turn keeps its real ` +
            `error instead of re-sending the request there.`,
        );
        return;
      }
      if (signal.class === "shape") {
        engage.notify(
          `[pi-braid-providers] ${plan.from} rejected this request (HTTP ${signal.status ?? "4xx"}, ` +
            `no key exhausted) and no configured route could serve ${plan.modelId}` +
            `${detail ? ` (${detail})` : ""}. The request itself may be at fault — the turn keeps ` +
            `its real error.`,
        );
        return;
      }
      if (signal.class === "capacity") {
        // The truth, in the order an operator needs it: what happened (a full
        // cell), what it means (this model id, for this long), and that the
        // credential is not the thing to change. No route could take the id,
        // so the recorded model death is what a later turn reads.
        const at = signal.status === null ? "" : ` (HTTP ${signal.status})`;
        engage.notify(
          `[pi-braid-providers] ${plan.from} refused ${plan.modelId}: the serving cell is at capacity` +
            `${at}, no key exhausted, and no configured route serves that model id` +
            `${detail ? ` (${detail})` : ""}. The cell refused this model for the next ` +
            `${capacityMinutes} minutes and the key ring is untouched — move ${plan.modelId} to a ` +
            `route that serves it, or wait out the cell.`,
        );
        return;
      }
      engage.notify(
        `[pi-braid-providers] ${plan.from} route ring exhausted but no configured route could serve ` +
          `${plan.modelId}${detail ? ` (${detail})` : ""}. ${plan.from} requests keep failing; ` +
          `fix a route credential/plan/model or add a route to braid.providers.routes.`,
      );
    },
    onConverged: (episode, modelId, signal, engage) => {
      const tried = [...new Set([episode.primary, ...episode.visited])];
      engage.notify(
        `[pi-braid-providers] ${episode.current} returned the same HTTP ${signal.status ?? "4xx"} for ` +
          `${modelId} as ${episode.primary} — two routes agree the request itself is at fault, so the ` +
          `route walk stopped on purpose (routes tried: ${tried.join(", ")}). No key was exhausted; ` +
          `retrying the same request on another route will not help.`,
      );
    },
  });

  return {
    maybeEngage: (providerId, errText, modelId, engage) => {
      const signal = classifyFailure(errText);
      // A shape death is remembered BEFORE the walk decides, so the next walk
      // (and the next session) passes this route over for this same request.
      // Recording is the store's job; this module only names the fact.
      if (signal.class === "shape" && modelId) {
        deps.recordRouteDeath?.(providerId, {
          class: SHAPE_DEATH_CLASS,
          at: now(),
          modelId,
          status: signal.status,
        });
      }
      // A capacity death is the same kind of fact — this route cannot serve
      // that model id right now — remembered before the walk decides so a later
      // turn does not ask the same full cell again inside the short bound. No
      // key is touched anywhere on this path: nothing is exhausted.
      if (signal.class === "capacity" && modelId) {
        deps.recordRouteDeath?.(providerId, {
          class: MODEL_CAPACITY_DEATH_CLASS,
          at: now(),
          modelId,
          status: signal.status,
        });
      }
      return scaffold.attempt(providerId, engage, modelId, signal);
    },
    maybeFailBack(
      engage: RotationProbeDeps,
    ): FailBackOutcome | Promise<FailBackOutcome> {
      // The episode is the source of truth (the walk owns it). Captured BY
      // REFERENCE so an engage/reset that races a probe is caught by identity.
      const captured = scaffold.episode();
      if (!captured || !captured.current) return null; // never engaged / unnamed
      const t = now();
      if (t - lastProbeAt < FAILBACK_PROBE_INTERVAL_MS) return null;
      lastProbeAt = t; // before any await: one probe per interval, single-flight
      // The probe target is the route that OPENED the episode: the walk may
      // have stepped on since, but the route that started the outage is the
      // one worth re-checking.
      const settle = (
        probeOk: boolean,
      ): FailBackOutcome | Promise<FailBackOutcome> => {
        if (scaffold.episode() !== captured) return null; // raced the probe
        if (!probeOk) {
          // Bound: the probe cadence itself (≤1 per interval), so this line can
          // fire at most once per 10 minutes — no separate throttle.
          providerLog(
            "info",
            "providers/provider-rotation",
            `[pi-braid-providers] Fail-back probe: ${captured.primary} is still failing — ` +
              `staying on the rotated route ${captured.current}; next probe allowed in ~10 minutes ` +
              `(at most one probe per 10-minute interval).`,
          );
          return "probed-dead";
        }
        const swapped = engage.setModel(captured.primary, captured.modelId);
        const finish = (ok: boolean): FailBackOutcome => {
          if (scaffold.episode() !== captured) return null; // raced setModel
          if (!ok) {
            providerLog(
              "info",
              "providers/provider-rotation",
              `[pi-braid-providers] Fail-back probe succeeded but the swap back to ` +
                `${captured.primary}/${captured.modelId} failed (model unknown or no credential) — ` +
                `staying on the rotated route ${captured.current}.`,
            );
            return "probed-dead";
          }
          // Disarm first (one shot): no re-entrant double swap, and the next
          // death opens a fresh episode. The probe also proved the primary
          // serves again, so this excursion's WAF streaks are stale: every
          // pair starts a fresh count, exactly like a fresh session.
          scaffold.reset();
          wafBlocks.clear();
          engage.notify(
            `[pi-braid-providers] ${captured.primary} route probe succeeded — failed back to ` +
              `the primary: serving ${captured.modelId} on ${captured.primary} again. ` +
              `The rotated route ${captured.current} stays configured and re-arms for the next outage.`,
          );
          return "failed-back";
        };
        return swapped instanceof Promise
          ? swapped.then(finish)
          : finish(swapped);
      };
      const probed = engage.probe(captured.primary, captured.modelId);
      return probed instanceof Promise ? probed.then(settle) : settle(probed);
    },
    isEngaged: scaffold.isEngaged,
    noteWafBlock: (providerId, modelId) => {
      // NUL keeps a route id and a model id from ever sharing a key by
      // accident, so one route's block cannot be charged to another.
      const key = `${providerId}\u0000${modelId}`;
      const streak = Math.min((wafBlocks.get(key) ?? 0) + 1, WAF_REPEAT_BLOCK);
      wafBlocks.set(key, streak);
      return streak >= WAF_REPEAT_BLOCK;
    },
    reset: () => {
      scaffold.reset();
      lastProbeAt = 0;
      wafBlocks.clear();
    },
  };
}
