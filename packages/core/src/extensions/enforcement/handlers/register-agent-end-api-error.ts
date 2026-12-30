// register-agent-end-api-error - Error classification when the run ends
// with an API error.
//
// pi-core 0.85.1 has no auto_retry_end extension event: when the provider
// keeps erroring past the auto-retry budget, the agent run simply ends with
// the last assistant message stopReason "error". Register on agent_end and
// classify the final error for the whisper.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AGENT_END } from "../../../lib/core/event-names.js";
import { sendEnforcementWhisper } from "../whisper.js";
import { getState } from "../state.js";
import { classify } from "../../../lib/ai/text-classifier.js";
import { CRITICS } from "../../../lib/ai/critic-registry.js";
import { errorTypeFallback } from "../../../lib/ai/critic-fallbacks.js";
import { classifyLlmError } from "../../../lib/errors/llm-error.js";
import { recordRouteFailure } from "../session-health.js";
import {
  clearErrorNoticeLatches,
  evaluateErrorNotice,
  formatErrorNotice,
  isSuccessfulAssistantTurn,
} from "../../../lib/detection/error-notice-latch.js";

/**
 * True for synthetic retry text injected by model-fallback (never a real
 * provider response and never evidence that the run ended on a dead provider).
 * Treating it as an API error fired "API error ended the run" while pi-core was
 * actively retrying the turn on the fallback model, and polluted route latches.
 */
export function isSyntheticModelFallbackError(errorMsg: unknown): boolean {
  return (
    typeof errorMsg === "string" &&
    /model-fallback moved this session|model-failback switched/i.test(errorMsg)
  );
}

export function registerAgentEndApiErrorHandler(pi: ExtensionAPI): void {
  pi.on(AGENT_END, async (event: any, ctx: ExtensionContext) => {
    if (!getState(ctx).enforcementActive) return;

    const messages: any[] = event?.messages ?? [];
    let lastAssistant: any = null;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === "assistant") {
        lastAssistant = messages[i];
        break;
      }
    }
    if (!lastAssistant) return;

    // A completed assistant turn is the recovery signal: the outage latches and
    // their doubled backoffs reset so a later outage speaks at once.
    if (lastAssistant.stopReason !== "error") {
      if (isSuccessfulAssistantTurn(lastAssistant)) {
        clearErrorNoticeLatches(getState(ctx).errorNoticeLatch);
      }
      return;
    }

    const finalError: string = lastAssistant.errorMessage ?? "Unknown error";
    if (isSyntheticModelFallbackError(finalError)) return;

    getState(ctx).validationFailures++;

    // Count the failure for the route-failure latch BEFORE the nudge cooldown
    // below: the cooldown throttles the message, not the observation. A run
    // that ends on a provider error is the only evidence the latch has, and
    // the auxiliary calls classifyRetryError makes are excluded from it by
    // design (they are what releases the latch, never what feeds it).
    try {
      recordRouteFailure(ctx, classifyLlmError(finalError).category);
    } catch {
      // A broken counter must never suppress the nudge.
    }

    const errorType = await classifyRetryError(finalError, ctx);
    const decision = evaluateErrorNotice(getState(ctx).errorNoticeLatch, errorType, Date.now());
    if (!decision.emit) return;

    // The run already ended on the error: park the guidance for the next
    // prompt instead of forcing a continuation turn.
    sendEnforcementWhisper(
      pi,
      ctx,
      formatErrorNotice(decision.clazz, finalError, decision.suppressedCount),
      false,
      { delivery: "park" },
    );
  });
}

async function classifyRetryError(errorMsg: string, ctx: ExtensionContext): Promise<string> {
  try {
    const result = await classify(
      ctx,
      CRITICS.errorType.criteria,
      { errorMsg },
      {
        timeoutMs: 60_000,
        label: CRITICS.errorType.label,
        fallback: () => errorTypeFallback(errorMsg),
      },
    );
    return result.label;
  } catch {
    return errorTypeFallback(errorMsg);
  }
}
