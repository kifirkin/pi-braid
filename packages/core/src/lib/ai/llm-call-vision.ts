/**
 * Vision entry point: wraps callLlm with image parts attached to the user
 * message. Re-exported by ./llm-call.ts.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { LlmCallOptions, LlmCallResult, LlmImagePart } from "./llm-call-types.js";
import { callLlm } from "./llm-call-core.js";

// ── Vision ────────────────────────────────────────────────────────────────────

/**
 * Make an auxiliary call that carries images: the same dispatch, retry ladder,
 * circuit breaker, pre-send budget and key-ring feedback as `callLlm`, with the
 * images attached to the user message.
 *
 * Why this is a wrapper and not a second dispatcher: every policy the text
 * path carries (per-model concurrency, transient retry with the backoff
 * ceiling, the 413 emergency offload, the listener and key-ring seams) applies
 * to a vision call exactly as it applies to a text one. A copy would drift from
 * that policy at the first fix made in one place, and a vision call that does
 * not feed the key ring back is a route that keeps failing without rotating.
 * The image-specific decisions - is this model image-capable, is this part a
 * real image - are the only ones the wrapper owns.
 *
 * `instruction` is the user turn; `images` are attached after it, in order, so
 * a caller can refer to "the first image" and mean what it sent.
 */
export async function callVision(
  model: Model<Api>,
  apiKey: string | undefined,
  systemPrompt: string,
  instruction: string,
  images: readonly LlmImagePart[],
  options: Omit<LlmCallOptions, "images"> = {},
): Promise<LlmCallResult> {
  if (images.length === 0) {
    return {
      error:
        "Image input refused: a vision call needs at least one image part. " +
        "Use callLlm for a text-only request.",
    };
  }
  return callLlm(model, apiKey, systemPrompt, instruction, { ...options, images });
}
