/**
 * Factory helpers for the providers extension entry point: the pi-ai builtin
 * provider catalog loader, the enabled-model list reader, the rotation glue
 * (message_end hooks, whisper sink, model swap, probe deps), the route
 * exhaustion reporter, and the virtual router snapshot build.
 *
 * Split out of index.ts; no module-level mutable state lives here.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { completeSimple } from "@earendil-works/pi-ai/compat";
import type { Provider } from "@earendil-works/pi-ai";
import {
  createRotationEngine,
  resolveRingForMessage,
  resolveKeyRingAuth,
  reportKeyRingFailure,
  reportKeyRingSuccess,
  FAILBACK_PROBE_TIMEOUT_MS,
  ROTATION_WHISPER_TYPE,
  type MessageEndHooks,
  type RouteConfig,
  type RotationProbeDeps,
} from "./ring-lifecycle";
import { publishRouteExhaustion, routeHealth } from "./ring-health.js";
import { readRouteState } from "./route-state.js";
import type { RouteHealthSnapshot } from "./virtual-router";
import { piAgentDir } from "./state-paths";
import { getRegisteredRoute } from "./ring-lifecycle-registry";
import type {
  ChainLegHealthFacts,
  ModelChainLeg,
} from "./virtual-router-chains";

// Key Ring Auth
// auth.apiKey.resolve is called by pi-ai's Models.getAuth() at request time,
// BEFORE before_provider_request fires. This is the correct interception point
// for dynamic key selection — the resolved key goes into the request's auth
// header, not the request body. keyRingAuth (and the re-pointing of a pi-ai
// provider definition onto a ring) lives in ring-provider.ts.

/**
 * pi-ai's provider catalog, resolved only when a route needs it. A route whose
 * provider this package does not build itself is served by pi-ai's own
 * definition, which the ring has to be re-pointed at (ring-provider.ts).
 * Importing the catalog pulls in every provider module, so the default pair —
 * which needs none of it — pays nothing for it.
 */
export async function loadBuiltinProviderCatalog(): Promise<
  Map<string, Provider>
> {
  const { builtinProviders } =
    await import("@earendil-works/pi-ai/providers/all");
  return new Map(builtinProviders().map((provider) => [provider.id, provider]));
}

/**
 * The `enabledModels` list pi selects and cycles within, read from the agent
 * directory pi itself resolves (PI_CODING_AGENT_DIR is honoured, so a harness
 * is judged against the list it gave pi). Undefined when unset or unreadable:
 * no list is nothing to be outside of.
 */
export function readEnabledModels(): string[] | undefined {
  const dir = piAgentDir();
  if (!dir) return undefined;
  try {
    const parsed = JSON.parse(
      readFileSync(join(dir, "settings.json"), "utf-8"),
    ) as {
      enabledModels?: unknown;
    };
    const raw = parsed?.enabledModels;
    if (!Array.isArray(raw)) return undefined;
    const patterns = raw.filter(
      (entry): entry is string =>
        typeof entry === "string" && entry.trim() !== "",
    );
    return patterns.length > 0 ? patterns : undefined;
  } catch {
    return undefined;
  }
}

// rotation glue
// The engine (state + walk + decision) lives in ring-lifecycle.ts; this glue
// binds it to pi-core mechanics: model lookup via the event ctx's
// modelRegistry, the session-only switch via ExtensionAPI.setModel (returns
// false when the model is unknown or auth is unconfigured → the walk skips the
// route), and the ONE whisper via ExtensionAPI.sendMessage (customType
// "provider-rotation", deliverAs nextTurn — non-waking, mirrors the
// watchdog-recovery family; providers cannot import core's sendTrackedMessage;
// the engine's one-shot flags guarantee exactly-once). The engine is created in
// the factory closure (one rotation episode per extension load; /reload re-runs
// the factory → fresh state) and reset on session_start so a fresh session
// re-probes from the top of the order. The fail-back probe rides the same
// seams at turn_end (buildRotationProbeDeps below).

/** message_end hooks: the engine's death entry point (key, shape and WAF-repeat classes). */
export function rotationMessageEndHooks(
  engine: ReturnType<typeof createRotationEngine>,
  pi: ExtensionAPI,
  ctx: any,
): MessageEndHooks {
  return {
    rotation: {
      onRingExhausted: (providerId: string, errText: string, modelId: string) =>
        engine.maybeEngage(
          providerId,
          errText,
          modelId,
          rotationEngageDeps(pi, ctx),
        ),
      noteWafBlock: (providerId: string, modelId: string) =>
        engine.noteWafBlock(providerId, modelId),
    },
  };
}

/**
 * Publish what a route's ring holds after a turn settled, so core can tell the
 * agent the route is out of keys (ring-health.ts publishes; core's reader is
 * lib/state/global-state.ts readExhaustedRoutes).
 *
 * Called AFTER handleMessageEnd, never before: that handler is what spends the
 * dead key or heals one, so the counts read before it describe the previous
 * turn. The label is the provider id the message itself reported, the same id
 * ring-lifecycle attributes its ring from, so the report names the route the
 * failed request went to, not one this glue guessed.
 */
export function noteRouteExhaustion(message: any): void {
  const providerId = message?.provider;
  if (typeof providerId !== "string" || !providerId) return;
  const ring = resolveRingForMessage(providerId, message?.model);
  if (!ring) return; // a model no configured route serves: nothing to report
  publishRouteExhaustion(providerId, ring.getStatus());
}

/** The rotation whisper sink — the engine's ONE owner-visible message channel. */
function rotationWhisperSink(pi: ExtensionAPI): (text: string) => void {
  return (text: string) => {
    try {
      pi.sendMessage(
        {
          customType: ROTATION_WHISPER_TYPE,
          content: [{ type: "text", text }],
          display: true,
        },
        { deliverAs: "nextTurn" },
      );
    } catch {
      // The whisper channel must never break the LLM path.
    }
  };
}

/**
 * Session-model swap shared by the engage and the fail-back.
 * modelRegistry.find scopes by provider, so the same model id resolves per
 * route. Unknown model id → inert; a rejected setModel (rare: listener errors)
 * maps to the inert path too — a failed engage must degrade to today's
 * behavior, never surface as an unhandled extension error.
 */
function rotationSetModel(
  pi: ExtensionAPI,
  ctx: any,
): (provider: string, model: string) => Promise<boolean> {
  return async (provider: string, model: string) => {
    const modelObj = ctx?.modelRegistry?.find(provider, model);
    if (!modelObj) return false; // unknown model id → inert
    return pi.setModel(modelObj).catch(() => false);
  };
}

/** Engage deps for the engine, built from the event's own ctx. */
function rotationEngageDeps(pi: ExtensionAPI, ctx: any) {
  return {
    setModel: rotationSetModel(pi, ctx),
    notify: rotationWhisperSink(pi),
  };
}

// Fail-back probe glue (guard G1: one-way latch)
// The engine owns the decision and the cadence (ring-lifecycle.ts); this glue
// supplies the mechanics. The probe is ONE minimal completion on the PRIMARY
// route's model object (same Model the registry serves, same auth resolution
// as any direct LLM call), so success is meaningful: auth, quota and model
// availability all verified on the exact production path. Its outcome feeds
// the direct-call ring-feedback path (reportKeyRing*), so the key ring stays
// honest: success heals backoff, a key-rotation failure exhausts + persists
// (hash-only), a WAF/edge block leaves the key alone. The probe writes NO
// history, emits NO marker, and is bounded by the engine's interval + its own
// timeout — nothing else in the session sees it.
export function buildRotationProbeDeps(
  pi: ExtensionAPI,
  ctx: any,
): RotationProbeDeps {
  // A one-word prompt capped at a tiny completion: the probe tests the
  // ROUTE, not the model — a length/aborted-capped stop proves it as well
  // as a full answer would.
  const PROBE_PROMPT = "ping";
  const PROBE_MAX_TOKENS = 16;
  return {
    probe: async (source: string, modelId: string): Promise<boolean> => {
      const modelObj = ctx?.modelRegistry?.find(source, modelId);
      if (!modelObj) return false; // primary model vanished from the registry
      const ring = resolveRingForMessage(source, modelId);
      let auth: ReturnType<typeof resolveKeyRingAuth>;
      try {
        auth = ring ? resolveKeyRingAuth(source, ring) : undefined;
      } catch {
        // A fully exhausted ring refuses locally before any request is sent
        // (resolveKeyRingAuth). The probe cannot succeed and must not leak a
        // rejection into the fail-back cadence; report it as still failing.
        return false;
      }
      try {
        const msg = await completeSimple(
          modelObj,
          {
            messages: [
              { role: "user", content: PROBE_PROMPT, timestamp: Date.now() },
            ],
          },
          {
            apiKey: auth?.auth.apiKey,
            maxTokens: PROBE_MAX_TOKENS,
            temperature: 0,
            maxRetries: 0, // single-shot: the probe's own interval is the retry budget
            signal: AbortSignal.timeout(FAILBACK_PROBE_TIMEOUT_MS),
          },
        );
        const errText =
          msg?.stopReason === "error" ? String(msg.errorMessage ?? "") : "";
        if (errText) {
          reportKeyRingFailure(modelId, source, errText);
          return false;
        }
        reportKeyRingSuccess(modelId, source);
        return true;
      } catch (err) {
        reportKeyRingFailure(
          modelId,
          source,
          err instanceof Error ? err.message : String(err),
        );
        return false;
      }
    },
    setModel: rotationSetModel(pi, ctx),
    notify: rotationWhisperSink(pi),
  };
}

// Virtual health router snapshot
// The ONE fs read behind `braid/auto`: the route store's facts joined with each
// route's ring summary, projected into the pure shape virtual-router.ts walks.
// A route whose ring file is absent reports `ring: null` (never exhausted), so
// the policy fails open exactly as the auxiliary path's `routeUsable` does. The
// route config supplies attribution (modelIds + models map); nothing here names
// a provider or a model.
/**
 * Per-leg health facts for the chain router: a leg whose provider is not a
 * configured route (for example `kimi-coding` with an OAuth credential) is
 * reported with `ringUsable: null` so the policy treats it as externally
 * credentialed instead of skipping it for lacking a ring. A configured route
 * uses its live ring's `canServeNow()` (so a route with zero keys or every key
 * in backoff is ineligible) plus any recorded route death from the snapshot.
 */
export function buildChainHealthFor(
  routes: readonly RouteConfig[],
): (leg: ModelChainLeg) => ChainLegHealthFacts {
  const snapshot = buildAutoRouteSnapshot(routes);
  const byProvider = new Map(
    snapshot.routes.map((entry) => [entry.provider, entry] as const),
  );
  return (leg: ModelChainLeg): ChainLegHealthFacts => {
    const registered = getRegisteredRoute(leg.provider);
    const entry = byProvider.get(leg.provider);
    if (!registered && !entry) {
      return {
        ringUsable: null,
        deathClass: null,
        deathAt: 0,
        deathModelId: null,
      };
    }
    let ringUsable: boolean | null = null;
    if (registered) ringUsable = registered.ring.canServeNow();
    else if (entry)
      ringUsable = entry.ring === null ? null : entry.ring.usable > 0;
    return {
      ringUsable,
      deathClass: entry?.deathClass ?? null,
      deathAt: entry?.deathAt ?? 0,
      deathModelId: entry?.deathModelId ?? null,
    };
  };
}

export function buildAutoRouteSnapshot(
  routes: readonly RouteConfig[],
): RouteHealthSnapshot {
  const routeState = readRouteState();
  const health = routeHealth({
    providers: routes.map((route) => route.provider),
    routeState,
  });
  const byProvider = new Map(health.map((h) => [h.provider, h] as const));
  return {
    routes: routes.map((route) => {
      const summary = byProvider.get(route.provider);
      const entry = routeState.routes[route.provider];
      const ring =
        summary && summary.ring.present
          ? {
              usable: summary.ring.entries.filter((e) => !e.exhausted).length,
              total: summary.ring.entries.length,
            }
          : null;
      return {
        provider: route.provider,
        ring,
        deathClass: entry?.deathClass ?? null,
        deathAt: entry?.deathAt ?? 0,
        deathModelId: entry?.deathModelId ?? null,
        modelIds: route.modelIds ?? [],
        models: route.models ?? {},
      };
    }),
  };
}
