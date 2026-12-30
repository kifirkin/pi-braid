/**
 * virtual-router-chains-state.ts — in-memory chain cooldown/retry state and
 * failure-class-aware cooldown durations. State lives on a process-wide
 * symbol so it survives across route calls without touching disk.
 */

import type {
  ModelChainEntry,
  ModelChainLeg,
} from "./virtual-router-chains-config";

// Process-wide cooldown and retry state (in-memory only)

interface ChainRuntimeState {
  /** `${chain}\0${provider}\0${model}` -> epoch ms the cooldown ends. */
  cooldowns: Map<string, number>;
  /** chain name -> chain-initiated retry flips in the current failure episode. */
  retryFlips: Map<string, number>;
}

const CHAIN_STATE_SYMBOL = Symbol.for(
  "pi-braid-providers.model-chain-state.v1",
);

function chainState(): ChainRuntimeState {
  const host = globalThis as Record<PropertyKey, unknown>;
  let state = host[CHAIN_STATE_SYMBOL] as ChainRuntimeState | undefined;
  if (!state) {
    state = { cooldowns: new Map(), retryFlips: new Map() };
    host[CHAIN_STATE_SYMBOL] = state;
  }
  return state;
}

function cooldownKey(chainName: string, leg: ModelChainLeg): string {
  return `${chainName}\u0000${leg.provider}\u0000${leg.model}`;
}

export function getChainCooldownUntil(
  chainName: string,
  leg: ModelChainLeg,
): number {
  return chainState().cooldowns.get(cooldownKey(chainName, leg)) ?? 0;
}

export function setChainCooldownUntil(
  chainName: string,
  leg: ModelChainLeg,
  until: number,
): void {
  chainState().cooldowns.set(cooldownKey(chainName, leg), until);
}

export function clearChainCooldown(
  chainName: string,
  leg: ModelChainLeg,
): void {
  chainState().cooldowns.delete(cooldownKey(chainName, leg));
}

export function getChainRetryFlips(chainName: string): number {
  return chainState().retryFlips.get(chainName) ?? 0;
}

export function setChainRetryFlips(chainName: string, count: number): void {
  if (count <= 0) chainState().retryFlips.delete(chainName);
  else chainState().retryFlips.set(chainName, count);
}

export function resetChainRetryFlips(chainName: string): void {
  chainState().retryFlips.delete(chainName);
}

/** Reset all in-memory chain state (tests only; production never calls it). */
export function resetChainStateForTest(): void {
  const state = chainState();
  state.cooldowns.clear();
  state.retryFlips.clear();
}

// Failure classification and cooldown durations

const QUOTA_AUTH_PATTERN =
  /insufficient_quota|billing|quota exceeded|quota|out of budget|usage limit|subscription_sharing|allowance|unauthorized|forbidden|\b401\b|\b403\b|"code"\s*:\s*"?1308/i;
const RATE_LIMIT_PATTERN = /\b429\b|rate.?limit|too many requests|throttl/i;

/** Class-dependent cooldown for one failed leg (ms). */
export function cooldownForFailure(
  errorText: unknown,
  chain: Pick<
    ModelChainEntry,
    "legCooldownMs" | "rateLimitCooldownMs" | "quotaCooldownMs"
  >,
  _legIndex = 0,
): number {
  const text = String(errorText ?? "");
  if (QUOTA_AUTH_PATTERN.test(text)) return chain.quotaCooldownMs;
  if (RATE_LIMIT_PATTERN.test(text)) return chain.rateLimitCooldownMs;
  return chain.legCooldownMs;
}

export function isLegCooling(
  chain: Pick<ModelChainEntry, "name">,
  leg: ModelChainLeg,
  now: number,
): boolean {
  return getChainCooldownUntil(chain.name, leg) > now;
}

/** Mark one leg cooling (never shortens an existing longer cooldown). */
export function recordChainLegFailure(
  chain: ModelChainEntry,
  leg: ModelChainLeg,
  errorText: unknown,
  now: number,
  legIndex = 0,
): number {
  const until = now + cooldownForFailure(errorText, chain, legIndex);
  if (until > getChainCooldownUntil(chain.name, leg)) {
    setChainCooldownUntil(chain.name, leg, until);
  }
  return until;
}
