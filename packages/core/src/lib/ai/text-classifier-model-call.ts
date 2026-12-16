/**
 * Model-call path for the text classifier: response label normalization,
 * the one-shot enlarged-budget retry, and the single attempt that builds
 * the callLlm request. normalizeLabel is re-exported by ./text-classifier.ts.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../core/logger.js";
import { callLlm } from "./llm-call.js";

const log = createLogger("text-classifier");

// ── Internals ────────────────────────────────────────────────────────────────

/**
 * Normalize a model response to a valid label.
 *
 * - If `validLabels` is provided, accept any label in that set
 *   (case-insensitive exact match). This is the multi-class path used by
 *   critics like `trajectoryPattern` that return hyphenated pattern names
 *   like "Read-Edit-Bash" instead of yes/no.
 * - Otherwise fall back to binary yes/no (the default for ~30 critics).
 *
 * Returns null if the response doesn't match. The classifier then falls
 * through to the next tier, rather than silently defaulting to "no" which
 * would mask the underlying prompt/model issue.
 *
 * Exported for testing.
 */
export function normalizeLabel(raw: string, validLabels?: string[]): string | null {
  const trimmed = raw.trim();
  // Empty or whitespace-only response: the model returned nothing.
  // Some smaller models (mistral-small, Venice-routed) do this when
  // uncertain or when the prompt format confuses them. We treat this
  // as unparseable (return null) so the classifier falls through to
  // the next tier, rather than silently defaulting to "no" which
  // would mask the underlying prompt/model issue.
  if (trimmed.length === 0) return null;
  const lower = trimmed.toLowerCase();
  // Multi-class path: any label in the whitelist is accepted verbatim.
  // We compare case-insensitively because some models (mistral-small
  // in particular) return "read-edit-bash" instead of "Read-Edit-Bash".
  if (validLabels && validLabels.length > 0) {
    const validSet = new Set(validLabels.map((l) => l.toLowerCase()));
    if (validSet.has(lower)) return lower;
    // Don't return null yet - fall through to the yes/no check below
    // in case the critic's validLabels is a small whitelist and the
    // model produced a "yes"/"no" answer (e.g. when uncertain about
    // which pattern fits). This is a defensive fallback.
  }
  // Binary yes/no path (default for the majority of critics).
  if (/^yes\b/.test(lower) || lower === "yes") return "yes";
  if (/^no\b/.test(lower) || lower === "no") return "no";
  return null;
}

/**
 * Budget for the one-shot retry after a model exhausts its output budget
 * without emitting text. Thinking spurts of ~3.3k tokens were observed for
 * deepseek-v4-1-flash on a hard classification prompt; 8k leaves headroom
 * while still bounding the worst-case burn of a single retry.
 */
const RETRY_BUDGET_TOKENS = 8_192;

/**
 * Attempt a single classification model call, plus a one-shot
 * enlarged-budget retry when the model exhausted its budget on reasoning.
 *
 * Retry rationale: `reasoning: "off"` is advisory. Providers that do not
 * honor it (venice-routed deepseek-v4-1-flash defaults to thinking when no
 * explicit effort is sent) let the thinking channel count against the
 * output budget; if it consumes the whole budget the response is
 * stopReason=length with no text at all. That is recoverable by giving the
 * model room to finish. Exactly one retry, only on that signature and only
 * on the default-budget path: an explicit maxTokens is the caller's hard
 * cap, and a non-empty unparseable answer is a prompt-format problem a
 * larger budget will not fix.
 *
 * Returns the full trimmed lowercase response on success, null on any failure.
 * The caller should use normalizeLabel() to parse the result.
 *
 * Signal handling:
 *   Threads `ctx.signal` (when present) through to callLlm. Without this,
 *   pressing ESC during the user's main turn only aborts the turn's LLM
 *   call - braid's parallel classify() / consolidation / sop-extractor
 *   calls keep running until their own internal timeouts fire, producing
 *   misleading "Request was aborted" error logs long after the user
 *   already moved.
 *
 *   ctx.signal is defined when the agent is streaming OR when its session
 *   signal is still active. For post-loop best-effort callers (e.g.
 *   detectPatternWithLLM from agent_end), ctx.signal is typically undefined
 *   because the agent is idle - in that case the internal timeout is the
 *   only abort path. That's the right behavior: post-loop work shouldn't
 *   abort when the agent goes idle.
 */
export async function tryModelCall(
  ctx: ExtensionContext,
  model: Model<Api>,
  systemPrompt: string,
  userMessage: string,
  maxTokens: number | undefined,
  timeoutMs: number,
  maxRetries = 0,
  validLabels?: string[],
): Promise<ModelCallOutcome> {
  const first = await attemptModelCall(
    ctx,
    model,
    systemPrompt,
    userMessage,
    maxTokens,
    timeoutMs,
    maxRetries,
    validLabels,
  );
  if (!first || first.ok || !first.budgetExhausted) return first;
  // An explicit budget is the caller's hard cap - never exceed it. The
  // retry exists for the default path, where callLlm sizes a budget
  // (1000-4000) without knowing the model thinks past it.
  if (maxTokens !== undefined) return first;

  const retryMaxTokens = Math.min(
    RETRY_BUDGET_TOKENS,
    // Never exceed the model's own output ceiling - a budget above it is a
    // client-side error, not a bigger answer.
    model.maxTokens ?? Number.POSITIVE_INFINITY,
  );
  log.debug(
    `[text-classifier] ${model.id} exhausted its output budget with no text; ` +
      `retrying once with maxTokens=${retryMaxTokens}`,
  );
  const retry = await attemptModelCall(
    ctx,
    model,
    systemPrompt,
    userMessage,
    retryMaxTokens,
    timeoutMs,
    maxRetries,
    validLabels,
  );
  // Prefer the retry's outcome either way: on success it carries the label,
  // on failure its reason contains the enlarged-budget diagnostic.
  return retry ?? first;
}

type ModelCallOutcome =
  | {
      ok: true;
      raw: string;
      label: string;
      usage: { input?: number; output?: number; totalTokens?: number } | undefined;
    }
  | { ok: false; reason: string; budgetExhausted?: boolean }
  | null;

/**
 * A single model call. Returns the parsed label on success, a failure
 * reason otherwise. `budgetExhausted` marks the stopReason=length + empty
 * response signature that tryModelCall retries with an enlarged budget.
 */
async function attemptModelCall(
  ctx: ExtensionContext,
  model: Model<Api>,
  systemPrompt: string,
  userMessage: string,
  maxTokens: number | undefined,
  timeoutMs: number,
  maxRetries = 0,
  validLabels?: string[],
): Promise<ModelCallOutcome> {
  try {
    const apiKey = await ctx.modelRegistry.getApiKeyForProvider(model.provider);
    if (!apiKey) return { ok: false, reason: `no API key for provider ${model.provider}` };

    const result = await callLlm(model, apiKey, systemPrompt, userMessage, {
      // maxTokens is conditionally included so undefined defaults
      // (let the provider / pi-ai decide) take effect. Passing
      // `undefined` explicitly would be a no-op in TypeScript but
      // the spread pattern is clearer at the call site.
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      temperature: 0,
      // Disable reasoning for yes/no classification.
      // Many modern models (mistral-small, minimax-m3, ...) have
      // `reasoning: true` by default. Thinking tokens count
      // against max_tokens, so even a generous budget can burn
      // entirely on thinking and produce 0 output tokens - the
      // 'unparseable label: ""' symptom. pi-ai's clampThinkingLevel
      // accepts "off" and gracefully maps it:
      //   - Models with "off" in their thinkingLevelMap: thinking
      //     disabled entirely (most efficient)
      //   - Models without "off" support: clamped to the lowest
      //     available level (e.g. "minimal")
      // For classification, "off" is the right choice - yes/no
      // is mechanical, no thinking needed.
      reasoning: "off",
      timeoutMs,
      maxRetries,
      // Thread the session signal so ESC + session-shutdown aborts
      // braid's parallel LLM calls cleanly instead of letting them
      // run until the internal timeout fires. ctx.signal is undefined
      // when the agent is idle (e.g. detectPatternWithLLM from agent_end),
      // so the spread skips cleanly and only the timeout-based abort
      // path remains.
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });

    if ("error" in result) {
      // Surface the actual error to the caller's log so the operator
      // can diagnose why the classifier is failing. The classify()
      // function threads this into the TIER 2/3 failed warn so the
      // user sees the actual underlying error in the TUI without
      // having to dig into /logs.
      log.debug(`[text-classifier] ${model.id} callLlm error: ${result.error}`);
      return { ok: false, reason: result.error };
    }

    const raw = result.text.trim();
    const label = normalizeLabel(raw, validLabels);
    if (!label) {
      // Model responded but with unparseable text. Distinguish the
      // "stopReason=length" case (model hit the output ceiling) from the
      // "model returned a wrong-format answer" case. Only the former is
      // recoverable - the caller retries it once at a larger budget; the
      // latter is a prompt-format issue and benefits from a clear
      // diagnostic in the user-facing warn.
      const stopReason = result.stopReason;
      // The retryable signature: the model spent its whole budget without
      // emitting any text at all (thinking-channel burn). A non-empty
      // answer that fails to parse is NOT retried.
      const budgetExhausted = stopReason === "length" && raw.length === 0;
      // When maxTokens is undefined (the new default for classifier
      // calls), we don't show the limit - the provider decides.
      const limitInfo = maxTokens !== undefined ? `/${maxTokens}` : "";
      const usageInfo = result.usage
        ? `, used ${result.usage.output ?? "?"}${limitInfo} tokens`
        : "";
      log.debug(
        `[text-classifier] ${model.id} returned unparseable label: ` +
          `${JSON.stringify(raw).slice(0, 200)} (stopReason=${stopReason ?? "?"}${usageInfo})`,
      );
      return {
        ok: false,
        reason:
          `unparseable label: ${JSON.stringify(raw).slice(0, 80)}` +
          (stopReason
            ? ` (stopReason=${stopReason}` +
              (result.usage?.output !== undefined
                ? `, used ${result.usage.output}${limitInfo} tokens`
                : "") +
              ")"
            : ""),
        budgetExhausted,
      };
    }

    return { ok: true, raw, label, usage: result.usage };
  } catch (e) {
    const message = (e as Error).message;
    log.debug(`[text-classifier] ${model.id} threw: ${message}`);
    return { ok: false, reason: `threw: ${message}` };
  }
}
