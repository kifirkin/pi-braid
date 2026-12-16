/**
 * Tier ordering and the Tier 0 binary gate for the text classifier: the
 * ordered LLM tier list built from the modelPreference strategy and the
 * one-token yes/no pre-check. Used by ./text-classifier.ts.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../core/logger.js";
import { resolveUtilityModel } from "./model-resolver.js";
import { callLlm } from "./llm-call.js";
import type { ClassifierOptions } from "./text-classifier-types.js";

const log = createLogger("text-classifier");

// ── Tier Descriptor ────────────────────────────────────────────────────────

/** A single tier in the LLM fallback chain with model eagerly resolved. */
interface TierDescriptor {
  name: "utility" | "session";
  model: Model<Api>;
  confidence: number;
}

/**
 * Build the ordered list of LLM tiers based on the modelPreference strategy.
 *
 * The merged role supplies the one auxiliary model: "quality" keeps the
 * session model first, every other preference puts the role first. Tiers that
 * resolve to the same provider/model pair are deduped, so a role configured
 * to the session model does not cost two attempts.
 *
 * The heuristic (tier 1) is always evaluated before this function is called.
 */
export function buildTierOrder(
  modelPreference: NonNullable<ClassifierOptions["modelPreference"]>,
  ctx: ExtensionContext,
): TierDescriptor[] {
  const utility = resolveUtilityModel(ctx);
  const session = ctx.model;

  const roleTier: TierDescriptor | undefined = utility
    ? { name: "utility", model: utility, confidence: 0.9 }
    : undefined;
  const sessionTier: TierDescriptor | undefined = session
    ? { name: "session", model: session, confidence: 0.6 }
    : undefined;

  const ordered = modelPreference === "quality" ? [sessionTier, roleTier] : [roleTier, sessionTier];

  const seen = new Set<string>();
  const tiers: TierDescriptor[] = [];
  for (const tier of ordered) {
    if (!tier) continue;
    const key = `${tier.model.provider ?? "unknown"}/${tier.model.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    tiers.push(tier);
  }
  return tiers;
}

// ── Binary Gate (Tier 0) ─────────────────────────────────────────────────────

/**
 * Tier 0: Binary gate — ultra-cheap yes/no pre-check.
 *
 * For binary classification, the model's first-token logits already encode the
 * full decision. We don't need 30-50 tokens of structured output — just 1 token
 * at temperature=0 gives the model's argmax prediction.
 *
 * Based on research:
 *   - "Calibrated Large Language Models for Binary Question Answering" (2407.01122)
 *   - Logit probing / logprob-based classification (arcturus-labs.com 2025)
 *   - Token-level probability estimation (ericjinks.com 2025)
 *
 * Strategy:
 *   1. Try the utility model first (cheapest available)
 *   2. Fall back to the session model
 *   3. If neither produces a clear yes/no, return null → falls through to existing cascade
 *
 * Cost: 1 output token on success (vs ~30-50 for full cascade).
 * Timeout: 10s per model (fast failure is better than waiting).
 */
export async function binaryGate(
  ctx: ExtensionContext,
  systemPrompt: string,
  userMessage: string,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  const utilityModel = resolveUtilityModel(ctx);
  const models = [
    { name: "utility", model: utilityModel },
    { name: "session", model: ctx.model },
  ].filter((m) => m.model !== undefined);

  for (const { name, model } of models) {
    try {
      const apiKey = await ctx.modelRegistry.getApiKeyForProvider(model!.provider);
      if (!apiKey) continue;

      const result = await callLlm(model!, apiKey, systemPrompt, userMessage, {
        maxTokens: 1,
        temperature: 0,
        reasoning: "off",
        timeoutMs: 10_000,
        ...(signal ? { signal } : {}),
      });

      if ("error" in result) {
        log.debug(`[text-classifier] binary gate (${name}) error: ${result.error}`);
        continue;
      }

      const raw = result.text.trim().toLowerCase();
      if (raw === "yes" || raw === "no") {
        log.debug(`[text-classifier] binary gate (${name}): "${raw}" (1 token)`);
        return raw;
      }

      log.debug(`[text-classifier] binary gate (${name}) ambiguous: "${raw}"`);
    } catch (e) {
      log.debug(`[text-classifier] binary gate (${name}) threw: ${(e as Error).message}`);
    }
  }

  return null;
}
