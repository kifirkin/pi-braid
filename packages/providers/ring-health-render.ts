/**
 * The renderer: pure projections of a route-health report onto key-free
 * summaries and the text the `ring_health` tool prints.
 */

import { formatRotationSection } from "./rotation-census";
import type { RotationCensus } from "./rotation-census";
import type {
  DeathFreshness,
  RingHealth,
  RouteHealth,
} from "./ring-health-types";
import { deathInForce } from "./virtual-router";

// Rendering
//
// Two pure projections of a `routeHealth` report, for the `ring_health` tool:
// `summarizeRouteHealth` drops every key identity and keeps the counts and
// timestamps, and `formatRingHealth` renders those facts as text. The text is
// therefore hash-free by construction. It cannot carry a field the summary
// does not have, which is the property the tool's "no key material" promise
// rests on.
//
// The text's first line is the route preference order, handed in by the caller
// that owns the route table (the same array the rotation engine is built from).
// It is not discoverable here: the report's own order is the union of
// route-state keys and ring files on disk, and a union carries no preference.
// The renderer prints the names it is given, first to last, and learns nothing
// about where they come from.
//
// A recorded death is also currency-tagged: `deathExpired` says the router's
// own freshness gate would not act on it, and the text marks that `(expired)`.
// The window is settings, not a fact of the state files, so it is not known
// here: the caller that resolved it hands it in (`DeathFreshness`), the same
// resolved value the router is built with.

/** One key's health, identity-free. */
export interface RingEntrySummary {
  exhausted: boolean;
  exhaustedAt: number;
  retryCount: number;
}

/** A ring's counts and clock, identity-free. */
export type RingSummary =
  | { present: false }
  | {
      present: true;
      rev: number;
      savedAt: number;
      activeIndex: number;
      usable: number;
      total: number;
      entries: RingEntrySummary[];
    };

/** The route store's facts about one route, narrowed to what is printed. */
export interface RouteSummary {
  state: string;
  headroomPct: number | null;
  remainingUsd: number | null;
  resetAt: number | null;
  reason: string | null;
  /** The recorded death class, or null when the store has no death. */
  deathClass: string | null;
  /** Epoch ms of the recorded death; 0 when there is none. */
  deathAt: number;
  /**
   * A death is recorded but the router's gate would ignore it (older than the
   * window, untimed, or the window switched off). False when there is no death
   * at all, so `(expired)` never describes a route with nothing recorded.
   */
  deathExpired: boolean;
}

/** What one route reports, with every key identity dropped. */
export interface RouteHealthSummary {
  provider: string;
  ring: RingSummary;
  /** The recorded probe snapshot, or null when the store has none. */
  route: RouteSummary | null;
}

const RING_HEALTH_HEADER =
  "ring health (read-only: no probe, no rotation, no provider request, no write)";

/** Prefix of the preference-order line. */
const ROUTE_ORDER_PREFIX = "route order (preference):";

/**
 * Project a `routeHealth` report onto counts, timestamps and route state.
 * The mapping is field-by-field into new objects: `keyHash` has no seat here,
 * so a consumer holding only this output cannot print or persist one.
 */
export function summarizeRouteHealth(
  routes: readonly RouteHealth[],
  freshness: DeathFreshness,
): RouteHealthSummary[] {
  return routes.map((route) => ({
    provider: route.provider,
    ring: summarizeRing(route.ring),
    // A route with a probe OR a recorded death has facts to show; a route with
    // neither stays null so an untouched route prints no `route:` part.
    route:
      route.lastProbe || route.deathClass
        ? summarizeRoute(route, freshness)
        : null,
  }));
}

/**
 * The tool's text report: the configured route order, the header, one line per
 * route, the rotation census, one summary line. Pure, so same facts in means
 * same text out: the extension handler stays a call and the test can pin the
 * rendering without loading pi. `freshness` is the window a recorded death is
 * judged against; see `DeathFreshness`. `order` is the configured preference
 * order - route ids, first to last - which the caller owns and this renderer
 * only prints. `census` is the rotation record, handed in as data for the same
 * reason: the reader lives beside the census writer, and this renderer prints
 * the section without knowing the file's schema. The summary line stays last.
 */
export function formatRingHealth(
  routes: readonly RouteHealth[],
  freshness: DeathFreshness,
  order: readonly string[],
  census: RotationCensus,
): string {
  const summaries = summarizeRouteHealth(routes, freshness);
  const lines = [formatRouteOrderLine(order), RING_HEALTH_HEADER];
  for (const summary of summaries) lines.push(formatRouteLine(summary));
  lines.push(formatRotationSection(census));
  lines.push(formatSummaryLine(summaries));
  return lines.join("\n");
}

/**
 * The preference order as one line, first to last. An empty order names no
 * route: the line says the order is empty rather than borrowing a name from the
 * report, because a set of reported routes is not a preference between them.
 */
function formatRouteOrderLine(order: readonly string[]): string {
  if (order.length === 0) return `${ROUTE_ORDER_PREFIX} none configured`;
  return (
    `${ROUTE_ORDER_PREFIX} ${order.join(" > ")};` +
    " a fresh session starts at the first healthy route"
  );
}

function summarizeRing(ring: RingHealth): RingSummary {
  if (!ring.present) return { present: false };
  let usable = 0;
  const entries: RingEntrySummary[] = ring.entries.map((entry) => {
    if (!entry.exhausted) usable++;
    return {
      exhausted: entry.exhausted,
      exhaustedAt: entry.exhaustedAt,
      retryCount: entry.retryCount,
    };
  });
  return {
    present: true,
    rev: ring.rev,
    savedAt: ring.savedAt,
    activeIndex: ring.activeIndex,
    usable,
    total: entries.length,
    entries,
  };
}

function summarizeRoute(
  route: RouteHealth,
  freshness: DeathFreshness,
): RouteSummary {
  const probe = route.lastProbe;
  return {
    state: probe?.state ?? "no probe",
    headroomPct: probe?.headroomPct ?? null,
    remainingUsd: probe?.remainingUsd ?? null,
    resetAt: probe?.resetAt ?? null,
    reason: probe?.reason ?? null,
    deathClass: route.deathClass,
    deathAt: route.deathAt,
    deathExpired:
      route.deathClass !== null &&
      !deathInForce(route.deathClass, route.deathAt, freshness),
  };
}

/** `<provider>  ring: …  route: …` — one line, the route part only when known. */
function formatRouteLine(summary: RouteHealthSummary): string {
  const route = summary.route ? `  route: ${formatRoute(summary.route)}` : "";
  return `${summary.provider}  ring: ${formatRing(summary.ring)}${route}`;
}

function formatRing(ring: RingSummary): string {
  if (!ring.present) return "no ring state";
  const keys =
    ring.total === 0
      ? "keys none"
      : `keys [${ring.entries.map(formatEntry).join(" | ")}]`;
  return (
    `rev ${ring.rev} saved ${formatLocalTime(ring.savedAt)}` +
    ` active #${ring.activeIndex} usable ${ring.usable}/${ring.total} ${keys}`
  );
}

/** `#i usable`, or `#i exhausted <when> retries <n>`. */
function formatEntry(entry: RingEntrySummary, index: number): string {
  if (!entry.exhausted) return `#${index} usable`;
  return (
    `#${index} exhausted ${formatLocalTime(entry.exhaustedAt)}` +
    ` retries ${entry.retryCount}`
  );
}

function formatRoute(route: RouteSummary): string {
  const headroom =
    route.headroomPct === null
      ? "headroom -"
      : `headroom ${route.headroomPct}%`;
  const remaining =
    route.remainingUsd === null
      ? "remaining -"
      : `remaining $${route.remainingUsd.toFixed(2)}`;
  const reset =
    route.resetAt === null
      ? "reset none"
      : `reset ${formatLocalTime(route.resetAt)}`;
  const reason = route.reason === null ? "" : ` reason "${route.reason}"`;
  const death =
    route.deathClass === null
      ? ""
      : ` death ${route.deathClass} ${formatLocalTime(route.deathAt)}` +
        (route.deathExpired ? " (expired)" : "");
  return `${route.state} ${headroom} ${remaining} ${reset}${reason}${death}`;
}

function formatSummaryLine(summaries: readonly RouteHealthSummary[]): string {
  let withRing = 0;
  let usable = 0;
  let total = 0;
  for (const summary of summaries) {
    if (!summary.ring.present) continue;
    withRing++;
    usable += summary.ring.usable;
    total += summary.ring.total;
  }
  return (
    `summary: routes ${summaries.length}, with ring state ${withRing},` +
    ` keys usable ${usable}/${total}`
  );
}

/**
 * Local wall-clock `YYYY-MM-DD HH:MM:SS`, built from the Date getters rather
 * than a locale format so the line reads the same on every host. A zero
 * timestamp is the absence the state files default to, not 1970.
 */
function formatLocalTime(ms: number): string {
  if (!ms) return "unknown";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    ` ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}
