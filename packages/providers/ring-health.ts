/**
 * Read-only health surface over the key-ring and route-state files.
 *
 * Two stores already record what a session learns about keys and routes:
 * key-ring.ts persists per-key cooldown state to
 * `~/.pi/agent/.key-ring-state-{provider}.json`, and route-state.ts remembers
 * what each route was last observed to be in
 * `~/.pi/agent/.provider-route-state.json`. Until now only the writers read
 * the files back. This module is the reader: it summarizes both for a human or
 * a consumer script, carrying no key material and mutating nothing.
 *
 * Placement: pure mechanism, beside the code whose schemas it reads. It knows
 * the ring file's naming convention and both documents' shapes because it
 * lives with the writers; it knows NO provider id, because every id arrives as
 * an argument or is discovered from the files themselves. It never writes,
 * locks or migrates: the stores own exactly one write protocol, and a second
 * writer is the class of bug this reader must not become.
 *
 * Secret discipline: the ring file is hash-only by construction (key-ring.ts
 * persists `hash`, never the key value). This reader copies that field and the
 * plain counters around it, so a value the ring never wrote cannot surface
 * here.
 *
 * Read discipline, kept identical to route-state.ts's: an absent file is the
 * normal empty state and stays silent; a malformed, partial or wrong-version
 * file yields `present: false` plus exactly ONE throttled diagnostic, never a
 * throw.
 *
 * One publication lives here too ("Exhausted-route publication"): the routes
 * whose every key is spent, as a record in a process-global slot that core
 * reads. It is not a second writer: no file, no lock, no revision, no key
 * material, only counts and one clock. The read-only claim above, which is
 * about the two state files, holds unchanged.
 *
 * The implementation lives in the sibling `ring-health-*.ts` modules
 * (`ring-health-types.ts` the public types, `ring-health-read.ts` state-file
 * path resolution and the ring-file reader, `ring-health-route.ts` the route
 * report, `ring-health-exhaustion.ts` the exhausted-route publication,
 * `ring-health-render.ts` the key-free summaries and the tool text); this
 * file is the entry point re-exporting the module's public surface.
 *
 * @module
 */

export type {
  DeathFreshness,
  RingHealth,
  RingHealthAbsent,
  RingHealthEntry,
  RingHealthOptions,
  RingHealthPresent,
  RouteHealth,
  RouteHealthOptions,
} from "./ring-health-types";

export { ringHealth } from "./ring-health-read";

export { routeHealth } from "./ring-health-route";

export {
  ROUTE_EXHAUSTION_SLOT_KEY,
  clearRouteExhaustion,
  publishRouteExhaustion,
  readRouteExhaustion,
} from "./ring-health-exhaustion";
export type {
  RingStatusCounts,
  RouteExhaustionState,
} from "./ring-health-exhaustion";

export { formatRingHealth, summarizeRouteHealth } from "./ring-health-render";
export type {
  RingEntrySummary,
  RingSummary,
  RouteHealthSummary,
  RouteSummary,
} from "./ring-health-render";
