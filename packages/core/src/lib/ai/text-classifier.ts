/**
 * Text Classifier - lightweight classification with a configurable role model.
 *
 * Four-tier fallback (logit-probe first):
 *   Tier 0 (binary gate): Ultra-cheap yes/no pre-check via maxTokens=1, temperature=0.
 *           Cost: 1 output token. Returns the model's argmax prediction for yes/no.
 *           Falls through on any non-yes/no response. Enabled via binaryGate: true.
 *   Tier 1: Heuristic fallback callback (caller-provided). Fast, free.
 *           If it returns a clear "yes"/"no", use it with 0.7 confidence.
 *   Tier 2: Merged role model (utilityModel, via /utility-model or settings.json)
 *   Tier 3: Session model (ctx.model)
 *
 * The merged role is the one auxiliary role: "quality" puts the session model
 * first, every other preference puts the role first, and a model configured
 * once can no longer appear as two tiers.
 *
 * The heuristic tier is preferred over LLM because it's instant and costs nothing.
 * The binary gate is preferred over heuristic because it costs 1 token and gives
 * a calibrated LLM judgment (not a fragile regex).
 *
 * Entry point: importers keep this path; each part lives in one sibling:
 *   ./text-classifier-types.ts       ClassifierCriteria, ClassificationResult, ClassifierOptions
 *   ./text-classifier-gate.ts        buildTierOrder, Tier 0 binary gate
 *   ./text-classifier-model-call.ts  normalizeLabel, tryModelCall, attemptModelCall
 */

import { createLogger } from "../core/logger.js";
import { recordCriticCall } from "./critic-stats.js";
import { getCacheKey, getCachedResult, setCachedResult } from "./critic-cache.js";
import { binaryGate, buildTierOrder } from "./text-classifier-gate.js";
import { tryModelCall } from "./text-classifier-model-call.js";
import type {
  ClassificationResult,
  ClassifierCriteria,
  ClassifierOptions,
} from "./text-classifier-types.js";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

const log = createLogger("text-classifier");

// ── Classify ─────────────────────────────────────────────────────────────────

/**
 * Classify text using the four-tier fallback system (heuristic-first).
 *
 * Tier 1 (heuristic) runs first - it's fast and free. Only if the heuristic
 * returns something ambiguous or isn't provided do we consult LLM tiers.
 *
 * Tier flow by modelPreference (see ClassifierOptions for details):
 *   "balanced" (default): heuristic -> role -> session
 *   "quality":            heuristic -> session -> role
 *   "speed" / "max":      heuristic -> role -> session (same as balanced)
 *
 * @param ctx - Extension context for model resolution + API keys.
 * @param criteria - Prompt templates (system + user with {{key}} placeholders).
 * @param substitutions - Key-value pairs to replace `{{key}}` in prompts.
 * @param options - Optional: maxTokens, timeoutMs, heuristic fallback, modelPreference.
 * @returns ClassificationResult with label, confidence, tier, and latency.
 */
export async function classify(
  ctx: ExtensionContext,
  criteria: ClassifierCriteria,
  substitutions: Record<string, string>,
  options?: ClassifierOptions,
): Promise<ClassificationResult> {
  const start = Date.now();
  // Default maxTokens: undefined (was 64, was 16, was 10).
  //
  // Why we removed the default entirely:
  //   1. Yes/no answers are 1-2 tokens. The model can stop early
  //      without us capping it.
  //   2. Setting maxTokens too LOW (10, 16) caused the empty-string
  //      bug for reasoning-capable models (mistral-small,
  //      minimax-m3) - thinking tokens ate the budget and
  //      produced 0 output tokens.
  //   3. Setting maxTokens too HIGH (64, 1000) is a no-op for
  //      classification - the model uses 1-2 tokens either way.
  //
  // Undefined does NOT mean "no cap": callLlm sizes a default from the
  // prompt length (1000-4000 tokens). A reasoning-capable model that
  // ignores `reasoning: "off"` can burn that entire budget on its
  // thinking channel and return no text at all (stopReason=length, the
  // empty-label symptom). tryModelCall's one-shot enlarged-budget retry
  // covers that signature.
  //
  // Callers can still pass `maxTokens` explicitly if they need a
  // hard cap (e.g., for a custom reason).
  const maxTokens = options?.maxTokens;
  // 10-minute default per tier (was 8s; bestEffort was 3s). Aborts
  // should be signal-driven (ESC, session shutdown), not
  // timeout-driven. A timeout here is a fallback for orphaned calls
  // (caller crashed, signal never fired) - not the normal
  // cancellation path. Slow models (minimax-m3, mistral-small)
  // regularly take 3-5s for a single classification, but worst-case
  // paths (large prompts, network jitter, session-end backpressure)
  // can take 30s+. Callers can still pass a tighter timeoutMs if
  // they want a hard ceiling.
  //
  // The bestEffort flag no longer affects the timeout - it now only
  // demotes failure logs to debug. Both modes get the same 10-min
  // default; the difference is just whether aborts are noisy.
  const timeoutMs = options?.timeoutMs ?? 600_000;
  // Demote the per-tier failure warns and the "ALL TIERS FAILED" warn
  // to debug when bestEffort is set OR the failure was an abort.
  // Aborts at session end are expected behavior (the session signal
  // cascades to in-flight calls), not real failures.
  const logTierFailure = (reason: string): void => {
    if (options?.bestEffort || /abort/i.test(reason)) {
      log.debug(`[text-classifier] ${reason}`);
    } else {
      log.warn(`[text-classifier] ${reason}`);
    }
  };

  // Build prompts (needed early for LLM tiers)
  const userMessage = replacePlaceholders(criteria.userPrompt, substitutions);

  // ── Tier 0: Binary gate (ultra-cheap, 1 token) ───────────────────────────
  // For binary yes/no classifiers, the model's first-token logits at
  // temperature=0 give the argmax prediction for the cost of 1 output token.
  // Falls through to the heuristic + LLM cascade on any non-yes/no response.
  //
  // Default: enabled for all binary (yes/no) classifiers. Disabled for
  // multi-class classifiers (those with validLabels) since the gate only
  // handles yes/no. Callers can explicitly set binaryGate: false to opt out.
  const opts = options;
  const useBinaryGate =
    opts?.binaryGate ?? (!opts?.validLabels || (opts.validLabels?.length ?? 0) === 0);
  if (useBinaryGate && opts?.tierPolicy !== "always-llm") {
    const gateLabel = await binaryGate(ctx, criteria.systemPrompt, userMessage, ctx.signal);
    if (gateLabel) {
      const latency = Date.now() - start;
      log.debug(`[text-classifier] TIER 0 (binary gate): "${gateLabel}" ${latency}ms (1 token)`);
      if (opts?.label) recordCriticCall(opts.label, "gate", latency);
      // Cache the binary gate result so subsequent identical calls
      // skip the gate entirely (cache hit returns instantly).
      if (opts?.label) {
        setCachedResult(getCacheKey(opts.label, criteria.systemPrompt, userMessage), {
          label: gateLabel,
          confidence: 0.5,
          raw: gateLabel,
          tier: "gate",
          latencyMs: latency,
        });
      }
      return {
        label: gateLabel,
        confidence: 0.5,
        raw: gateLabel,
        tier: "gate",
        latencyMs: latency,
      };
    }
    log.debug("[text-classifier] TIER 0 (binary gate) ambiguous, falling to TIER 1");
  }

  // ── Tier 1: Heuristic fallback (fast, no LLM cost) ──────────────────────
  // Skipped entirely when tierPolicy === "always-llm" (accuracy-critical
  // classifiers where a wrong heuristic answer is worse than LLM cost).
  if (options?.fallback && options?.tierPolicy !== "always-llm") {
    const heuristicLabel = await options.fallback();
    const lower = heuristicLabel?.trim().toLowerCase();
    // Accept any non-empty short string as a valid fallback label.
    // Previously the check was `=== "yes" || === "no"` which silently
    // dropped fallbacks returning labels like "positive"/"negative",
    // "rate_limit"/"server_error", "SHALL"/"MUST"/"SHOULD"/"MAY",
    // "STABLE"/"DEGRADED", "pipeline"/"loop"/"info"/"edit" -- and
    // consulted the LLM anyway, defeating the "fast and free" promise
    // of tier 1 for ~30% of critics.
    //
    // Sanity cap at 20 chars: a real classification label is short;
    // anything longer is probably a verbose error message and should
    // fall through to the LLM.
    if (lower && lower.length > 0 && lower.length <= 20) {
      // If a validLabels whitelist is set, the heuristic's answer must
      // match. Otherwise fall through to LLM. This prevents the
      // tier-1 widening bug from silently accepting wrong categories.
      const inValidSet = !options.validLabels || options.validLabels.includes(lower);
      if (inValidSet) {
        // tierPolicy === "fallback-only" reduces confidence to 0.5 to
        // signal the heuristic is known-fragile; downstream code can
        // treat this as "trust but verify".
        const confidence = options.tierPolicy === "fallback-only" ? 0.5 : 0.7;
        const latency = Date.now() - start;
        log.debug(`[text-classifier] TIER 1 (heuristic): "${lower}" ${latency}ms`);
        if (options.label) recordCriticCall(options.label, "heuristic", latency);
        return {
          label: lower,
          confidence,
          raw: heuristicLabel,
          tier: "heuristic",
          latencyMs: latency,
        };
      }
      log.debug(
        `[text-classifier] TIER 1 heuristic "${lower}" not in validLabels, falling to TIER 2`,
      );
    }
    // Heuristic was ambiguous - fall through to LLM
    log.debug("[text-classifier] Heuristic ambiguous, falling to TIER 2");
  } else if (options?.tierPolicy === "always-llm") {
    log.debug("[text-classifier] TIER 1 skipped (tierPolicy=always-llm)");
  }

  // ── Cache check: between Tier 1 (heuristic) and Tier 2 (LLM) ─────────────
  // Skip the cache for tierPolicy=always-llm (the caller explicitly wants
  // an LLM call, not a cached or heuristic result). Also skip when no
  // label is provided (we have nothing to record the cache hit against
  // and the caller doesn't care about analytics).
  if (options?.label && options?.tierPolicy !== "always-llm") {
    const cacheKey = getCacheKey(options.label, criteria.systemPrompt, userMessage);
    const cached = getCachedResult(cacheKey);
    if (cached) {
      const latency = Date.now() - start;
      log.debug(
        `[text-classifier] CACHE HIT for "${options.label}" ${latency}ms (was ${cached.tier})`,
      );
      // Record as "cache" tier with the cached usage (0 tokens since the
      // result was from cache, not an LLM call) so analytics can
      // distinguish cache hits from heuristic wins.
      recordCriticCall(options.label, "cache", latency, {
        input: 0,
        output: 0,
      });
      return {
        label: cached.label,
        confidence: cached.confidence,
        raw: cached.raw,
        tier: "cache",
        latencyMs: latency,
      };
    }
  }

  // ── LLM Tier loop: strategy-driven ordering ─────────────────────────────
  // Build the ordered list of model tiers based on modelPreference strategy.
  // Each tier is tried in sequence; the first success wins.
  const tierOrder = buildTierOrder(options?.modelPreference ?? "balanced", ctx);
  const failureReasons: string[] = [];

  for (const [tierIndex, tier] of tierOrder.entries()) {
    const tierNum = tierIndex + 2; // LLM tiers start at 2 (tier 1 = heuristic)

    const result = await tryModelCall(
      ctx,
      tier.model,
      criteria.systemPrompt,
      userMessage,
      maxTokens,
      timeoutMs,
      0, // maxRetries: 0 - classify calls should fail fast, not retry
      options?.validLabels,
    );

    if (result && result.ok) {
      const latency = Date.now() - start;
      log.debug(
        `[text-classifier] TIER ${tierNum} (${tier.name} -> ${tier.model.id}): "${result.label}" ${latency}ms`,
      );
      if (options?.label) recordCriticCall(options.label, tier.name, latency, result.usage);
      // Cache the result for future identical calls within TTL
      if (options?.label) {
        setCachedResult(getCacheKey(options.label, criteria.systemPrompt, userMessage), {
          label: result.label,
          confidence: tier.confidence,
          raw: result.raw,
          tier: tier.name,
          latencyMs: latency,
        });
      }
      return {
        label: result.label,
        confidence: tier.confidence,
        raw: result.raw,
        tier: tier.name,
        latencyMs: latency,
      };
    }

    const reason = result && !result.ok ? result.reason : "unknown failure";
    failureReasons.push(`TIER ${tierNum} (${tier.name} '${tier.model.id}'): ${reason}`);
    logTierFailure(`TIER ${tierNum} failed (${tier.name} model '${tier.model.id}'): ${reason}.`);
  }

  const latency = Date.now() - start;
  const allFailedMsg =
    `ALL TIERS FAILED - returning "unknown" ${latency}ms. ` + failureReasons.join(" ");
  logTierFailure(allFailedMsg);
  if (options?.label) recordCriticCall(options.label, "failed", latency);
  return { label: "unknown", confidence: 0, raw: "", tier: "failed", latencyMs: latency };
}

/**
 * Replace `{{key}}` placeholders with values from the substitutions map.
 * Uses single-pass regex to prevent cross-key injection:
 * if a substitution value contains `{{otherKey}}`, it won't be re-processed.
 * Exported for testing.
 */
export function replacePlaceholders(
  template: string,
  substitutions: Record<string, string>,
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => substitutions[key] ?? `{{${key}}}`);
}

// ── Re-exports ───────────────────────────────────────────────────────────────

export { normalizeLabel } from "./text-classifier-model-call.js";
export type {
  ClassificationResult,
  ClassifierCriteria,
  ClassifierOptions,
} from "./text-classifier-types.js";
