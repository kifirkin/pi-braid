/**
 * Ring health types: the shared public contract of the read-only health
 * surface, imported by the ring reader, the route reader and the renderer.
 */

import type {
  RouteFailbackRecord,
  RouteProbeRecord,
  RouteState,
} from "./route-state";

// Types

/** One key's persisted health, by hash. Never the key value. */
export interface RingHealthEntry {
  exhausted: boolean;
  exhaustedAt: number;
  retryCount: number;
  /**
   * Pid that recorded the exhaustion (key-ring.ts persists the process id in
   * this field), or null when the file does not carry it.
   */
  exhaustedBy: number | null;
  /** The key's persisted identity. */
  keyHash: string;
}

/** No ring state file, or one this reader cannot trust. */
export interface RingHealthAbsent {
  provider: string;
  present: false;
}

/** The ring state file's summary. Hash-only. */
export interface RingHealthPresent {
  provider: string;
  present: true;
  rev: number;
  savedAt: number;
  activeIndex: number;
  entries: RingHealthEntry[];
}

export type RingHealth = RingHealthAbsent | RingHealthPresent;

/** Where to read a ring file from. */
export interface RingHealthOptions {
  /**
   * Directory holding `.key-ring-state-<provider>.json`. Defaults to the
   * pi agent directory under $HOME (the same base the writer uses).
   */
  stateDir?: string;
  /** Explicit ring state-file path; wins over `stateDir` + provider id. */
  file?: string;
}

/** One route's ring summary plus the facts the route store already holds. */
export interface RouteHealth {
  provider: string;
  ring: RingHealth;
  lastProbe: RouteProbeRecord | null;
  deathClass: string | null;
  deathAt: number;
  failback: RouteFailbackRecord | null;
  warmModels: string[];
}

/** How `routeHealth` decides which routes to report and where to read. */
export interface RouteHealthOptions {
  /** Directory holding the ring files; see `RingHealthOptions.stateDir`. */
  stateDir?: string;
  /**
   * Route ids to summarize. The default set is discovered: the routes the
   * route store already carries, plus the providers with a ring file in
   * `stateDir`. Ids named here are always included.
   */
  providers?: readonly string[];
  /**
   * The route document to summarize. Defaults to the route store's own reader
   * (`readRouteState`), which resolves its file from $HOME; a caller holding
   * the document (or pointing somewhere else) passes it in.
   */
  routeState?: RouteState;
}

/**
 * The window a recorded death is judged against, handed in by the caller that
 * already resolved it: the SAME `braid.providers.probeFreshnessMs` the router's
 * death gate is built with (`freshnessMs`), so the surface and the gate cannot
 * disagree about which deaths act. Required, because a renderer that prints a
 * death without stating whether it still holds is the defect this parameter
 * exists to make impossible. The age rule itself is the gate's (`deathInForce`).
 */
export interface DeathFreshness {
  /** How long (ms) a recorded death stays in force; `<= 0` ⇒ none does. */
  freshnessMs: number;
  /** Clock for the age test; defaults to `Date.now()`. */
  now?: number;
}
