/**
 * virtual-router-chains-policy.ts — health facts, leg selection and the pure
 * order-is-preference routing policy for `braid/<name>` chains.
 */

import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { deathInForce } from "./virtual-router-health";
import { resolveThinkingLevel } from "./virtual-router-thinking";
import type {
  ModelChainEntry,
  ModelChainLeg,
} from "./virtual-router-chains-config";
import {
  isLegCooling,
  recordChainLegFailure,
} from "./virtual-router-chains-state";

// Health facts and selection

export interface ChainLegHealthFacts {
  /**
   * Whether the leg's route ring has a usable key. `null` means the provider
   * is not a route in this package's route table (for example `kimi-coding`
   * with an OAuth credential): it is treated as having external credentials
   * and is never skipped for lacking a ring.
   */
  ringUsable: boolean | null;
  deathClass?: string | null;
  deathAt?: number;
  deathModelId?: string | null;
}

export const EXTERNAL_HEALTH: ChainLegHealthFacts = {
  ringUsable: null,
  deathClass: null,
  deathAt: 0,
  deathModelId: null,
};

export function healthFactsFromSnapshot(
  snapshot: {
    routes: readonly {
      provider: string;
      ring: { usable: number; total: number } | null;
      deathClass: string | null;
      deathAt: number;
      deathModelId: string | null;
    }[];
  },
  provider: string,
): ChainLegHealthFacts {
  const entry = snapshot.routes.find((route) => route.provider === provider);
  if (!entry) return EXTERNAL_HEALTH;
  return {
    ringUsable: entry.ring === null ? null : entry.ring.usable > 0,
    deathClass: entry.deathClass,
    deathAt: entry.deathAt,
    deathModelId: entry.deathModelId,
  };
}

export interface ChainSelectOptions {
  now: number;
  healthFor?: (leg: ModelChainLeg) => ChainLegHealthFacts;
  canResolve?: (provider: string, modelId: string) => boolean;
  /** A leg to avoid (the leg that just failed on a retry). */
  exclude?: ModelChainLeg | null;
}

function sameLeg(
  a: ModelChainLeg | null | undefined,
  b: ModelChainLeg,
): boolean {
  return !!a && a.provider === b.provider && a.model === b.model;
}

export function chainLegHealthy(
  chain: Pick<ModelChainEntry, "name" | "primaryHealthMs">,
  leg: ModelChainLeg,
  opts: ChainSelectOptions,
): boolean {
  if (isLegCooling(chain, leg, opts.now)) return false;
  if (opts.canResolve && !opts.canResolve(leg.provider, leg.model)) {
    return false;
  }
  const facts = (opts.healthFor ?? (() => EXTERNAL_HEALTH))(leg);
  if (facts.ringUsable === false) return false;
  if (
    deathInForce(facts.deathClass ?? null, facts.deathAt ?? 0, {
      now: opts.now,
      freshnessMs: chain.primaryHealthMs,
    })
  ) {
    if (!facts.deathModelId || facts.deathModelId === leg.model) {
      return false;
    }
  }
  return true;
}

/** First healthy leg in configured order (optionally excluding one leg). */
export function selectFirstHealthyLeg(
  chain: ModelChainEntry,
  opts: ChainSelectOptions,
): ModelChainLeg | null {
  for (const leg of chain.legs) {
    if (opts.exclude && sameLeg(opts.exclude, leg)) continue;
    if (!chainLegHealthy(chain, leg, opts)) continue;
    return leg;
  }
  return null;
}

/** First leg that resolves in the registry, ignoring health and cooldowns. */
export function selectFirstResolvableLeg(
  chain: ModelChainEntry,
  opts: {
    canResolve?: (provider: string, modelId: string) => boolean;
    exclude?: ModelChainLeg | null;
  },
): ModelChainLeg | null {
  for (const leg of chain.legs) {
    if (opts.exclude && sameLeg(opts.exclude, leg)) continue;
    if (opts.canResolve && !opts.canResolve(leg.provider, leg.model)) continue;
    return leg;
  }
  return null;
}

export function findChainLeg(
  chain: ModelChainEntry,
  provider: unknown,
  model: unknown,
): ModelChainLeg | null {
  if (typeof provider !== "string" || typeof model !== "string") return null;
  return (
    chain.legs.find(
      (leg) => leg.provider === provider && leg.model === model,
    ) ?? null
  );
}

// Routing

export interface ChainRouteState {
  lastProvider: string;
  lastModel: string;
  why: string;
  ts: number;
}

export interface ChainRouterRequest {
  model: Model<Api>;
  thinkingLevel: string;
  reason: string;
  previous?: { model: Model<Api>; thinkingLevel?: string } | undefined;
  failed?:
    | {
        model: Model<Api>;
        thinkingLevel?: string;
        message?: { errorMessage?: string } | undefined;
      }
    | undefined;
  state?: unknown;
}

export interface ChainRouteDeps {
  now?: number | (() => number);
  healthFor?: (leg: ModelChainLeg) => ChainLegHealthFacts;
  canResolve?: (provider: string, modelId: string) => boolean;
  findModel?: (provider: string, modelId: string) => Model<Api> | undefined;
}

export interface ChainRouteResult {
  model: Model<Api>;
  thinkingLevel: ModelThinkingLevel;
  state: ChainRouteState;
  leg?: ModelChainLeg;
}

export function resolveNow(now: number | (() => number) | undefined): number {
  if (typeof now === "function") return now();
  return typeof now === "number" ? now : Date.now();
}

function syntheticModel(leg: ModelChainLeg): Model<Api> {
  return {
    provider: leg.provider,
    id: leg.model,
    baseUrl: leg.baseUrl ?? "",
    api: "",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 0,
    maxTokens: 0,
  } as unknown as Model<Api>;
}

function resolveLegModel(
  leg: ModelChainLeg,
  deps: ChainRouteDeps,
): Model<Api> | undefined {
  if (!deps.findModel) return syntheticModel(leg);
  const found = deps.findModel(leg.provider, leg.model);
  if (!found) return undefined;
  return leg.baseUrl
    ? ({ ...found, baseUrl: leg.baseUrl } as Model<Api>)
    : found;
}

function canResolveLeg(leg: ModelChainLeg, deps: ChainRouteDeps): boolean {
  if (deps.canResolve) return deps.canResolve(leg.provider, leg.model);
  if (deps.findModel) return !!deps.findModel(leg.provider, leg.model);
  return true;
}

function requestedLevel(request: ChainRouterRequest): string {
  return request.failed?.thinkingLevel ?? request.thinkingLevel;
}

function buildChainResult(
  request: ChainRouterRequest,
  leg: ModelChainLeg | null,
  why: string,
  deps: ChainRouteDeps,
  now: number,
  modelOverride?: Model<Api>,
): ChainRouteResult {
  const fallback =
    request.previous?.model ?? request.failed?.model ?? request.model;
  const target =
    modelOverride ?? (leg ? resolveLegModel(leg, deps) : undefined) ?? fallback;
  const thinkingLevel = resolveThinkingLevel(target, requestedLevel(request));
  const state: ChainRouteState = {
    lastProvider: target.provider,
    lastModel: target.id,
    why,
    ts: now,
  };
  return { model: target, thinkingLevel, state, ...(leg ? { leg } : {}) };
}

/**
 * Pure chain routing policy. Order IS preference:
 * - `continuation`: stay on `previous.model` while it is in the chain and not
 *   cooling, else pick the first healthy leg from the top.
 * - `retry`: record the failed leg's class-dependent cooldown, then pick the
 *   first healthy leg (avoiding the failed one).
 * - `user` / `direct`: pick the first healthy leg from the top of the chain,
 *   so an expired primary cooldown recovers back to the primary.
 */
export function routeChain(
  chain: ModelChainEntry,
  request: ChainRouterRequest,
  deps: ChainRouteDeps = {},
): ChainRouteResult {
  const now = resolveNow(deps.now);
  const healthFor = deps.healthFor ?? (() => EXTERNAL_HEALTH);
  const canResolve = (provider: string, modelId: string): boolean =>
    canResolveLeg({ provider, model: modelId }, deps);
  const selectOpts: ChainSelectOptions = {
    now,
    healthFor,
    canResolve,
  };

  if (request.reason === "continuation" && request.previous) {
    const previous = request.previous.model;
    const leg = findChainLeg(chain, previous.provider, previous.id);
    if (leg && !isLegCooling(chain, leg, now) && canResolveLeg(leg, deps)) {
      return buildChainResult(
        request,
        leg,
        "continuation",
        deps,
        now,
        previous,
      );
    }
  }

  if (request.reason === "retry" && request.failed) {
    const failed = request.failed.model;
    const failedLeg = findChainLeg(chain, failed.provider, failed.id);
    if (failedLeg) {
      const index = chain.legs.indexOf(failedLeg);
      recordChainLegFailure(
        chain,
        failedLeg,
        request.failed.message?.errorMessage ?? "",
        now,
        index,
      );
    }
    const picked =
      selectFirstHealthyLeg(chain, { ...selectOpts, exclude: failedLeg }) ??
      selectFirstResolvableLeg(chain, { canResolve, exclude: failedLeg }) ??
      selectFirstResolvableLeg(chain, { canResolve }) ??
      null;
    return buildChainResult(request, picked, "failover-retry", deps, now);
  }

  const picked = selectFirstHealthyLeg(chain, selectOpts);
  if (picked) {
    const index = chain.legs.indexOf(picked);
    const why =
      request.reason === "user"
        ? index === 0
          ? "user-primary"
          : "user-fallback"
        : index === 0
          ? "direct-primary"
          : "direct-fallback";
    return buildChainResult(request, picked, why, deps, now);
  }
  const resolvable = selectFirstResolvableLeg(chain, { canResolve });
  if (resolvable) {
    const why =
      request.reason === "user" ? "user-last-resort" : "direct-last-resort";
    return buildChainResult(request, resolvable, why, deps, now);
  }
  // A continuation whose previous model vanished (or a retry with no covered
  // leg) falls through here: keep the best physical model request carries so
  // pi ends the request with an honest routing failure instead of a throw.
  const why =
    request.reason === "continuation"
      ? "continuation-passthrough"
      : request.reason === "user"
        ? "user-passthrough"
        : "direct-passthrough";
  return buildChainResult(request, null, why, deps, now);
}
