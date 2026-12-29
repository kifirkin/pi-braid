/**
 * Load-time route and provider registration for the providers extension: the
 * settings-driven route table, the registry rebuild, the pi-ai builtin catalog
 * (fetched only when a route needs it), the outage watch, the per-route
 * provider registration and the one-shot session-start probes.
 *
 * Split out of index.ts; the factory composes this module with the rotation
 * engine, the virtual routers and the event wiring.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createProvider } from "@earendil-works/pi-ai";
import type { Api, Provider } from "@earendil-works/pi-ai";
import {
  anthropicMessagesApi,
  openAICompletionsApi,
  openAIResponsesApi,
} from "@earendil-works/pi-ai/compat";
import {
  AGENT_ZERO_ID,
  AGENT_ZERO_KEY_PREFIX,
  veniceKeyRing,
  registerRoute,
  clearRouteRegistry,
  installDefaultGatewayRoute,
  createRouteRing,
  registerCatalogRoute,
  readProvidersSettingsFromSettings,
  type ProvidersSettings,
  type RouteConfig,
  type RouteProbe,
} from "./ring-lifecycle";
import {
  VENICE_ID,
  VENICE_DIRECT_ID,
  VENICE_DIRECT_KEY_PREFIX,
  VENICE_DIRECT_BASE_URL,
  veniceDirectKeyRing,
  directModelConfigs,
} from "./venice-direct";
import {
  resolveVeniceCatalog,
  resolveAgentZeroBaseUrl,
} from "./venice-catalog.js";
import type { VeniceCatalog } from "./venice-catalog.js";
import {
  COMMAND_CODE_ID,
  COMMAND_CODE_KEY_PREFIX,
  resolveCommandCodeBaseUrl,
  commandCodeModelConfigs,
  hasExternalCommandCodePackage,
  readSettingsPackages,
} from "./commandcode-provider";
import { COMMAND_CODE_MODELS_SNAPSHOT } from "./commandcode-models-snapshot";
import { keyRingAuth, withKeyRingAuth } from "./ring-provider";
import { bridgeForeignRouteKey } from "./foreign-route-key";
import { probeRoute } from "./probe.js";
import {
  createOutageWatch,
  loadOutageConfig,
  withBreakerApi,
  withBreakerStreams,
  type OutageRouteTarget,
  type ProviderOutageWatch,
} from "./outage-watch";
import { recordProbe } from "./route-state.js";
import { createOutputCeilingReporter, toModels } from "./index-models";
import { loadBuiltinProviderCatalog } from "./index-glue";
import { registerRingHealthTool } from "./index-ring-health-tool";

// The route table when settings carry no `routes` key: the agent-zero gateway
// and venice-direct in their historical order, then built-in commandcode.
// Providers whose key ring has no keys and no stored credential fail pi's
// auth check and stay out of /model, so naming a route here never puts an
// unauthenticated provider into the selector. A configured `routes` array
// supersedes this table entirely.
const DEFAULT_ROUTES: readonly RouteConfig[] = [
  { provider: AGENT_ZERO_ID, keys: AGENT_ZERO_KEY_PREFIX },
  { provider: VENICE_DIRECT_ID, keys: VENICE_DIRECT_KEY_PREFIX },
  { provider: COMMAND_CODE_ID, keys: COMMAND_CODE_KEY_PREFIX },
];

/** The load-time state the registration phase hands the rest of the factory. */
export interface RegistrationContext {
  veniceCatalog: VeniceCatalog | null;
  providersSettings: ProvidersSettings;
  routes: readonly RouteConfig[];
  builtinCatalog: Map<string, Provider>;
  outage: ProviderOutageWatch;
  ringProviderDiagnostics: string[];
  outputCeilingDiagnostics: string[];
}

/**
 * Register the read-only ring health tool, then the configured routes and
 * their providers, then kick off the session-start probes. Returns the state
 * the engine, virtual routers, session handlers and event wiring consume.
 */
export async function registerRoutesAndProviders(
  pi: ExtensionAPI,
): Promise<RegistrationContext> {
  registerRingHealthTool(
    pi,
    () => routes,
    () => providersSettings.probeFreshnessMs,
  );

  // Register Providers via createProvider
  // createProvider builds a full Provider object with auth.apiKey.resolve that
  // runs at request time. pi.registerProvider(provider) routes through
  // registerNativeProvider, which uses the provider's auth resolution directly.
  // The key ring (veniceKeyRing) lives in ring-lifecycle.ts.

  // Venice model catalog: bundled snapshot by default, optional userland file
  // ($VENICE_CATALOG_FILE or ~/.pi/agent/venice-models.json) as an override.
  // Never null, so Venice-backed routes register on a fresh install.
  const veniceResolution = resolveVeniceCatalog();
  const veniceCatalog = veniceResolution.catalog;
  // Command Code is built in here unless the user explicitly installed the
  // standalone pi-commandcode-provider extension, which owns that provider id.
  const externalCommandCode = hasExternalCommandCodePackage(
    readSettingsPackages(),
  );
  const isBuiltInVeniceRoute = (id: string): boolean =>
    id === VENICE_DIRECT_ID || id === VENICE_ID;
  const isBuiltInRoute = (id: string): boolean =>
    id === AGENT_ZERO_ID ||
    isBuiltInVeniceRoute(id) ||
    (id === COMMAND_CODE_ID && !externalCommandCode);
  const veniceDirectBaseUrl = (route: RouteConfig): string =>
    (route.baseUrl?.trim() || VENICE_DIRECT_BASE_URL).replace(/\/+$/, "");
  const agentZeroBaseUrl = (route: RouteConfig): string =>
    resolveAgentZeroBaseUrl(
      route.baseUrl,
      veniceResolution.source === "userland"
        ? veniceCatalog.baseUrl
        : undefined,
    );

  // Route registration is settings-driven: a configured `routes` array is the
  // whole route table in array order; absent `routes` falls back to DEFAULT_ROUTES.
  const providersSettings = readProvidersSettingsFromSettings();
  const routes: readonly RouteConfig[] = providersSettings.routesConfigured
    ? providersSettings.routes
    : DEFAULT_ROUTES;
  // The built-in gateway entry is a fallback, not a constant: with an explicit
  // route table the registration table is rebuilt from the configured routes
  // alone, so a route the table does not name is neither attributed nor rotated
  // to. Without one the fallback is (re)installed.
  if (providersSettings.routesConfigured) clearRouteRegistry();
  else installDefaultGatewayRoute();
  // A configured route opts into the Venice payload tweak through its own
  // descriptor; with no `routes` key the two Venice routes keep their tweak.
  const defaultVenicePayload = !providersSettings.routesConfigured;
  const catalogModelIds = veniceCatalog.models.map((m) => m.id);
  const commandCodeCatalogModelIds = COMMAND_CODE_MODELS_SNAPSHOT.map(
    (m) => m.id,
  );

  // A route whose provider is built from the Venice catalog (agent-zero, venice-direct)
  // registers its provider here. A route for any other provider is
  // served by pi-ai's own first-party definition, which stays resolvable
  // through pi's model registry (ctx.modelRegistry.find) — but that definition
  // resolves its key from a bare env var, a key source beside the ring. So the
  // definition is re-registered with its api-key auth re-pointed at the route's
  // ring (ring-provider.ts): one key source per route, and a spent key walks
  // the ring on the next request. Either way the route enters the registration
  // table with its keys prefix, its model ids (the catalog's own ids for the
  // Venice routes, plus the descriptor's) and its model map. Attribution and
  // the payload tweak follow the owning route's descriptor; no route is
  // recognized by a built-in model-id literal.
  //
  // Without a VENICE_API_KEY or AGENT_ZERO_API_KEY credential a Venice route's
  // auth resolver stays unconfigured and an engage degrades to the one-shot
  // inert notice.
  //
  // The pi-ai catalog is fetched only when a route actually needs it (a route
  // this package does not build itself); tables naming only built-in routes
  // pay nothing for it. A route pi-ai does not ship either is left to its
  // owning extension (or bridged via its bare env key) as before.
  const needsBuiltinCatalog = routes.some(
    (route) => !isBuiltInRoute(route.provider),
  );
  const builtinCatalog = needsBuiltinCatalog
    ? await loadBuiltinProviderCatalog()
    : new Map<string, Provider>();

  // Outage watch
  // One watcher per extension load. Its targets are the configured routes'
  // own base URLs (a bounded reachability probe), read from the descriptors
  // this loop is about to register; no provider id or host literal lives in
  // the watcher. Load-time settings, read once like the route order itself:
  // braid.providers.outage. The watcher is out-of-loop (its timer does not
  // depend on a turn), which is what lets it alert the owner while a session
  // is held in a retry storm.
  const outageTargets: OutageRouteTarget[] = [];
  for (const route of routes) {
    if (route.provider === AGENT_ZERO_ID) {
      outageTargets.push({
        providerId: AGENT_ZERO_ID,
        url: agentZeroBaseUrl(route),
      });
      continue;
    }
    if (isBuiltInVeniceRoute(route.provider)) {
      outageTargets.push({
        providerId: route.provider,
        url: veniceDirectBaseUrl(route),
      });
      continue;
    }
    if (isBuiltInRoute(route.provider)) {
      outageTargets.push({
        providerId: route.provider,
        url: resolveCommandCodeBaseUrl(route.baseUrl),
      });
      continue;
    }
    const builtin = builtinCatalog.get(route.provider);
    outageTargets.push({ providerId: route.provider, url: builtin?.baseUrl });
  }
  const outage = createOutageWatch({
    targets: outageTargets,
    config: loadOutageConfig(),
  });

  // Diagnostics that need the notify sink, which only exists from the first
  // session_start (the same channel the settings and router diagnostics use).
  const ringProviderDiagnostics: string[] = [];
  if (veniceResolution.diagnostic) {
    ringProviderDiagnostics.push(veniceResolution.diagnostic);
  }
  // The same channel for output-budget corrections: a route whose endpoint
  // takes less output than its catalogue claims is a fact the owner should
  // hear once, and quietly, rather than read out of a failed request.
  const outputCeilingDiagnostics: string[] = [];
  const reportOutputCeiling = createOutputCeilingReporter((message) =>
    outputCeilingDiagnostics.push(message),
  );

  // Probe collection: a route that declares a status capability is probed
  // once below, after registration. Routes without one are never probed.
  const probeJobs: Array<{
    providerId: string;
    descriptor: RouteProbe;
    ring: ReturnType<typeof createRouteRing>;
  }> = [];

  for (const route of routes) {
    if (route.provider === AGENT_ZERO_ID) {
      const baseUrl = agentZeroBaseUrl(route);
      pi.registerProvider(
        createProvider<Api>({
          id: AGENT_ZERO_ID,
          name: "Venice (agent-zero proxy)",
          baseUrl,
          auth: { apiKey: keyRingAuth("Venice API key", veniceKeyRing) },
          models: toModels(
            AGENT_ZERO_ID,
            baseUrl,
            veniceCatalog.models,
            route.maxOutputTokens,
            reportOutputCeiling,
          ),
          api: withBreakerStreams(
            openAICompletionsApi(),
            outage.guard(AGENT_ZERO_ID),
          ),
        }),
      );
      registerCatalogRoute(
        route,
        catalogModelIds,
        veniceKeyRing,
        route.venicePayload ?? defaultVenicePayload,
      );
      if (route.probe) {
        probeJobs.push({
          providerId: route.provider,
          descriptor: route.probe,
          ring: veniceKeyRing,
        });
      }
      continue;
    }
    if (isBuiltInVeniceRoute(route.provider)) {
      const baseUrl = veniceDirectBaseUrl(route);
      pi.registerProvider(
        createProvider<Api>({
          id: route.provider,
          name: route.provider === VENICE_ID ? "Venice" : "Venice (direct)",
          baseUrl,
          auth: {
            apiKey: keyRingAuth("Venice API key", veniceDirectKeyRing),
          },
          models: toModels(
            route.provider,
            baseUrl,
            directModelConfigs(veniceCatalog.models),
            route.maxOutputTokens,
            reportOutputCeiling,
          ),
          api: withBreakerStreams(
            openAICompletionsApi(),
            outage.guard(route.provider),
          ),
        }),
      );
      registerCatalogRoute(
        route,
        catalogModelIds,
        veniceDirectKeyRing,
        route.venicePayload ?? defaultVenicePayload,
      );
      if (route.probe) {
        probeJobs.push({
          providerId: route.provider,
          descriptor: route.probe,
          ring: veniceDirectKeyRing,
        });
      }
      continue;
    }
    if (route.provider === COMMAND_CODE_ID && !externalCommandCode) {
      const apiBase = resolveCommandCodeBaseUrl(route.baseUrl);
      const ring = createRouteRing(route);
      const guard = outage.guard(route.provider);
      pi.registerProvider(
        createProvider<Api>({
          id: route.provider,
          name: "Command Code",
          baseUrl: apiBase,
          auth: { apiKey: keyRingAuth("Command Code API key", ring) },
          models: toModels(
            route.provider,
            apiBase,
            commandCodeModelConfigs(COMMAND_CODE_MODELS_SNAPSHOT, apiBase),
            route.maxOutputTokens,
            reportOutputCeiling,
          ),
          api: {
            "openai-completions": withBreakerStreams(
              openAICompletionsApi(),
              guard,
            ),
            "openai-responses": withBreakerStreams(openAIResponsesApi(), guard),
            "anthropic-messages": withBreakerStreams(
              anthropicMessagesApi(),
              guard,
            ),
          },
        }),
      );
      registerCatalogRoute(
        route,
        commandCodeCatalogModelIds,
        ring,
        route.venicePayload ?? false,
      );
      if (route.probe) {
        probeJobs.push({
          providerId: route.provider,
          descriptor: route.probe,
          ring,
        });
      }
      continue;
    }
    const ring = createRouteRing(route);
    const builtin = builtinCatalog.get(route.provider);
    const ringProvider = builtin ? withKeyRingAuth(builtin, ring) : null;
    if (ringProvider) {
      pi.registerProvider(
        withBreakerApi(ringProvider, outage.guard(route.provider)),
      );
    } else if (builtin) {
      // The definition exists but carries no api-key auth to back with the ring
      // (an OAuth-only provider). Leaving it alone is correct — pi resolves its
      // OAuth credential — but a route the ring cannot serve is a fact the owner
      // should hear, because key exhaustion on it is not something rotation can
      // repair.
      ringProviderDiagnostics.push(
        `route "${route.provider}" keeps pi-ai's own auth: its provider ` +
          `definition has no api-key auth to back with the ring (prefix ` +
          `${route.keys})`,
      );
    } else {
      // Another extension owns this provider (not one pi-ai ships, not one this
      // package builds), so its auth cannot be re-pointed at the ring. Bridge
      // the ring's first numbered key into the bare variable such a provider
      // reads: the owner's `<PREFIX>_P0` export then works the same way for
      // every route.
      if (bridgeForeignRouteKey(route.keys)) {
        ringProviderDiagnostics.push(
          `route "${route.provider}" is served by another extension; ` +
            `${route.keys} set from ${route.keys}_P0 for its auth`,
        );
      }
    }
    registerRoute({
      providerId: route.provider,
      keys: route.keys,
      modelIds: route.modelIds ?? [],
      models: route.models,
      probe: route.probe,
      venicePayload: route.venicePayload ?? defaultVenicePayload,
      ring,
    });
    if (route.probe) {
      probeJobs.push({
        providerId: route.provider,
        descriptor: route.probe,
        ring,
      });
    }
  }

  // Session-start probe (fire-and-forget)
  // ONE non-billable status read per route that declares a probe capability,
  // recorded so the next session inherits what this one observed. Deliberately
  // not awaited (registration must never block on the network) and never
  // fatal (probeRoute rejects on nothing). With no probe descriptors — the
  // default routes carry none — this loop body never runs and registration is
  // byte-identical to a build without the feature.
  for (const job of probeJobs) {
    const providerId = job.providerId;
    void probeRoute(providerId, job.descriptor, job.ring.getActiveKey())
      .then((outcome) => recordProbe(providerId, outcome))
      .catch(() => {
        // A probe is diagnostics; it must never surface as an unhandled
        // rejection or change the registration outcome.
      });
  }

  return {
    veniceCatalog,
    providersSettings,
    routes,
    builtinCatalog,
    outage,
    ringProviderDiagnostics,
    outputCeilingDiagnostics,
  };
}
