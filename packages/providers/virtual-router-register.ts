/**
 * virtual-router-register.ts — registration and per-request route assembly:
 * the logical base model, the router deps, the request shape, the snapshot
 * reuse window and the `auto` virtual entry.
 *
 * Part of the virtual-router split; re-exported by virtual-router.ts.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  selectAnyRoute,
  selectRetryRoute,
  selectRouteByHealth,
  type RouteHealthSnapshot,
  type RouteSelection,
  type SelectOptions,
} from "./virtual-router-health";
import {
  CANONICAL_THINKING_LEVELS,
  resolveThinkingLevel,
} from "./virtual-router-thinking";

// Registration

/** Model id of the virtual entry. Also the collision key checked at load. */
export const AUTO_MODEL_ID = "auto";

/** How long a health snapshot is reused before the next request re-reads it. */
export const HEALTH_CACHE_MS = 5_000;

/**
 * The logical model id a request with no previous physical model is asking for.
 *
 * A configured id is taken as it stands, with ONE exception: the virtual
 * model's own id. `auto` names this router, not a model any route can
 * dispatch, so using it as the base makes every route fail to translate it and
 * leaves the request on the virtual model itself (pi: "routed to
 * <provider>/auto, which is not a physical model"). The base is then derived
 * from the route table rather than hardcoded: the candidates are each route's
 * declared `modelIds` and `models` map keys, in table order, and the winner is
 * the id the most routes serve (ties: first appearance), so the base stays
 * dispatchable after a rotation. A route that declares one id twice serves it
 * once. Null when the table carries no id at all - the caller's last resort is
 * the request's own model.
 */
export function resolveLogicalBaseModelId(
  configured: string | null | undefined,
  snapshot: RouteHealthSnapshot,
): string | null {
  if (configured && configured !== AUTO_MODEL_ID) return configured;
  const coverage = new Map<string, number>();
  for (const entry of snapshot.routes) {
    const seenHere = new Set<string>();
    for (const id of [...entry.modelIds, ...Object.keys(entry.models)]) {
      if (!id || seenHere.has(id)) continue;
      seenHere.add(id);
      coverage.set(id, (coverage.get(id) ?? 0) + 1);
    }
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [id, count] of coverage) {
    if (count > bestCount) {
      best = id;
      bestCount = count;
    }
  }
  return best;
}

/**
 * The router's JSON-serializable session state: the route it last chose and
 * why. Stored on the session branch by pi, so a resumed session can be read
 * back; the policy itself never depends on it (every request re-derives from
 * the live snapshot), which keeps a stale state a description, not a decision.
 */
export interface AutoRouteState {
  route: string;
  model: string;
  why: string;
}

/**
 * Everything the glue needs from the composition root. No provider id, no file
 * path and no model id is hardcoded here: all arrive as data.
 */
export interface AutoRouterDeps {
  /**
   * Provider the virtual model is listed under. It may carry physical models
   * and credentials, or be a virtual-only namespace (pi marks the latter
   * configured, so the entry lists without a credential of its own).
   */
  provider: string;
  /** Whether a physical model of this provider already owns the virtual id. */
  hasPhysicalModel: (modelId: string) => boolean;
  /** Build the health snapshot; the root binds the readers (fs I/O lives there). */
  readSnapshot: () => RouteHealthSnapshot;
  /** The logical base model id for a request with no previous physical model,
   *  as configured (settings `defaultModel`). Normalized by
   *  `resolveLogicalBaseModelId` before use: the virtual id is never a base. */
  logicalModelId: () => string | null;
  /** How long a recorded route death stays actionable (settings knob). */
  freshnessMs: number;
  /** Reuse window for the snapshot; `<= 0` disables caching. */
  cacheTtlMs?: number;
  now?: () => number;
  /** One warn line when registration is skipped (the root routes it to the sink). */
  log?: (message: string) => void;
}

/**
 * The request fields the router reads. Structural so the policy is testable
 * without pi-ai's `ModelRouteRequest` at runtime.
 */
export interface RouterRequest {
  model: Model<Api>;
  thinkingLevel: ModelThinkingLevel;
  reason: string;
  previous?:
    | { model: Model<Api>; thinkingLevel?: ModelThinkingLevel }
    | undefined;
  failed?:
    | { model: Model<Api>; thinkingLevel?: ModelThinkingLevel }
    | undefined;
  state?: unknown;
}

/** The thinking level to resolve: the failed request's own level for a retry. */
export function requestedLevel(request: RouterRequest): ModelThinkingLevel {
  return request.failed?.thinkingLevel ?? request.thinkingLevel;
}

/**
 * Turn the chosen physical model into pi's `ModelRoute`: the registry's own
 * object is returned when one was found (so pi reads the target's real limits
 * and input types), the level is resolved against that same object, and the
 * session state is reported only when the choice changed. When nothing physical
 * is resolvable the request's own model is returned, which ends the request
 * with an honest routing failure instead of a throw.
 */
export function buildRoute(
  request: RouterRequest,
  model: Model<Api> | undefined,
  why: string,
): {
  model: Model<Api>;
  thinkingLevel: ModelThinkingLevel;
  state?: AutoRouteState;
} {
  const resolved =
    model ?? request.previous?.model ?? request.failed?.model ?? request.model;
  const thinkingLevel = resolveThinkingLevel(resolved, requestedLevel(request));
  const state: AutoRouteState = {
    route: resolved.provider,
    model: resolved.id,
    why,
  };
  const previousState = request.state as AutoRouteState | undefined;
  if (
    previousState &&
    previousState.route === state.route &&
    previousState.model === state.model &&
    previousState.why === state.why
  ) {
    return { model: resolved, thinkingLevel };
  }
  return { model: resolved, thinkingLevel, state };
}

/**
 * Register the `auto` virtual model on `pi` and wire the route function to the
 * injected readers. Registration is skipped — with ONE log line — when the
 * provider already ships a physical model under the virtual id, because a
 * virtual entry would hide it and a later catalog refresh could make the two
 * collide under pi's feet. Skipping is deliberate: the physical model is the
 * truth, and this router must never shadow it.
 */
export function registerAutoRouter(
  pi: ExtensionAPI,
  deps: AutoRouterDeps,
): void {
  if (deps.hasPhysicalModel(AUTO_MODEL_ID)) {
    deps.log?.(
      `[pi-braid-providers] a physical model already uses id "${AUTO_MODEL_ID}" ` +
        `for provider "${deps.provider}"; the virtual health router is not registered`,
    );
    return;
  }
  const now = deps.now ?? Date.now;
  const cacheTtlMs = deps.cacheTtlMs ?? HEALTH_CACHE_MS;
  let cache: { at: number; snapshot: RouteHealthSnapshot } | null = null;
  const readSnapshot = (fresh: boolean): RouteHealthSnapshot => {
    const at = now();
    if (!fresh && cacheTtlMs > 0 && cache && at - cache.at < cacheTtlMs) {
      return cache.snapshot;
    }
    const snapshot = deps.readSnapshot();
    cache = { at, snapshot };
    return snapshot;
  };

  pi.registerVirtualModel<AutoRouteState>({
    provider: deps.provider,
    id: AUTO_MODEL_ID,
    name: "Auto (health-routed)",
    thinkingLevels: [...CANONICAL_THINKING_LEVELS],
    // contextWindow/maxTokens/input are deliberately unset: pi then uses the
    // limits and input types of the physical model that answered this request.
    // Declaring them here would risk advertising a capability the target route
    // lacks, which is exactly what a route switch must never do.
    route: (request: RouterRequest, ctx: ExtensionContext) => {
      const at = now();
      try {
        const canResolve = (provider: string, modelId: string): boolean =>
          !!ctx?.modelRegistry?.find(provider, modelId);
        const findModel = (selection: RouteSelection): Model<Api> | undefined =>
          ctx?.modelRegistry?.find(selection.provider, selection.modelId) ??
          undefined;
        // A retry must see the death the failed request just recorded, so it
        // bypasses the reuse window; every other reason may reuse it.
        const snapshot = readSnapshot(request.reason === "retry");
        // The logical model the user is asking for: the physical model the
        // session was on, else the configured base id, normalized so the
        // router never translates its own id (a route cannot serve `auto`).
        const logicalModelId =
          request.previous?.model.id ??
          resolveLogicalBaseModelId(deps.logicalModelId(), snapshot);
        const base: SelectOptions = {
          logicalModelId,
          now: at,
          freshnessMs: deps.freshnessMs,
          canResolve,
        };

        if (request.reason === "retry" && request.failed) {
          const failed = request.failed.model;
          const moved = selectRetryRoute(snapshot, {
            ...base,
            failedProvider: failed?.provider ?? null,
            failedModelId: failed?.id ?? "",
          });
          if (moved) {
            return buildRoute(request, findModel(moved), "retry-moved");
          }
          return buildRoute(request, failed, "retry-stayed");
        }

        if (request.reason === "continuation" && request.previous) {
          // Tool follow-ups and steering stay on the physical model that
          // answered last: a mid-turn switch would split one turn across two
          // models and re-send the transcript to a cold cache.
          return buildRoute(request, request.previous.model, "continuation");
        }

        const picked = selectRouteByHealth(snapshot, base);
        if (picked) {
          return buildRoute(
            request,
            findModel(picked),
            request.reason === "user" ? "user-health" : "direct-health",
          );
        }
        const anyRoute = selectAnyRoute(snapshot, base);
        if (anyRoute) {
          return buildRoute(request, findModel(anyRoute), "fallback-unhealthy");
        }
      } catch {
        // Routing must never end a request by throwing; fall through to the
        // best physical model the request itself carries.
      }
      return buildRoute(request, undefined, "passthrough");
    },
  });
}
