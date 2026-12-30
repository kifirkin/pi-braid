import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createRotationEngine,
  emitProvidersSettingsDiagnostics,
  handleAfterProviderResponse,
  handleBeforeProviderRequest,
  handleMessageEnd,
  publishKeyRingFeedback,
  readProvidersSettingsFromSettings,
  type RouteDeathVerdict,
  type RouteProbeVerdict,
} from "./ring-lifecycle";
import { clearRouteExhaustion } from "./ring-health.js";
import { readRouteState, recordDeath } from "./route-state.js";
import { recordRotation } from "./rotation-census.js";
import {
  buildContextWindowIndex,
  readPresendPolicy,
  shrinkDoomedPayload,
} from "./presend-guard";
import { scopeProblem } from "./virtual-router";
import { providerLog, setProvidersLogSink } from "./log";
import {
  buildChainHealthFor,
  buildRotationProbeDeps,
  noteRouteExhaustion,
  readEnabledModels,
  rotationMessageEndHooks,
} from "./index-glue";
import { handleChainMessageEnd } from "./virtual-router-chains";
import { registerRoutesAndProviders } from "./index-registration";
import { registerVirtualRouters } from "./index-virtual-routers";

// Public surface
// The probe and route-state modules stand on their own — re-export their APIs
// here so the extension's entry point is the single import site.
export { probeRoute, DEFAULT_PROBE_TIMEOUT_MS } from "./probe.js";
export type {
  ProbeDescriptor,
  ProbeDeps,
  ProbeFetch,
  ProbeFetchResponse,
  ProbeOutcome,
} from "./probe.js";
export {
  clearFailback,
  readRouteState,
  recordDeath,
  recordFailback,
  recordProbe,
  setWarmModels,
} from "./route-state.js";
export {
  claimNotify,
  classifyConnectivityFailure,
  createOutageWatch,
  DEFAULT_OUTAGE_CONFIG,
  formatOutageClock,
  httpReachable,
  loadOutageConfig,
  PROVIDER_OUTAGE_NOTIFY_KEY,
  readOutageNotifySender,
  releaseNotifyClaim,
  renderBlockedText,
  renderOwnerDownText,
  renderOwnerUpText,
  renderStallText,
  resolveOutageConfig,
  withBreakerApi,
  withBreakerStreams,
} from "./outage-watch";
export type {
  DownFacts,
  NotifyOutcome,
  OutageConfig,
  OutageRouteTarget,
  OutageWatchDeps,
  ProviderCallGuard,
  ProviderOutageNotifySender,
  ProviderOutageWatch,
  StallFacts,
} from "./outage-watch";
export type {
  RouteDeathRecord,
  RouteFailbackRecord,
  RouteProbeRecord,
  RouteState,
  RouteStateEntry,
} from "./route-state.js";
// The read-only health surface over the two state files above: a summary for a
// human or a consumer script, hash-only and never a second writer.
export {
  formatRingHealth,
  ringHealth,
  routeHealth,
  summarizeRouteHealth,
} from "./ring-health.js";
export type {
  DeathFreshness,
  RingEntrySummary,
  RingHealth,
  RingHealthEntry,
  RingHealthOptions,
  RingSummary,
  RouteHealth,
  RouteHealthOptions,
  RouteHealthSummary,
  RouteSummary,
} from "./ring-health.js";
export type { RouteProbe } from "./ring-lifecycle";
// The health-routed virtual model (`braid/auto`): its selection policy is pure and
// re-exported so a consumer script or a test can drive it without pi.
export {
  AUTO_MODEL_ID,
  CANONICAL_THINKING_LEVELS,
  buildRoute,
  registerAutoRouter,
  resolveThinkingLevel,
  routeDead,
  routeHealthy,
  routeServesModelId,
  routeSpent,
  selectAnyRoute,
  selectRetryRoute,
  selectRouteByHealth,
  supportedThinkingLevels,
} from "./virtual-router";
export type {
  AutoRouteState,
  AutoRouterDeps,
  CanonicalThinkingLevel,
  RetryOptions,
  RouteHealthEntry,
  RouteHealthSnapshot,
  RouteRingHealth,
  RouteSelection,
  RouterRequest,
  SelectOptions,
  ThinkingProfile,
} from "./virtual-router";
// Ordered model fallback chains (`braid/<name>`): pure policy exported so
// tests and consumers can drive selection/cooldown/message_end offline.
export {
  CHAIN_RETRY_MARKER,
  CHAIN_VIRTUAL_PROVIDER,
  DEFAULT_CHAIN_LEG_COOLDOWN_MS,
  DEFAULT_CHAIN_PRIMARY_HEALTH_MS,
  DEFAULT_CHAIN_QUOTA_COOLDOWN_MS,
  DEFAULT_CHAIN_RATE_LIMIT_COOLDOWN_MS,
  MAX_CHAIN_RETRY_FLIPS,
  chainLegHealthy,
  clearChainCooldown,
  cooldownForFailure,
  findChainLeg,
  getChainCooldownUntil,
  getChainRetryFlips,
  handleChainMessageEnd,
  healthFactsFromSnapshot,
  isLegCooling,
  recordChainLegFailure,
  resetChainRetryFlips,
  resetChainStateForTest,
  resolveModelChains,
  routeChain,
  selectFirstHealthyLeg,
  selectFirstResolvableLeg,
  setChainCooldownUntil,
  setChainRetryFlips,
} from "./virtual-router-chains";
export type {
  ChainLegHealthFacts,
  ChainMessageEndDeps,
  ChainRouteDeps,
  ChainRouteResult,
  ChainRouteState,
  ChainRouterRequest,
  ChainSelectOptions,
  ModelChainConfig,
  ModelChainEntry,
  ModelChainLeg,
} from "./virtual-router-chains";

// Model Conversion
// The catalog's chat model config is missing `api`, `provider`, and `baseUrl`
// (required by Model<TApi>). createProvider fills `baseUrl` from its own field,
// but Model still requires it. We add the provider id and baseUrl here.
//
// Exported because this entry point is the package's single import site (the
// public-surface block above), and a route's model entries plus the one-shot
// reporter that makes a correction visible are part of what a registration
// hands pi.
export { createOutputCeilingReporter, toModels } from "./index-models";
export { buildChainHealthFor } from "./index-glue";

export default async function (pi: ExtensionAPI) {
  // Direct-call feed-back
  // Publish the ring-feedback handler into the process-global slot core's
  // callLlm and contrib's vision wrapper read, so a direct (non-message_end)
  // 429/403 exhausts + rotates the correct ring (see ring-lifecycle.ts). Done
  // at factory load so it is available before any session runs; the notify
  // sink is only bound at session_start, so pre-session warns stay silent
  // (consistent with existing providerLog behavior).
  publishKeyRingFeedback();

  const {
    veniceCatalog,
    providersSettings,
    routes,
    builtinCatalog,
    outage,
    ringProviderDiagnostics,
    outputCeilingDiagnostics,
  } = await registerRoutesAndProviders(pi);

  // Route-order rotation engine
  // Created AFTER registration completes: the walk consults the registration
  // table for each route's ring, model ids and model map, and the order is the
  // same routes array the registration loop just used (array order IS the
  // rotation order). One engine per extension load (/reload re-runs the
  // factory → fresh state); session_start resets it so a fresh session re-probes
  // the primary. In-memory only: no rotation state crosses sessions (the
  // session's own model_change entry persists the switch naturally).
  //
  // Probe steering and the route-death memory are handed in as DATA: this
  // closure resolves the recorded verdicts through readRouteState (the state
  // store's only reader) once per engage, so the engine stays provider-blind
  // and never touches the file, and it binds the store's own writer so a shape
  // rejection (a (route, request) fact, no key at fault) is persisted hash-free
  // and outlives the session. The freshness bound is settings, read at load
  // like the order itself.
  const engine = createRotationEngine({
    order: routes.map((route) => route.provider),
    probeFreshnessMs: providersSettings.probeFreshnessMs,
    modelFallback: providersSettings.modelFallback,
    probeStates: () => {
      const states = new Map<string, RouteProbeVerdict>();
      for (const [routeId, entry] of Object.entries(readRouteState().routes)) {
        if (entry.lastProbe) states.set(routeId, entry.lastProbe);
      }
      return states;
    },
    routeDeaths: () => {
      const deaths = new Map<string, RouteDeathVerdict>();
      for (const [routeId, entry] of Object.entries(readRouteState().routes)) {
        if (entry.deathClass === null) continue;
        deaths.set(routeId, {
          class: entry.deathClass,
          modelId: entry.deathModelId,
          status: entry.deathStatus,
          at: entry.deathAt,
        });
      }
      return deaths;
    },
    recordRouteDeath: (providerId, death) => recordDeath(providerId, death),
    // The census writer, bound the same way: the engine hands it the class it
    // already decided, so no second reading of the failure text exists. The
    // recorder never throws (a full disk costs one row, not a turn).
    recordRotation: (rotation) => recordRotation(rotation),
  });

  const virtualRouterDiagnostics = registerVirtualRouters(pi, {
    routes,
    builtinCatalog,
    veniceCatalog,
    providersSettings,
  });

  // TUI notify sink (native pi-core pattern)
  // The factory's ExtensionAPI has no `ui`; the session_start handler is the
  // first context carrying ctx.ui.notify. In RPC/print/headless runs pi hands
  // notify a no-op, so these lines are inert there; cleared on shutdown so no
  // stale reference outlives the session. All provider diagnostics (key-ring
  // + ring-lifecycle warns) route through this sink — never console.* (see
  // log.ts).
  pi.on("session_start", (_event, _ctx) => {
    engine.reset();
    // A record of an out-of-keys route is a claim about a ring as it stood in
    // the session that observed it. The new session starts from what it
    // observes itself, never from the last one's standing claim.
    clearRouteExhaustion();
    setProvidersLogSink(
      _ctx?.ui?.notify ? _ctx.ui.notify.bind(_ctx.ui) : undefined,
    );
    // Settings diagnostics need the notify sink, which only exists from here
    // (the reader runs before the first session_start). Throttled, so a
    // resumed session does not repeat them within the window.
    emitProvidersSettingsDiagnostics(
      readProvidersSettingsFromSettings().diagnostics,
    );
    for (const diagnostic of virtualRouterDiagnostics) {
      providerLog("warn", "providers/virtual-router", diagnostic);
    }
    for (const diagnostic of ringProviderDiagnostics) {
      providerLog("warn", "providers/ring-provider", diagnostic);
    }
    for (const diagnostic of outputCeilingDiagnostics) {
      providerLog("warn", "providers/routes", diagnostic);
    }
    // What the session is actually running on, against the list the owner set.
    // pi selects outside that list without a refusal on a boot fallback or a
    // resume, so this is the only place the two are compared at once.
    const running = _ctx?.model;
    if (running) {
      const outside = scopeProblem(
        running.provider,
        running.id,
        readEnabledModels(),
      );
      if (outside) {
        providerLog(
          "warn",
          "providers/scope",
          `[pi-braid-providers] this session runs ${outside}; pi can select outside that list on a boot or a resume without refusing, so /model is the way back`,
        );
      }
    }
  });
  pi.on("session_shutdown", (_event, _ctx) => {
    setProvidersLogSink(undefined);
  });

  // Event Wiring
  // All handler logic (including per-event key-ring attribution) lives in
  // ring-lifecycle.ts so it can be tested without loading pi-ai at runtime.

  /** Session identity for the outage watcher's stall spans; never throws. */
  function outageSessionKey(ctx: any): string {
    try {
      const file = ctx?.sessionManager?.getSessionFile?.();
      if (typeof file === "string" && file) return file;
    } catch {
      // A replaced session context can throw on access; cwd is the fallback.
    }
    return typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : "unknown";
  }

  // Model-id → catalog context window for the pre-send guard.
  // Built once at factory load from the catalog this package owns
  // (venice-catalog.ts): exact ids, plus the normalized spelling a route may
  // use for the same model. A dot-form request id (the route sends
  // `deepseek-v4.1-flash`, the catalog spells `deepseek-v4-1-flash`) would
  // otherwise resolve to no window and the guard would silently no-op.
  const presendWindows = buildContextWindowIndex(veniceCatalog?.models ?? []);

  pi.on("before_provider_request", async (event: any) => {
    // Ring-lifecycle first (WAF/key shaping), then the pre-send guard on
    // the (possibly reshaped) payload. The token arm no-ops unless the payload
    // is DOOMED for a KNOWN model; the byte arm no-ops unless the owner
    // declared a cap (a request above the report threshold still writes one
    // line). Its returned payload (when present) replaces the outgoing body
    // per pi-core's emitBeforeProviderRequest semantics.
    const shaped = handleBeforeProviderRequest(event.payload);
    const outgoing = shaped ?? event.payload;
    try {
      const policy = readPresendPolicy();
      if (!policy.enabled) return shaped;
      const guard = shrinkDoomedPayload(outgoing, {
        resolveContextWindow: (modelId) => presendWindows.resolve(modelId),
        maxRequestBytes: policy.maxRequestBytes,
        reportBytesAbove: policy.reportBytesAbove,
      });
      return guard?.payload ?? shaped;
    } catch {
      // The guard must never break the send path.
      return shaped;
    }
  });

  pi.on("after_provider_response", async (event: any) =>
    handleAfterProviderResponse(event),
  );

  pi.on("message_end", async (event: any, ctx: any) => {
    // Order matters: the outage feed reads the ORIGINAL error text (a
    // ring-lifecycle replacement can rewrite it), and a watcher fault must
    // never break the key-ring path it sits beside.
    try {
      outage.observe(event?.message, outageSessionKey(ctx));
    } catch {
      // The feed is observability; the ring path below owns the event.
    }
    const handled = handleMessageEnd(
      event,
      rotationMessageEndHooks(engine, pi, ctx),
    );
    const settled = handled instanceof Promise ? await handled : handled;
    // Read the ring only once the handler above has finished with it: this
    // turn either spent the dead key or healed one, and the record must hold
    // the counts the NEXT request will meet. A failure here costs the record,
    // never the message the handler produced.
    try {
      noteRouteExhaustion(event?.message);
    } catch {
      // Observability only: the ring's own path already handled the turn.
    }
    // Chain-level cooldown/failover runs AFTER ring-lifecycle settles: when
    // ring-lifecycle already produced a retry replacement, the chain leaves it
    // alone (no double marker rewrite); otherwise an errored message matching
    // a configured chain leg records its cooldown and appends the chain retry
    // phrase only while another healthy leg exists and the flip budget holds.
    try {
      const chainResult = handleChainMessageEnd(
        event,
        settled,
        providersSettings.chains,
        {
          healthFor: buildChainHealthFor(routes),
          canResolve: (provider, modelId) =>
            !!ctx?.modelRegistry?.find(provider, modelId),
        },
      );
      if (chainResult) return chainResult;
    } catch {
      // Chain handling is best-effort; the ring message result stands.
    }
    return settled;
  });

  // Fail-back at the turn boundary (guard G1)
  // The ONLY trigger the fail-back uses: no background timer, no per-request
  // hook. While a rotation episode is active, each settled turn gives the
  // engine one chance to probe the primary (interval-bounded inside the
  // engine); an inert engine (no engage this session) returns null before
  // touching anything, so sessions that never rotate are byte-identical to a
  // build without the feature.
  pi.on("turn_end", async (_event: unknown, ctx: any) => {
    try {
      await engine.maybeFailBack(buildRotationProbeDeps(pi, ctx));
    } catch {
      // A probe failure must never break the turn boundary.
    }
  });
}
