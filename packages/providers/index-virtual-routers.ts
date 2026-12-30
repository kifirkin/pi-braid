/**
 * The health-routed virtual models (`braid/auto` and `opencode-go/auto`)
 * registration: each entry walks the configured route table through the pure
 * router in virtual-router.ts; the collision check reads that provider's own
 * physical model list.
 *
 * Split out of index.ts; returns the load-time skip diagnostics the
 * session_start handler emits once the notify sink exists.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Provider } from "@earendil-works/pi-ai";
import {
  AGENT_ZERO_ID,
  BRAID_AUTO_ID,
  type ProvidersSettings,
  type RouteConfig,
} from "./ring-lifecycle";
import type { VeniceCatalog } from "./venice-catalog.js";
import {
  CANONICAL_THINKING_LEVELS,
  registerAutoRouter,
  resolveThinkingLevel,
} from "./virtual-router";
import {
  CHAIN_VIRTUAL_PROVIDER,
  routeChain,
  type ChainRouterRequest,
} from "./virtual-router-chains";
import { buildAutoRouteSnapshot, buildChainHealthFor } from "./index-glue";

// Provider id of the health-routed virtual entry (`opencode-go/auto`). Unlike
// the route ids this package owns, the
// provider definition is pi-ai's and this build re-points its auth at the
// route's ring, so the literal sits with the composition root's own table
// handling rather than in a route module: the entry exists only when
// `braid.providers.routes` names a provider pi-ai ships, and every physical
// model id the entry's collision check reads comes from that definition,
// never from this file.
const OPENCODE_GO_ID = "opencode-go";

export function registerVirtualRouters(
  pi: ExtensionAPI,
  deps: {
    routes: readonly RouteConfig[];
    builtinCatalog: Map<string, Provider>;
    veniceCatalog: VeniceCatalog | null;
    providersSettings: ProvidersSettings;
  },
): string[] {
  const { routes, builtinCatalog, veniceCatalog, providersSettings } = deps;
  // Health-routed virtual model (`braid/auto`)
  // One selectable model that answers each request with the first healthy route
  // in the configured order, so the per-spawn route decision moves to the one
  // seam pi asks for it. The entry lives under the package's own `braid`
  // namespace because the auto route spans several providers (opencode-go, agent-zero,
  // venice-direct, openrouter); the gateway route keeps its `agent-zero` id
  // for itself. Registered only when this build actually carries the agent-zero route (its
  // catalog exists and the route table names it); the virtual model
  // definition itself carries no limits or input types, so pi reads the
  // physical model it routed to. The skip diagnostics are emitted at
  // session_start, where the notify sink exists.
  const virtualRouterDiagnostics: string[] = [];
  const agentZeroRoutePresent = routes.some(
    (route) => route.provider === AGENT_ZERO_ID,
  );
  if (veniceCatalog && agentZeroRoutePresent) {
    registerAutoRouter(pi, {
      provider: BRAID_AUTO_ID,
      // `braid` is a virtual-only namespace: this package registers no physical
      // model under it, so there is no physical list to consult and nothing
      // this entry could shadow. pi-core itself throws when a virtual id
      // collides with a physical model of the same provider at registration
      // time, so an existing `braid/auto` would fail loudly, never be hidden.
      hasPhysicalModel: () => false,
      readSnapshot: () => buildAutoRouteSnapshot(routes),
      logicalModelId: () => providersSettings.defaultModel,
      freshnessMs: providersSettings.probeFreshnessMs,
      log: (message) => virtualRouterDiagnostics.push(message),
    });
  }

  // Health-routed virtual model (`opencode-go/auto`)
  // The same router, a second seat: a session pinned to a concrete
  // opencode-go model has no failover path while that route keeps rejecting
  // its requests. The entry is registered under the route table's own id
  // and only when that table names the route; the collision check reads the
  // model list of the pi-ai definition this build re-points at the route's
  // ring, so a physical `auto` added upstream would win and this entry skips
  // itself with one diagnostic - the same rule the braid entry follows.
  const opencodeGoDefinition = builtinCatalog.get(OPENCODE_GO_ID);
  if (
    opencodeGoDefinition &&
    routes.some((route) => route.provider === OPENCODE_GO_ID)
  ) {
    const physicalModelIds = new Set(
      opencodeGoDefinition.getModels().map((m) => m.id),
    );
    registerAutoRouter(pi, {
      provider: OPENCODE_GO_ID,
      hasPhysicalModel: (modelId) => physicalModelIds.has(modelId),
      readSnapshot: () => buildAutoRouteSnapshot(routes),
      logicalModelId: () => providersSettings.defaultModel,
      freshnessMs: providersSettings.probeFreshnessMs,
      log: (message) => virtualRouterDiagnostics.push(message),
    });
  }
  // Named ordered model fallback chains (`braid/<name>`)
  // Each validated `braid.providers.chains` entry becomes one selectable
  // virtual model. The policy (order is preference, cooldowns, recovery) lives
  // in virtual-router-chains.ts; this composition root binds the live route
  // health reader and the registry lookup. Invalid chain entries are already
  // named in the settings diagnostics emitted at session_start.
  for (const chain of providersSettings.chains) {
    pi.registerVirtualModel({
      provider: CHAIN_VIRTUAL_PROVIDER,
      id: chain.name,
      name: chain.displayName ?? `Chain: ${chain.name}`,
      thinkingLevels: [...CANONICAL_THINKING_LEVELS],
      route: (request: ChainRouterRequest, ctx: any) => {
        try {
          const routed = routeChain(chain, request, {
            healthFor: buildChainHealthFor(routes),
            findModel: (provider, modelId) =>
              ctx?.modelRegistry?.find(provider, modelId),
          });
          return {
            model: routed.model,
            thinkingLevel: routed.thinkingLevel,
            state: routed.state,
          };
        } catch {
          // Routing must never end a request by throwing; fall through to the
          // best physical model the request itself carries.
          const fallback =
            request.previous?.model ?? request.failed?.model ?? request.model;
          return {
            model: fallback,
            thinkingLevel: resolveThinkingLevel(
              fallback,
              request.failed?.thinkingLevel ?? request.thinkingLevel,
            ),
          };
        }
      },
    });
  }

  return virtualRouterDiagnostics;
}
