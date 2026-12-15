/**
 * [stakes-invariant]: this module and the rest of lib/ai/ must never
 * include downstream-stakes signals in the LLM call context. The judge
 * (whether human, LLM-as-judge, or programmatic) evaluates pure
 * correctness; the agent being judged sees no signal about what the
 * judgment is for, and the prompt carries no stakes-awareness block.
 * The test-arxiv-citations.mjs and test-prompt-builder-directive.mjs
 * suites verify the agent-side invariant.
 *
 * Dispatches auxiliary LLM calls through the session's model registry
 * (ctx.modelRegistry.streamSimple, read from the published extension context)
 * with a two-tier retry strategy:
 *
 * Tier 1 - Provider SDK: Handles fast transient blips (quick network drops)
 *           via the registry call's maxRetries (default: 3 SDK-level retries).
 * Tier 2 - This module: Handles sustained rate limits with longer backoff
 *           (5s -> 15s -> 30s -> 60s) so the provider gets real cooldown time.
 *
 * When no context has been published, the call degrades to pi-ai's compat
 * transport (credential only, no session id or configured headers) so an
 * auxiliary role keeps working; one warning per process announces it. See
 * completeAuxCall.
 *
 * A rate-limit circuit breaker skips calls for 60s after a 429 to avoid
 * cascading failures during provider congestion.
 *
 * Usage:
 *   callLlm(model, apiKey, systemPrompt, userPrompt, options)
 *   Returns { text } on success or { error } on failure (discriminated union).
 *   const text = result.text;
 *
 *   callVision(model, apiKey, systemPrompt, instruction, images, options)
 *   The same union with image parts attached to the user message. A model
 *   that declares no image input is refused before anything is sent, so a
 *   text-only model can never quietly answer about an image it never saw.
 *
 * Entry point: importers keep this path; each export lives in one sibling:
 *   ./llm-call-core.ts        callLlm
 *   ./llm-call-vision.ts      callVision
 *   ./llm-call-types.ts       LlmImagePart, LlmCallResult, LlmCallOptions
 *   ./llm-call-dispatch.ts    completion dispatch, session id, test override
 *   ./llm-call-retry.ts       retry ladder, breaker, limiter, abort helpers
 *   ./llm-call-images.ts      image refusal and user content
 *   ./llm-call-seams.ts       key ring feedback, route usability, emergency offload
 */

// ── LLM call listeners (Layer 2 wiring) ─────────────────────────────────────
//
// The session-recovery proposal routes every LLM call outcome
// through SessionHealthState. To avoid forcing every call site to pass a
// callback, we expose a process-wide listener registration. The enforcement
// extension registers listeners at session_start with a closure over the
// current ctx; calls go to whichever listener is currently registered.
//
// Single-listener design: only one consumer is expected (the enforcement
// extension). Multi-session / multi-consumer scenarios are a future concern.
//
// Listener slots live in `lib/state/global-state.ts` to satisfy the
// no-module-level-let contract; this file uses getter/setter wrappers.

// Re-export the setter so existing callers (enforcement extension) keep
// working without changes.
export { setLlmCallListeners } from "../state/global-state.js";
export type { LlmErrorListener, LlmSuccessListener } from "../state/global-state.js";

export type { LlmCallOptions, LlmCallResult, LlmImagePart } from "./llm-call-types.js";
export { callLlm } from "./llm-call-core.js";
export { callVision } from "./llm-call-vision.js";
export { __setCompleteSimpleForTest } from "./llm-call-dispatch.js";
export { __resetRateLimitCooldownForTest, combineSignals } from "./llm-call-retry.js";
export { isModelRouteUsable } from "./llm-call-seams.js";
