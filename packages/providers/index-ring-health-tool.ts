/**
 * The read-only `ring_health` tool registration.
 *
 * Split out of index.ts so the entry point keeps its registration surface at
 * the composition root. The route table and freshness window are read through
 * accessors the caller passes in: they resolve the load-time settings lazily,
 * exactly as the inline closure did.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  formatRingHealth,
  routeHealth,
  summarizeRouteHealth,
} from "./ring-health.js";
import { readRotationCensus } from "./rotation-census.js";
import type { RouteConfig } from "./ring-lifecycle";

/**
 * Register the read-only ring/route health tool on pi. `getRoutes` and
 * `getFreshnessMs` are read when the tool executes, not when it is
 * registered.
 */
export function registerRingHealthTool(
  pi: ExtensionAPI,
  getRoutes: () => readonly RouteConfig[],
  getFreshnessMs: () => number,
): void {
  // Read-only ring/route health tool
  // The durable answer to "how many keys has each ring got left, and when
  // does the exhausted one come back?" without opening the state files by
  // hand. Read-only by construction, in three layers: ring-health.ts reads and
  // never writes (no lock, no temp file, no migration), the handler adds no
  // probe, no rotation and no provider request, and the rendered text comes
  // from a summary that copies counts and timestamps only - a key hash has no
  // seat in the output, so it cannot leak into the session log. The death
  // marker is no second opinion either: the window is the resolved setting the
  // router is built with, and the age rule is the router's own predicate.
  pi.registerTool({
    name: "ring_health",
    exposure: "deferred",
    label: "Ring health",
    promptSnippet: "Show key-ring and route health (read-only)",
    description:
      "Report the health of the LLM key rings and routes: per provider, the " +
      "ring revision, save time, active key index, usable/total key counts " +
      "and each key's exhausted/usable state with its exhaustion time and " +
      "retry count, plus the route's last recorded probe state, headroom, " +
      "remaining balance and reset time, and a recorded death with whether " +
      "the freshness window still makes it act, plus the configured route " +
      "order (preference), first to last, plus a rotation census for the " +
      "last 7 days: total rotations, then counts by failure class and by " +
      "route pair. Counts and timestamps only - " +
      "never key material. Strictly read-only: no probe, no rotation, no " +
      "provider request, no write to any state file.",
    parameters: Type.Object({}),
    execute: async () => {
      const health = routeHealth();
      // The same resolved window the rotation engine's death gate walks with
      // (see registerAutoRouter below), so the surface and the gate agree.
      const freshness = { freshnessMs: getFreshnessMs() };
      // The order line states the configured route table - the array the
      // rotation engine is built from (array order IS the rotation order,
      // see registerAutoRouter below). The report's own order is a union of
      // route-state keys and ring files, which is not a preference order.
      const order = getRoutes().map((route) => route.provider);
      return {
        content: [
          {
            type: "text" as const,
            text: formatRingHealth(
              health,
              freshness,
              order,
              readRotationCensus(),
            ),
          },
        ],
        details: { routes: summarizeRouteHealth(health, freshness) },
      };
    },
  });
}
