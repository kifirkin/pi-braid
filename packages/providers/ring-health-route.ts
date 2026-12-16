/**
 * The route reader: each route's ring summary joined with the facts the route
 * store already holds, over the union of named routes, stored routes and ring
 * files on disk.
 */

import { readRouteState } from "./route-state";
import type { RouteHealth, RouteHealthOptions } from "./ring-health-types";
import {
  defaultStateDir,
  ringHealth,
  ringProvidersIn,
} from "./ring-health-read";

// Route read

/**
 * Every route's ring summary plus the facts the route store already holds.
 * The route set is the union of the ids the caller names, the routes the route
 * document carries, and the providers with a ring file in `stateDir`. A route
 * with no recorded state still reports its ring (and empty facts); a route
 * with no ring file still reports its recorded facts. Never throws.
 */
export function routeHealth(opts: RouteHealthOptions = {}): RouteHealth[] {
  const stateDir = opts.stateDir ?? defaultStateDir();
  const routeState = opts.routeState ?? readRouteState();

  const providers = new Set<string>(opts.providers ?? []);
  for (const id of Object.keys(routeState.routes)) providers.add(id);
  for (const id of ringProvidersIn(stateDir)) providers.add(id);

  return [...providers].map((provider) => {
    const entry = routeState.routes[provider];
    return {
      provider,
      ring: ringHealth(provider, stateDir ? { stateDir } : {}),
      lastProbe: entry?.lastProbe ? { ...entry.lastProbe } : null,
      deathClass: entry?.deathClass ?? null,
      deathAt: entry?.deathAt ?? 0,
      failback: entry?.failback ? { ...entry.failback } : null,
      warmModels: entry ? [...entry.warmModels] : [],
    };
  });
}
