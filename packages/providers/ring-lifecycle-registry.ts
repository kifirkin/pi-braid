/**
 * The route registration table and the ring-resolution seam: provider ids,
 * the default gateway ring, route registration and lookup by provider or
 * model id, the auxiliary routeUsable question, and the module-load default
 * route fallback. Owns the registeredRoutes map and the built-in
 * veniceKeyRing.
 */

import { createKeyRing } from "./key-ring";
import { createThrottledLogger } from "./log";
import { SHAPE_DEATH_CLASS } from "./ring-lifecycle-classify";
import type { RouteConfig, RouteProbe } from "./ring-lifecycle-config";
import { readProvidersSettingsFromSettings } from "./ring-lifecycle-settings";
import { readRouteState } from "./route-state";

// Key Rings
// Each provider gets its own key ring with exponential backoff.
// Keys are loaded from env vars: ${prefix}_P0..P9 with fallback to ${prefix}.
// Exhausted-key state persists to ~/.pi/agent/.key-ring-state-{name}.json so
// restarts skip known-dead keys instead of retrying them and hitting the same
// 403 that pi-core won't auto-retry.

/**
 * Provider ids this package owns: the `agent-zero` gateway route's id and the `braid`
 * virtual namespace of the health-routed `auto` entry. Stable: owner configs
 * and saved sessions reference them.
 */
export type ProviderId = "agent-zero" | "braid";

export const AGENT_ZERO_ID: ProviderId = "agent-zero";

/**
 * Provider id of the health-routed virtual entry (`braid/auto`). The auto
 * route spans several providers, so the entry does not borrow the gateway
 * route's id: `braid` is this package's own namespace, carries no route and
 * no physical model, and is registered only as the virtual model's provider.
 */
export const BRAID_AUTO_ID: ProviderId = "braid";

/** Env prefix of the gateway route's credential namespace (a route's `keys`). */
export const AGENT_ZERO_KEY_PREFIX = "AGENT_ZERO_API_KEY";

export const veniceKeyRing = createKeyRing({
  prefix: AGENT_ZERO_KEY_PREFIX,
  stateFile: "agent-zero",
  // The ring needs 4+ keys to survive the daily-quota window.
  warnBelowKeyCount: 4,
  // Surface keys-remaining on each rotation info line (no per-request spam).
  healthInRotationInfo: true,
  // Surfaced verbatim so the exhaustion warn is human-readable, not a bare
  // "add keys" line: Venice is a daily-limit account (~5-10$/day), resets
  // 00:00 UTC / 3am local.
  exhaustionNotice:
    "Venice account daily quota ~5-10$/day spent — resets 00:00 UTC / 3am local.",
});

// Route registration seam
// Each route registers here: its ring, its credential namespace (env prefix)
// and its model ids. The agent-zero gateway route registers at module load (its ring is
// a module constant); the venice-direct route and any external providers
// register from index.ts. N routes share one seam, so a turn's key ring is
// always resolved from the registration table — never from object identity or a
// provider-id special case. The test suite registers fixture routes so
// multi-route attribution and the interleaved-turn race keep deterministic
// regression coverage without extra production providers.

export interface RegisteredRoute {
  providerId: string;
  keys: string;
  modelIds: readonly string[];
  models?: Record<string, string>;
  /** Whether a request this route owns takes the Venice payload tweak. */
  venicePayload: boolean;
  probe?: RouteProbe;
  ring: ReturnType<typeof createKeyRing>;
  errorLog: ReturnType<typeof createThrottledLogger>;
}

const registeredRoutes = new Map<string, RegisteredRoute>();

export interface RouteRegistration {
  providerId: string;
  /** Env prefix of this route's credential namespace. */
  keys: string;
  /** Model ids attributed to this ring when an event carries no provider. */
  modelIds: readonly string[];
  /** Optional dead-model-id → this provider's id map (preserved for the engine). */
  models?: Record<string, string>;
  /** Whether a request this route owns takes the Venice payload tweak. */
  venicePayload?: boolean;
  /** Optional non-billable status capability (carried verbatim from the route). */
  probe?: RouteProbe;
  ring: ReturnType<typeof createKeyRing>;
}

/** Register a route (idempotent per providerId). */
export function registerRoute(reg: RouteRegistration): void {
  registeredRoutes.set(reg.providerId, {
    ...reg,
    venicePayload: reg.venicePayload === true,
    errorLog: createThrottledLogger(),
  });
}

/**
 * Drop every registered route. The composition root calls this when the
 * settings carry a `routes` key, right before registering the configured
 * routes: the built-in gateway entry is a FALLBACK, so with an explicit route
 * table the registration table must hold exactly the configured routes. A
 * route the table does not name can then be neither attributed nor rotated to.
 */
export function clearRouteRegistry(): void {
  registeredRoutes.clear();
}

/**
 * Install the built-in gateway route as the registration table's fallback
 * entry. Idempotent, so the composition root may call it on every load with
 * no `routes` key; without the private catalog it is the only route the
 * generic plumbing has to attribute the gateway's model ids with.
 */
export function installDefaultGatewayRoute(): void {
  registerRoute({
    providerId: AGENT_ZERO_ID,
    keys: AGENT_ZERO_KEY_PREFIX,
    modelIds: ["deepseek-v4-pro-0813"],
    venicePayload: true,
    ring: veniceKeyRing,
  });
}

/**
 * Build the key ring for a route: the route's `keys` prefix is handed to
 * createKeyRing verbatim, and the provider id is the ring's state-file name, so
 * cross-process key cooldown state is per-route by construction.
 */
export function createRouteRing(
  route: RouteConfig,
): ReturnType<typeof createKeyRing> {
  return createKeyRing({
    prefix: route.keys,
    stateFile: route.provider,
    healthInRotationInfo: true,
  });
}

/**
 * Register a route whose model surface comes from the owner-private Venice
 * catalog (the gateway and the direct route): the catalog's ids plus the
 * descriptor's own `modelIds` form the attribution set, the descriptor's
 * `models` map is carried WHOLE, and the descriptor's probe rides along. The
 * ring and the resolved payload default stay the caller's, because those are
 * what differ between the catalog routes. Both call sites share this one
 * mapping so a descriptor field cannot reach one catalog route and not the
 * other: the walk resolves a dead turn's model id from the registration table,
 * so a dropped field is a route the walk cannot reach even though the
 * configured table declares it.
 */
export function registerCatalogRoute(
  route: RouteConfig,
  catalogModelIds: readonly string[],
  ring: ReturnType<typeof createKeyRing>,
  venicePayload: boolean,
): void {
  registerRoute({
    providerId: route.provider,
    keys: route.keys,
    modelIds: [...catalogModelIds, ...(route.modelIds ?? [])],
    models: route.models,
    probe: route.probe,
    venicePayload,
    ring,
  });
}

// Ring Resolution
// Each event resolves the key ring it belongs to from ITS OWN payload — never
// from a module-global last-writer-wins tracker (see module doc for the race).
//
// The provider's model catalog (Venice's models) is owner-private and ships
// only in the source tree (excluded from the public repo), so model-id
// attribution consults the registration table's model surface instead of a
// request-path model-id literal.
//
// Identity available per event (verified in the shipped pi dist):
//   - before_provider_request: request body (payload.model)
//   - message_end: full AssistantMessage (message.provider / message.model) —
//     pi-agent-core's error-path failureMessage is built with provider/model
//     from the active model; the success path forwards the stream's final
//     AssistantMessage.
//   - after_provider_response: ONLY {type, status, headers} — no model id, no
//     request id (pi-core's core/sdk.js onResponse emits exactly those three
//     fields and drops the request's model). It can never attribute a key ring;
//     see handleAfterProviderResponse below.

// The agent-zero gateway route is installed as the table's FALLBACK: only while the
// settings carry no `routes` key, so an explicit route table never inherits a
// route the table does not name. The composition root re-checks the same policy
// on every load (it clears the table when `routes` is set, and reinstalls the
// fallback when it is not), which is what makes a settings change across a
// reload take effect even when this module is not re-imported. Model-only
// attribution below consults this table.
if (!readProvidersSettingsFromSettings().routesConfigured) {
  installDefaultGatewayRoute();
}

export function resolveRingForModelId(
  modelId: string,
): ReturnType<typeof createKeyRing> | null {
  return resolveRingMetaForModelId(modelId)?.ring ?? null;
}

/** Ring + its logging context, resolved together so attribution never desyncs
 * from the throttled logger or the provider label used in log lines. */
export interface RingMeta {
  ring: ReturnType<typeof createKeyRing>;
  providerId: string;
  errorLog: ReturnType<typeof createThrottledLogger>;
  modelIds: readonly string[];
}

function metaOf(route: RegisteredRoute): RingMeta {
  return {
    ring: route.ring,
    providerId: route.providerId,
    errorLog: route.errorLog,
    modelIds: route.modelIds,
  };
}

/**
 * Whether a route's model surface covers a model id: the descriptor's explicit
 * ids plus both sides of its `models` map. A value is the provider id a
 * redirected turn arrives with; a key is a dead id the walk resolves through
 * that map and serves. The walk and the seam read the same table, so this
 * predicate must answer both, or one consumer parks a pair the other proceeds
 * with.
 */
function routeServesModelId(route: RegisteredRoute, modelId: string): boolean {
  if (route.modelIds.includes(modelId)) return true;
  if (!route.models) return false;
  return (
    Object.hasOwn(route.models, modelId) ||
    Object.values(route.models).includes(modelId)
  );
}

/** The route a model id is attributed to; the first registration wins. */
export function resolveRouteForModelId(
  modelId: string,
): RegisteredRoute | null {
  if (!modelId) return null;
  for (const route of registeredRoutes.values()) {
    if (routeServesModelId(route, modelId)) return route;
  }
  return null;
}

function resolveRingMetaForModelId(modelId: string): RingMeta | null {
  const route = resolveRouteForModelId(modelId);
  return route ? metaOf(route) : null;
}

/**
 * Resolve the route a message_end AssistantMessage belongs to, from its own
 * fields: the registration table is the single authority (no provider-id
 * special case, no ring object identity). A provider field that names no
 * registered route falls back to model-id attribution.
 */
/** Look up a registered route by provider id. */
export function getRegisteredRoute(
  providerId: string,
): RegisteredRoute | undefined {
  return registeredRoutes.get(providerId);
}

export function resolveRingMetaForMessage(
  provider: unknown,
  model: unknown,
): RingMeta | null {
  if (typeof provider === "string") {
    const route = registeredRoutes.get(provider);
    if (route) return metaOf(route);
  }
  if (typeof model === "string") return resolveRingMetaForModelId(model);
  return null;
}

/** Resolve the ring a message_end AssistantMessage belongs to, from its own fields. */
export function resolveRingForMessage(
  provider: unknown,
  model: unknown,
): ReturnType<typeof createKeyRing> | null {
  return resolveRingMetaForMessage(provider, model)?.ring ?? null;
}

/**
 * Injected clock and freshness bound for {@link routeUsable}. Production
 * callers pass neither (settings supply the bound, Date.now the clock); tests
 * pass both so the answer is deterministic.
 */
export interface RouteUsableDeps {
  now?: () => number;
  probeFreshnessMs?: number;
}

/**
 * The auxiliary path's one question on this seam: can this (model id, provider)
 * pair serve a request right now?
 *
 * Core cannot redirect an auxiliary call the way the walk redirects a turn, so
 * the next call has to know the pair is unusable and skip it. The answer is
 * false only when the pair resolves to a configured route that serves the model
 * id and either has no usable key or carries a fresh request-shape death for
 * that model id. Every other case is true: no route owns the pair, the route
 * does not serve the id, or the freshness bound is off. That is the fail-open
 * contract: a missing or unreadable state file can never disable auxiliary
 * calls.
 */
export function routeUsable(
  modelId: string,
  providerId: string | undefined,
  deps: RouteUsableDeps = {},
): boolean {
  if (!modelId) return true; // nothing to answer about
  const route =
    typeof providerId === "string" && providerId
      ? (registeredRoutes.get(providerId) ?? null)
      : resolveRouteForModelId(modelId);
  // No configured route owns the pair: a built-in provider, or an id no route
  // serves. The seam has nothing to say, so the call proceeds as before.
  if (!route) return true;
  if (!routeServesModelId(route, modelId)) return true;
  // The ring's own selection answer: a route with no key servable now (every
  // key spent and still inside its backoff window) is unusable for the next
  // auxiliary call exactly as it is for the next turn, and a key whose window
  // has elapsed keeps the route usable.
  if (!route.ring.canServeNow()) return false;
  // The recorded request-shape death, on the same bound the walk consumes.
  // `<= 0` is the explicit off switch shared with probe steering, so the death
  // leg is ignored and only the ring's health decides.
  const freshnessMs =
    deps.probeFreshnessMs ??
    readProvidersSettingsFromSettings().probeFreshnessMs;
  if (freshnessMs <= 0) return true;
  const now = deps.now ?? Date.now;
  const entry = readRouteState().routes[route.providerId];
  if (
    entry?.deathClass === SHAPE_DEATH_CLASS &&
    entry.deathModelId === modelId &&
    entry.deathAt > 0 &&
    now() - entry.deathAt < freshnessMs
  ) {
    return false;
  }
  return true;
}

// Test Observability
// Exported for the deterministic provider-race regression test
// (test/provider-race.test.mjs). Wire-only for the extension itself.

export function getKeyRingStatusForTest(
  provider: string,
): { usable: number; total: number } | null {
  const ring = registeredRoutes.get(provider)?.ring ?? null;
  if (!ring) return null;
  const s = ring.getStatus();
  return { usable: s.usable, total: s.total };
}

/** Registered route ids in registration order (test observability). */
export function listRouteIdsForTest(): string[] {
  return [...registeredRoutes.keys()];
}

/** Registered route's keys prefix, model ids, model map, payload flag and probe (test observability). */
export function getRouteRegistrationForTest(provider: string): {
  providerId: string;
  keys: string;
  modelIds: readonly string[];
  models?: Record<string, string>;
  venicePayload: boolean;
  probe?: RouteProbe;
} | null {
  const route = registeredRoutes.get(provider);
  if (!route) return null;
  return {
    providerId: route.providerId,
    keys: route.keys,
    modelIds: route.modelIds,
    models: route.models,
    venicePayload: route.venicePayload,
    probe: route.probe,
  };
}

/**
 * Test-only hook: the key the NEXT request would select right now (the same
 * call auth.apiKey.resolve makes at request time). Lets the self-heal fixture
 * assert that a 403 on key 0 rotates to key 1 for the next request.
 */
export function getActiveKeyForTest(provider: string): string | null {
  const ring = registeredRoutes.get(provider)?.ring ?? null;
  return ring ? ring.getActiveKey() : null;
}
