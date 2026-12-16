/**
 * `braid/auto`: one selectable model whose router reads braid's existing health
 * surface and answers each request with a physical model and a thinking level.
 *
 * Why a virtual model: without one, the per-spawn route decision (which
 * provider this turn runs on) is made by hand against the same ring/route
 * state this package persists. A virtual model moves that decision to the
 * one place pi asks for it — a `ModelRouteRequest` — so the route order, the
 * ring health and the recorded route deaths decide per request instead of
 * per spawn.
 *
 * Placement: the selection policy (order, ring, death, level) lives here as
 * pure functions over an injected `RouteHealthSnapshot`; this module reads no
 * file, owns no state and names no provider. The composition root (index.ts)
 * builds the snapshot from the readers this package already ships
 * (`readRouteState`, `routeHealth`) and hands it over as data, so the policy is
 * testable offline and the I/O stays in one place. Provider ids, the route
 * table and the logical base model all arrive through `AutoRouterDeps`.
 *
 * Three invariants the policy enforces:
 *  - The logical base model id is never the virtual model's own id: a request
 *    with no previous physical model resolves its base through
 *    `resolveLogicalBaseModelId`, which derives one from the route table.
 *  - A route is picked only when its ring reports a usable key AND its recorded
 *    route state is not a fresh death. A route whose ring state file is absent
 *    has never recorded an exhaustion, so it fails open (matching the auxiliary
 *    path's `routeUsable`).
 *  - The thinking level is resolved against the TARGET model's own
 *    `thinkingLevelMap`, never by comparing the mapped provider strings. pi's
 *    two canonical names for the top bucket (`xhigh`, `max`) are treated as one
 *    bucket, so a pinned ceiling survives a route switch onto a model that
 *    spells that bucket with the other name.
 *
 * @module
 */

export {
  CANONICAL_THINKING_LEVELS,
  resolveThinkingLevel,
  supportedThinkingLevels,
} from "./virtual-router-thinking";
export type {
  CanonicalThinkingLevel,
  ThinkingProfile,
} from "./virtual-router-thinking";

export {
  deathInForce,
  resolveRouteModelId,
  routeDead,
  routeHealthy,
  routeServesModelId,
  routeSpent,
  selectAnyRoute,
  selectRetryRoute,
  selectRouteByHealth,
} from "./virtual-router-health";
export type {
  RetryOptions,
  RouteHealthEntry,
  RouteHealthOptions,
  RouteHealthSnapshot,
  RouteRingHealth,
  RouteSelection,
  SelectOptions,
} from "./virtual-router-health";

export { scopeProblem } from "./virtual-router-scope";

export {
  AUTO_MODEL_ID,
  HEALTH_CACHE_MS,
  buildRoute,
  registerAutoRouter,
  requestedLevel,
  resolveLogicalBaseModelId,
} from "./virtual-router-register";
export type {
  AutoRouteState,
  AutoRouterDeps,
  RouterRequest,
} from "./virtual-router-register";
