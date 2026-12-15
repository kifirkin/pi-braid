/** Auxiliary LLM call entry point: retry, budget, concurrency and seams. */

import type { Api, Context, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { createLogger } from "../core/logger.js";
import { isContextWindowErrorText } from "../errors/llm-error.js";
import {
  calibrateEstimate,
  estimatePayloadTokens,
  resolveWindow,
} from "../detection/context-usage.js";
import { getLlmErrorListener, getLlmSuccessListener } from "../state/global-state.js";
import { guardAgainstDoomedSend } from "./presend-budget.js";
import { sanitizeLlmErrorForLog, sanitizeLlmRequestText } from "./payload-hygiene.js";
import type { LlmCallOptions, LlmCallResult } from "./llm-call-types.js";
import {
  _resolveCompletion,
  resolveSessionId,
  toSimpleStreamOptions,
} from "./llm-call-dispatch.js";
import {
  acquireModelSlot,
  armRateLimitCooldown,
  backoffDelay,
  combineSignals,
  DEFAULT_MAX_RETRIES,
  DEFAULT_SDK_RETRIES,
  isRateLimitError,
  isTransientError,
  MAX_RETRY_BACKOFF_MS,
  RATE_LIMIT_COOLDOWN_MS,
  rateLimitCooldownRemaining,
  releaseModelSlot,
  sleep,
} from "./llm-call-retry.js";
import { IMAGE_TOKEN_ALLOWANCE, refuseImages, userContent } from "./llm-call-images.js";
import {
  reportLlmFailureToKeyRing,
  reportLlmSuccessToKeyRing,
  runEmergencyOffloadForCall,
} from "./llm-call-seams.js";

const log = createLogger("llm-call");

// ── Public API ─────────────────────────────────────────────────────────────────

/**
 * Make an LLM call with two-tier retry, backoff, and rate-limit circuit breaker.
 *
 * Uses AbortSignal for timeout to avoid orphaned Promise.race timeouts.
 *
 * @param model        - pi-ai Model to call
 * @param apiKey       - API key for the provider
 * @param systemPrompt - System prompt text
 * @param userPrompt   - User message text
 * @param options      - Optional configuration
 * @returns `{ text }` on success or `{ error }` on failure
 */
export async function callLlm(
  model: Model<Api>,
  apiKey: string | undefined,
  systemPrompt: string,
  userPrompt: string,
  options: LlmCallOptions = {},
): Promise<LlmCallResult> {
  // Circuit breaker: skip while a recent 429 cooldown is active ───────
  const now = Date.now();
  const remaining = rateLimitCooldownRemaining(now);
  if (remaining > 0) {
    log.debug(`Skipping LLM call - rate-limit cooldown ${remaining}ms remaining`);
    return { error: "Rate-limit cooldown active" };
  }

  // Images: a request the model cannot read is refused before it is built,
  // not sent and reported as a provider error (or, worse, answered from the
  // text alone with no complaint about the missing picture).
  const images = options.images ?? [];
  const imageRefusal = refuseImages(model, images);
  if (imageRefusal !== null) return { error: imageRefusal };

  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;

  const maxTokens =
    options.maxTokens ?? Math.min(Math.max(1000, Math.floor(userPrompt.length / 8)), 4000);
  // 10-minute default (was 30s). Aborts should be signal-driven (ESC,
  // session shutdown), not timeout-driven. A timeout here is a fallback
  // for orphaned calls (caller crashed, signal never fired) -- not the
  // normal cancellation path. Callers can still pass a tighter
  // timeoutMs if they want a hard ceiling.
  const timeoutMs = options.timeoutMs ?? 600_000;
  const temperature = options.temperature ?? 0.1;
  const sdkMaxRetries = options.sdkRetries ?? DEFAULT_SDK_RETRIES;
  const signal = options.signal;

  // Internal-call body hygiene: redact raw edge/WAF page dumps, asset-sized
  // base64 runs, and the edge filter's own request trigger before they are
  // sent — a re-sent page fragment can trigger the same edge block that
  // produced it. No-op for normal prompts (identity).
  const systemSafe = sanitizeLlmRequestText(systemPrompt);
  const userSafe = sanitizeLlmRequestText(userPrompt);
  const requestRedactions = systemSafe.redactions + userSafe.redactions;
  if (requestRedactions > 0) {
    log.warn(
      `LLM request body sanitized before send (${requestRedactions} fragment(s) rewritten; edge/WAF hygiene)`,
    );
  }

  const context: Context = {
    systemPrompt: systemSafe.text,
    messages: [
      { role: "user", content: userContent(userSafe.text, images), timestamp: Date.now() },
    ],
  };

  // ── pre-send budget ──
  // A request over the window cannot succeed, and a provider 400 is a late,
  // expensive way to learn it. Measure the payload the provider would receive
  // (system + messages, calibrated against this session's own measured ratio),
  // add the output budget, and compare against the resolved window - a
  // configured cap binding below the model's window counts, because the
  // provider will refuse what the cap already refused.
  const resolvedWindow = resolveWindow((model as { contextWindow?: number }).contextWindow);
  const budget = await guardAgainstDoomedSend({
    measure: () =>
      calibrateEstimate(
        estimatePayloadTokens({ systemPrompt: context.systemPrompt, messages: context.messages }),
      ).tokens +
      images.length * IMAGE_TOKEN_ALLOWANCE,
    outputTokens: maxTokens,
    contextWindow: resolvedWindow.contextWindow,
    // The only compaction available to an auxiliary call is the published
    // offload: it shrinks the session's largest toolResults, which is where an
    // oversized prompt came from. One attempt; nothing freed means still over.
    compact: async () => (await runEmergencyOffloadForCall()) > 0,
    onRefusal: (line) => log.error(line),
    subject: "LLM call",
  });
  if (!budget.allowed) return { error: budget.line };

  // ── per-model concurrency limiter: acquire ONCE at function entry, release in finally ──
  // (One slot per callLlm invocation, not per retry - otherwise retries could
  // pile up beyond MAX_CONCURRENT_PER_MODEL.)
  await acquireModelSlot(model.id);

  // Emergency retry bookkeeping. A context_window (413) error
  // means the payload is too big — retrying the same payload is the quota
  // burn this fixes. On the FIRST such error we run the published emergency
  // offloader (deterministic size-driven shrink of the live session's largest
  // toolResults) and retry EXACTLY ONCE with the shrunk context. Never a
  // second emergency retry in one callLlm invocation: if the shrunk payload
  // still 413s, the error propagates (compaction/rotation owns the next move).
  let emergencyRetryUsed = false;

  try {
    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      // ── circuit breaker re-check inside retry loop ──
      if (rateLimitCooldownRemaining(Date.now()) > 0) {
        log.warn(`Skipping retry ${attempt} - rate-limit cooldown active`);
        return { error: "Rate-limit cooldown active" };
      }

      // ── ESC check: if the external signal already fired (e.g. during
      // backoff sleep), don't attempt another call. Without this, the
      // retry loop continues after abortable sleep resolves early, but
      // combineSignals returns only the timeout signal (s1 already
      // aborted -> returns s2), so the next attempt hangs until timeout.
      if (signal?.aborted) {
        log.debug("LLM call aborted (signal fired before retry attempt)");
        return { error: "Request was aborted" };
      }

      // Use AbortSignal for timeout instead of Promise.race - avoids orphaned timer
      const timeoutController = new AbortController();
      const timeoutId = setTimeout(
        () => timeoutController.abort(new Error("LLM call timeout")),
        timeoutMs,
      );

      // Combine external signal with timeout signal
      const combinedSignal = signal
        ? combineSignals(signal, timeoutController.signal)
        : timeoutController.signal;

      // Helper: clean up timeout + combined signal listeners after
      // each attempt. Aborting timeoutController triggers combineSignals'
      // built-in listener removal (onAbort removes itself from both
      // parent signals). Without this, stale listeners accumulate on
      // the external signal across retries -- a listener leak.
      const cleanupAttempt = (): void => {
        clearTimeout(timeoutId);
        // Abort the timeout controller to trigger combineSignals cleanup.
        // The combined controller is already abandoned (we have the result),
        // so aborting it is harmless.
        if (!timeoutController.signal.aborted) {
          timeoutController.abort();
        }
      };

      try {
        // Build the options object explicitly: `reasoning` is typed as the
        // SDK's ModelThinkingLevel (which includes "off") and crosses into
        // the registry's streamSimple through the single cast in
        // toSimpleStreamOptions.
        //
        // We always pass the reasoning value when set, including "off" -
        // pi-ai's clampThinkingLevel takes "off" and maps it (off if the
        // model supports it, else the lowest available level like "minimal").
        const simpleOptions: {
          apiKey: string | undefined;
          maxTokens: number;
          temperature: number;
          maxRetries: number;
          reasoning?: ModelThinkingLevel;
          signal: AbortSignal;
          sessionId?: string;
        } = {
          apiKey,
          maxTokens,
          temperature,
          maxRetries: sdkMaxRetries,
          signal: combinedSignal,
        };
        if (options.reasoning !== undefined) {
          simpleOptions.reasoning = options.reasoning;
        }
        const sessionId = resolveSessionId();
        if (sessionId !== undefined) {
          simpleOptions.sessionId = sessionId;
        }
        const result = await _resolveCompletion()(
          model as Model<Api>,
          context,
          toSimpleStreamOptions(simpleOptions),
        );

        cleanupAttempt();

        if (result.errorMessage) {
          // Raw text drives classification and the key-ring feed-back below;
          // the sanitized copy is what log lines and the caller see, so raw
          // HTTP block pages never reach either. See payload-hygiene.ts.
          const rawError = result.errorMessage;
          const safeError = sanitizeLlmErrorForLog(rawError);
          // ── emergency size-driven offload on 413 ──
          // The error classifier says context_window → the payload is too
          // big and shrinking it is the ONLY useful action. Run the
          // published emergency offloader (bypasses the health-gate by
          // construction: this path never consults SessionHealthState) and
          // retry exactly once. Consumer without the context-manager loaded
          // (runner or ctx provider absent) → fall through to the normal
          // error path, lossy-safe.
          if (!emergencyRetryUsed && isContextWindowErrorText(rawError)) {
            emergencyRetryUsed = true;
            const offloadResult = await runEmergencyOffloadForCall();
            if (offloadResult > 0) {
              log.warn(
                `LLM context-window error (413); emergency offload shrank the ` +
                  `context (${offloadResult} oversized toolResult(s) stubbed) — ` +
                  `retrying once with the shrunken payload`,
              );
              cleanupAttempt();
              attempt--; // do not burn a retry-ladder slot on the shrink
              continue;
            }
            emergencyRetryUsed = false; // nothing shrank — do not block a later retry
          }

          if (attempt <= maxRetries && isTransientError(rawError)) {
            const delay = Math.min(backoffDelay(attempt), MAX_RETRY_BACKOFF_MS);
            log.warn(
              `LLM transient error (attempt ${attempt}/${maxRetries + 1}), ` +
                `retrying in ${delay}ms: ${safeError}`,
            );

            if (isRateLimitError(rawError)) {
              armRateLimitCooldown();
            }

            // Pass signal so ESC during backoff aborts the retry
            // instead of letting it fire after the delay.
            await sleep(delay, signal);
            continue;
          }

          // Non-retryable or exhausted - log and return
          if (isRateLimitError(rawError)) {
            armRateLimitCooldown();
            log.warn(
              `LLM rate-limited, giving up (cooldown ${RATE_LIMIT_COOLDOWN_MS}ms): ${safeError}`,
            );
          } else if (
            // Demote "Request was aborted" to debug when caused by the
            // caller's external signal (ESC, session shutdown). These
            // are expected cancellations, not real errors. Without
            // this gate, the user sees an ERROR line every time they
            // press ESC during a turn that had braid LLM calls in
            // flight (consolidation, classify, sop-extract, etc.).
            //
            // The distinguishing signal is `signal.aborted` - it becomes
            // true when EITHER the timeout fires OR the external signal
            // fires. We can't tell them apart from `result.errorMessage`
            // alone (pi-ai returns "Request was aborted" for both), so
            // we check the original external signal: if it was set and
            // is now aborted, this is a user-driven cancellation.
            //
            // Universal fallback: if the error message contains
            // "abort" (any case) we also demote to debug. This covers
            // post-loop callers (heartbeat, context-hygiene) where
            // ctx.signal is undefined and the only abort source is
            // the timeout itself firing under session-end load - the
            // user didn't ask for that to be logged at ERROR.
            signal?.aborted === true ||
            /abort/i.test(rawError)
          ) {
            log.debug(
              `LLM call aborted (signal=${signal ? "set" : "unset"}, message=${safeError})`,
            );
          } else {
            log.error("LLM error:", safeError);
          }
          // Notify listener (Layer 2 wiring) - non-fatal if it throws.
          try {
            // The session-health listener classifies the RAW text — a
            // sanitized page would lose its rate-limit/edge category.
            getLlmErrorListener()?.(rawError);
          } catch {
            // non-fatal
          }
          // Feed the failure back into the key ring that owns this model so a
          // direct (non-message_end) 429/403 exhausts + rotates the same way
          // handleMessageEnd does. No-op when providers hasn't
          // published a handler or the model is foreign (lossy-safe).
          // Same for the key ring: its WAF/rotation classifier needs the raw
          // markup markers ("cf-ray", "<html", …) the sanitizer removes.
          reportLlmFailureToKeyRing(model, rawError);
          return { error: safeError };
        }

        // Success - extract text content
        const textContent = result.content.filter(
          (c): c is { type: "text"; text: string } => c.type === "text",
        );
        const text = textContent.length > 0 ? textContent[0].text : "";

        // Notify listener (Layer 2 wiring) - non-fatal if the listener throws.
        try {
          getLlmSuccessListener()?.();
        } catch {
          // non-fatal
        }
        // Feed the success back so the serving key's backoff is healed.
        reportLlmSuccessToKeyRing(model);

        // Surface stopReason and usage so callers can diagnose empty
        // responses (e.g. "stopReason=length" means the model hit the
        // max_tokens ceiling, which is why the response is empty).
        // pi-ai's Usage has fields { input, output, totalTokens, ... }
        // (not { inputTokens, outputTokens }) - the field names below
        // mirror the upstream type.
        //
        // Telemetry note (investigation): direct calls never pass
        // through pi-core's message pipeline, so this usage is returned
        // to the caller and has NO session-JSONL feed — all-zero usage
        // entries in session files are error-path zero-fills from failed
        // agent-loop requests (stopReason: "error", e.g. "Connection
        // error."), not unparsed direct-call usage. Verified:
        // 94/94 zero-usage entries across 22 sessions were error markers.
        return {
          text,
          stopReason: result.stopReason,
          usage: result.usage
            ? {
                input: result.usage.input,
                output: result.usage.output,
                totalTokens: result.usage.totalTokens,
              }
            : undefined,
        };
      } catch (err) {
        cleanupAttempt();
        const message = err instanceof Error ? err.message : String(err);
        const safeMessage = sanitizeLlmErrorForLog(message);
        const isTimeout =
          message.includes("timeout") ||
          message.includes("Timed") ||
          (err instanceof Error && err.name === "AbortError");
        // ── same emergency-offload exception as the
        // result.errorMessage path above — provider SDKs that THROW on 413
        // (instead of returning errorMessage) must get the same one-time
        // shrink + retry, or the quota-burn loop survives in that shape.
        if (!emergencyRetryUsed && isContextWindowErrorText(message)) {
          emergencyRetryUsed = true;
          const offloadResult = await runEmergencyOffloadForCall();
          if (offloadResult > 0) {
            log.warn(
              `LLM context-window error (413); emergency offload shrank the ` +
                `context (${offloadResult} oversized toolResult(s) stubbed) — ` +
                `retrying once with the shrunken payload`,
            );
            attempt--; // do not burn a retry-ladder slot on the shrink
            continue;
          }
          emergencyRetryUsed = false; // nothing shrank — do not block a later retry
        }
        if (attempt <= maxRetries && (isTimeout || isTransientError(message))) {
          const delay = Math.min(backoffDelay(attempt), MAX_RETRY_BACKOFF_MS);
          log.warn(
            `LLM error (attempt ${attempt}/${maxRetries + 1}), ` +
              `retrying in ${delay}ms: ${safeMessage}`,
          );
          // Pass signal so ESC during backoff aborts the retry.
          await sleep(delay, signal);
          continue;
        }
        // Demote to debug when an external signal (ESC / session shutdown)
        // caused the abort, OR when the message is itself an abort
        // (covered by the universal /abort/i fallback in the
        // result.errorMessage branch above). This matches the
        // demotion there. Without this, the catch path still emits
        // ERROR lines for expected cancellations and post-loop
        // timeouts fired under session-end load.
        if (signal?.aborted === true || /abort/i.test(message)) {
          log.debug(
            `LLM call aborted (signal=${signal ? "set" : "unset"}, message=${safeMessage})`,
          );
        } else {
          log.error(
            isTimeout
              ? `LLM call timed out after ${maxRetries + 1} attempts`
              : `LLM call failed: ${safeMessage}`,
          );
        }
        // Notify listener (Layer 2 wiring) - non-fatal if it throws.
        try {
          getLlmErrorListener()?.(message);
        } catch {
          // non-fatal
        }
        // Feed the failure back into the key ring — same seam as the
        // result.errorMessage path above (raw text for the same reason).
        reportLlmFailureToKeyRing(model, message);
        return { error: safeMessage };
      }
    }

    return { error: `LLM call failed after ${maxRetries + 1} attempts` };
  } finally {
    releaseModelSlot(model.id);
  }
}
