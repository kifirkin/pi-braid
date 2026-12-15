/**
 * Per-route skip predicates and throttled skip diagnostics for the rotation
 * walk: fresh probe-unavailable verdicts, fresh request-shape deaths and
 * fresh capacity deaths, each with its own per-route throttled sink. Owns the
 * three skip-log maps.
 */

import { createThrottledLogger } from "./log";
import {
  MODEL_CAPACITY_DEATH_CLASS,
  SHAPE_DEATH_CLASS,
} from "./ring-lifecycle-classify";
import type { RouteDeathVerdict } from "./ring-lifecycle-rotation-shared";
import type { RouteProbeVerdict } from "./ring-lifecycle-settings";

/**
 * One throttled sink per skipped route: a route skipped again inside the
 * throttle window is silent, while two different routes never suppress each
 * other. Bounded by the route table, and a route id never leaves the table.
 */
const probeSkipLogs = new Map<
  string,
  ReturnType<typeof createThrottledLogger>
>();

/**
 * Whether a recorded verdict says this route must not be engaged NOW: it was
 * measured `unavailable` and the measurement is younger than the bound. Every
 * other reading — `ok`, `degraded`, no record, a stale record, or a bound of
 * `0`/less — leaves the route exactly as eligible as it was before.
 */
export function isMeasuredUnavailable(
  verdict: RouteProbeVerdict | undefined,
  at: number,
  probeFreshnessMs: number,
): verdict is RouteProbeVerdict {
  if (probeFreshnessMs <= 0) return false; // the explicit off switch
  if (!verdict || verdict.state !== "unavailable") return false;
  return at - verdict.at < probeFreshnessMs;
}

/**
 * Report one probe skip through the EXISTING throttled log channel (no new
 * surface): names the route and the recorded reason, and repeats inside the
 * window are silent — a walk that skips on every attempt still writes once.
 */
export function reportProbeSkip(
  routeId: string,
  verdict: RouteProbeVerdict,
  at: number,
  probeFreshnessMs: number,
): void {
  let log = probeSkipLogs.get(routeId);
  if (!log) {
    log = createThrottledLogger();
    probeSkipLogs.set(routeId, log);
  }
  log.occurrence(
    "info",
    "providers/provider-rotation",
    `[pi-braid-providers] ${routeId} passed over: its recorded probe measured it unavailable` +
      `${verdict.reason ? ` (${verdict.reason})` : ""} and that verdict is still fresh ` +
      `(${at - verdict.at}ms old, freshness bound ${probeFreshnessMs}ms). ` +
      `Routes measured only degraded, and routes with no recorded probe, stay eligible.`,
  );
}

/**
 * One throttled sink per route that rejected a request, same channel and same
 * per-route isolation as the probe-skip sinks above: a route skipped again
 * inside the throttle window is silent, two different routes never suppress
 * each other, and the map is bounded by the route table.
 */
const shapeSkipLogs = new Map<
  string,
  ReturnType<typeof createThrottledLogger>
>();

/**
 * The capacity-skip channel, throttled per route for the same reason: a walk
 * that passes the same route over on every turn of a long request would
 * otherwise repeat the line each time.
 */
const capacitySkipLogs = new Map<
  string,
  ReturnType<typeof createThrottledLogger>
>();

/**
 * Whether a recorded death says this route refused the SAME request: a shape
 * death for the same model id and the same HTTP status, younger than the bound.
 * Every other reading — another class, another request, no record, a stale
 * record, or a bound of `0`/less — leaves the route exactly as eligible as
 * before.
 */
export function isFreshShapeDeath(
  death: RouteDeathVerdict | undefined,
  at: number,
  freshnessMs: number,
  modelId: string,
  status: number,
): death is RouteDeathVerdict {
  if (freshnessMs <= 0) return false; // the same explicit off switch
  if (!death || death.class !== SHAPE_DEATH_CLASS) return false;
  if (death.modelId !== modelId || death.status !== status) return false;
  return at - death.at < freshnessMs;
}

/**
 * Report one shape-death skip through the same throttled channel as the probe
 * skip: names the route, the request it rejected and the freshness bound, and
 * repeats inside the window are silent.
 */
export function reportShapeSkip(
  routeId: string,
  death: RouteDeathVerdict,
  at: number,
  freshnessMs: number,
): void {
  let log = shapeSkipLogs.get(routeId);
  if (!log) {
    log = createThrottledLogger();
    shapeSkipLogs.set(routeId, log);
  }
  log.occurrence(
    "info",
    "providers/provider-rotation",
    `[pi-braid-providers] ${routeId} passed over: it rejected this request ` +
      `(HTTP ${death.status ?? "4xx"} for ${death.modelId ?? "this model"}) ` +
      `${at - death.at}ms ago and that verdict is still fresh ` +
      `(freshness bound ${freshnessMs}ms). A rejection older than the bound, one ` +
      `for another model id or status, and a route with no record stay eligible.`,
  );
}

/**
 * Whether a recorded death says this route could not serve the SAME model id for
 * capacity, inside the class's own (short) bound. A death of another class,
 * another model id, no record at all, or one past the bound leaves the route as
 * eligible as before. No status component: the same refusal arrives 429, 403 or
 * 503 depending on the edge, so requiring a status match would let a route be
 * asked again the moment the gateway changed its spelling.
 */
export function isFreshCapacityDeath(
  death: RouteDeathVerdict | undefined,
  at: number,
  freshnessMs: number,
  modelId: string,
): death is RouteDeathVerdict {
  if (freshnessMs <= 0) return false; // the same explicit off switch
  if (!death || death.class !== MODEL_CAPACITY_DEATH_CLASS) return false;
  if (death.modelId !== modelId) return false;
  return at - death.at < freshnessMs;
}

/**
 * Report one capacity-death skip through the same throttled channel as the
 * other skips: names the route, the model id the cell refused and the bound it
 * is held to, and repeats inside the window are silent.
 */
export function reportCapacitySkip(
  routeId: string,
  death: RouteDeathVerdict,
  at: number,
  freshnessMs: number,
): void {
  let log = capacitySkipLogs.get(routeId);
  if (!log) {
    log = createThrottledLogger();
    capacitySkipLogs.set(routeId, log);
  }
  log.occurrence(
    "info",
    "providers/provider-rotation",
    `[pi-braid-providers] ${routeId} passed over for ${death.modelId ?? "this model"}: ` +
      `its cell was at capacity ${at - death.at}ms ago and that verdict is still ` +
      `fresh (bound ${freshnessMs}ms). A death for another model id, one older ` +
      `than the bound, and a route with no record stay eligible.`,
  );
}
