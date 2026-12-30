/**
 * virtual-router-chains-message-end.ts — chain-level message_end failover:
 * cooldown recording and the bounded retry-phrase flip after ring-lifecycle
 * settles.
 */

import type {
  ModelChainEntry,
  ModelChainLeg,
} from "./virtual-router-chains-config";
import {
  CHAIN_RETRY_MARKER,
  MAX_CHAIN_RETRY_FLIPS,
} from "./virtual-router-chains-config";
import {
  clearChainCooldown,
  getChainRetryFlips,
  isLegCooling,
  recordChainLegFailure,
  resetChainRetryFlips,
  setChainRetryFlips,
} from "./virtual-router-chains-state";
import {
  EXTERNAL_HEALTH,
  findChainLeg,
  resolveNow,
  selectFirstHealthyLeg,
  type ChainLegHealthFacts,
  type ChainSelectOptions,
} from "./virtual-router-chains-policy";

// message_end composition

export interface ChainMessageEndDeps {
  now?: number | (() => number);
  healthFor?: (leg: ModelChainLeg) => ChainLegHealthFacts;
  canResolve?: (provider: string, modelId: string) => boolean;
}

/**
 * Chain-level message_end handling, run AFTER ring-lifecycle's handler:
 *
 * - When ring-lifecycle already produced a replacement message (key rotation,
 *   route walk, WAF retry), the chain leaves the event alone: that retry is
 *   already scheduled and its `route("retry")` call will record the chain
 *   cooldown. This avoids a double marker rewrite breaking the ring path.
 * - A successful assistant message clears the leg's cooldown and resets the
 *   chain retry-episode counter.
 * - Aborted messages never trigger failover.
 * - An errored message matching a chain leg marks that leg cooling; when
 *   another chain leg is healthy/resolvable and the per-episode flip budget
 *   (MAX_CHAIN_RETRY_FLIPS) is not exhausted, one retry phrase marker is
 *   appended so pi-core re-runs the turn and `route("retry")` moves to the
 *   next leg. Re-delivery of the same failed message cannot loop: the leg is
 *   already cooling, so the second pass returns undefined.
 */
export function handleChainMessageEnd(
  event: any,
  settled: { message: any } | undefined,
  chains: readonly ModelChainEntry[],
  deps: ChainMessageEndDeps = {},
): { message: any } | undefined {
  if (settled?.message) return undefined; // ring-lifecycle owns this retry
  const message = event?.message;
  if (!message || message.role !== "assistant") return undefined;
  if (chains.length === 0) return undefined;

  const matching: Array<{ chain: ModelChainEntry; leg: ModelChainLeg }> = [];
  for (const chain of chains) {
    const leg = findChainLeg(chain, message.provider, message.model);
    if (leg) matching.push({ chain, leg });
  }
  if (matching.length === 0) return undefined;

  const now = resolveNow(deps.now);
  const healthFor = deps.healthFor ?? (() => EXTERNAL_HEALTH);

  if (message.stopReason === "aborted") return undefined;

  if (message.stopReason !== "error") {
    for (const { chain, leg } of matching) {
      clearChainCooldown(chain.name, leg);
      resetChainRetryFlips(chain.name);
    }
    return undefined;
  }

  const baseError = String(message.errorMessage ?? "");
  if (baseError.includes(CHAIN_RETRY_MARKER)) return undefined;

  const selectOpts: ChainSelectOptions = {
    now,
    healthFor,
    canResolve: deps.canResolve,
  };
  let rewrite = false;
  for (const { chain, leg } of matching) {
    if (isLegCooling(chain, leg, now)) continue; // already handled this leg
    recordChainLegFailure(chain, leg, baseError, now, chain.legs.indexOf(leg));
    const alternative = selectFirstHealthyLeg(chain, {
      ...selectOpts,
      exclude: leg,
    });
    if (!alternative) continue;
    const flips = getChainRetryFlips(chain.name);
    if (flips >= MAX_CHAIN_RETRY_FLIPS) continue;
    setChainRetryFlips(chain.name, flips + 1);
    rewrite = true;
  }
  if (!rewrite) return undefined;
  return {
    message: { ...message, errorMessage: `${baseError}${CHAIN_RETRY_MARKER}` },
  };
}
