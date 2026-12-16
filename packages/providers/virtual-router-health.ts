/**
 * virtual-router-health.ts — the route health snapshot and the pure selection
 * policy over it (configured order, ring counts, recorded death, model-id
 * translation).
 *
 * Part of the virtual-router split; re-exported by virtual-router.ts.
 */

// Health snapshot

/** A ring's persisted counts, or null when no state file exists (fail-open). */
export interface RouteRingHealth {
  usable: number;
  total: number;
}

/** One route as the policy sees it: identity, ring counts and route state. */
export interface RouteHealthEntry {
  provider: string;
  /** `null` ⇒ no ring state file: the route has recorded no exhaustion. */
  ring: RouteRingHealth | null;
  deathClass: string | null;
  deathAt: number;
  /** Model id of a request-scoped death; null when the death was not one. */
  deathModelId: string | null;
  /** Extra ids the route serves; the `models` map's keys and values count too. */
  modelIds: readonly string[];
  /** Dead-model-id → this route's own model id. */
  models: Readonly<Record<string, string>>;
}

/** The routes the policy walks, in the configured order (order IS preference). */
export interface RouteHealthSnapshot {
  routes: readonly RouteHealthEntry[];
}

export interface RouteHealthOptions {
  now?: number;
  /** How long a recorded death stays actionable; `<= 0` ignores deaths. */
  freshnessMs?: number;
  /** The model id the death must name to apply, when the death is scoped. */
  modelId?: string | null;
}

/** Whether a route's ring reports no usable key (an absent ring never does). */
export function routeSpent(entry: RouteHealthEntry): boolean {
  return entry.ring !== null && entry.ring.usable <= 0;
}

/**
 * Whether a recorded death still describes its route: a recorded class, a
 * recorded time, a live bound, and an age INSIDE that bound (a death exactly at
 * the bound is out). `freshnessMs <= 0` is the shared off switch (no recorded
 * death acts) and an untimed death (`deathAt <= 0`, the state files' absence)
 * is never in force. Exported because the health renderer (ring-health.ts)
 * marks a route's death with this same rule rather than re-deriving it: a
 * surface and a gate that disagree about which deaths act is the failure this
 * predicate exists to rule out.
 */
export function deathInForce(
  deathClass: string | null,
  deathAt: number,
  options: RouteHealthOptions = {},
): boolean {
  if (deathClass === null || deathAt <= 0) return false;
  const freshnessMs = options.freshnessMs ?? 0;
  if (freshnessMs <= 0) return false;
  const now = options.now ?? Date.now();
  return now - deathAt < freshnessMs;
}

/**
 * Whether a route carries a death that still describes it: in force by
 * `deathInForce`, and, when the death named a model, about the model in hand.
 * `freshnessMs <= 0` is the shared off switch.
 */
export function routeDead(
  entry: RouteHealthEntry,
  options: RouteHealthOptions = {},
): boolean {
  if (!deathInForce(entry.deathClass, entry.deathAt, options)) return false;
  if (
    entry.deathModelId &&
    options.modelId &&
    entry.deathModelId !== options.modelId
  ) {
    return false;
  }
  return true;
}

/** A route the policy will dispatch on: usable key and no fresh death. */
export function routeHealthy(
  entry: RouteHealthEntry,
  options: RouteHealthOptions = {},
): boolean {
  return !routeSpent(entry) && !routeDead(entry, options);
}

/**
 * Whether a route serves a model id, mirroring ring-lifecycle's attribution:
 * an explicitly listed id, a `models` map key (a dead id it can translate) or a
 * `models` map value (the id it served after a redirect).
 */
export function routeServesModelId(
  entry: RouteHealthEntry,
  modelId: string,
): boolean {
  if (!modelId) return false;
  if (entry.modelIds.includes(modelId)) return true;
  return (
    Object.hasOwn(entry.models, modelId) ||
    Object.values(entry.models).includes(modelId)
  );
}

/**
 * The id to dispatch on this route for a logical model id, or null when the
 * route does not serve it. A `models` map translates a shared (dead) id to this
 * route's own id; a route that natively owns the id serves it unchanged.
 */
export function resolveRouteModelId(
  entry: RouteHealthEntry,
  logicalModelId: string | null,
): string | null {
  if (!logicalModelId) return null;
  if (Object.hasOwn(entry.models, logicalModelId)) {
    return entry.models[logicalModelId];
  }
  if (routeServesModelId(entry, logicalModelId)) return logicalModelId;
  return null;
}

/** What the policy picked: the route and the exact id to dispatch on it. */
export interface RouteSelection {
  provider: string;
  modelId: string;
}

export interface SelectOptions extends RouteHealthOptions {
  logicalModelId: string | null;
  /**
   * Registry probe for the (provider, model) pair. Absent ⇒ structural
   * selection only (tests, or a caller with no registry).
   */
  canResolve?: (provider: string, modelId: string) => boolean;
}

function resolvable(
  entry: RouteHealthEntry,
  modelId: string,
  canResolve?: SelectOptions["canResolve"],
): boolean {
  return !canResolve || canResolve(entry.provider, modelId);
}

/**
 * The first route, in configured order, whose ring reports a usable key, whose
 * route state is not a fresh death, and that can serve the logical model id.
 * Null when no route qualifies — the caller decides the last-resort behavior.
 */
export function selectRouteByHealth(
  snapshot: RouteHealthSnapshot,
  options: SelectOptions,
): RouteSelection | null {
  for (const entry of snapshot.routes) {
    const modelId = resolveRouteModelId(entry, options.logicalModelId);
    if (!modelId) continue;
    // The death is scoped by the id this route would be asked for: a route that
    // translates the logical id records the death under the translated id.
    if (!routeHealthy(entry, { ...options, modelId })) continue;
    if (!resolvable(entry, modelId, options.canResolve)) continue;
    return { provider: entry.provider, modelId };
  }
  return null;
}

/**
 * The first route that can resolve the logical model id at all, ignoring health.
 * The last resort when every route reports spent/dead: a dispatch somewhere is
 * more truthful than refusing to route, and the failure then names the real
 * condition instead of the router.
 */
export function selectAnyRoute(
  snapshot: RouteHealthSnapshot,
  options: SelectOptions,
): RouteSelection | null {
  for (const entry of snapshot.routes) {
    const modelId =
      resolveRouteModelId(entry, options.logicalModelId) ??
      options.logicalModelId;
    if (!modelId) continue;
    if (!resolvable(entry, modelId, options.canResolve)) continue;
    return { provider: entry.provider, modelId };
  }
  return null;
}

export interface RetryOptions extends SelectOptions {
  failedProvider: string | null;
  failedModelId: string;
}

/**
 * Retry selection: stay put unless the failed model's route is now spent or
 * dead. When it is, pick the first HEALTHY route (never the failed one) that can
 * serve the failed model id — the same id, translated through that route's
 * `models` map. Null means "stay on the failed model": either its route is
 * healthy again, or no other route can serve it, or the route is unknown.
 */
export function selectRetryRoute(
  snapshot: RouteHealthSnapshot,
  options: RetryOptions,
): RouteSelection | null {
  const failed =
    snapshot.routes.find((r) => r.provider === options.failedProvider) ??
    snapshot.routes.find((r) => routeServesModelId(r, options.failedModelId)) ??
    null;
  if (!failed) return null; // unknown route: nothing observed says move
  if (routeHealthy(failed, { ...options, modelId: options.failedModelId })) {
    return null;
  }
  for (const entry of snapshot.routes) {
    if (entry.provider === failed.provider) continue;
    const modelId = resolveRouteModelId(entry, options.failedModelId);
    if (!modelId) continue;
    if (!routeHealthy(entry, { ...options, modelId: options.failedModelId })) {
      continue;
    }
    if (!resolvable(entry, modelId, options.canResolve)) continue;
    return { provider: entry.provider, modelId };
  }
  return null;
}
