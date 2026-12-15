/**
 * Image-part validation and user-content assembly for auxiliary LLM calls.
 * Re-exported by ./llm-call.ts.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { LlmImagePart } from "./llm-call-types.js";

/**
 * Tokens the pre-send budget counts per attached image.
 *
 * The payload estimator reads text only: an image block contributes its
 * `mimeType` and nothing of its `data` (see estimateMessageTokens in
 * detection/context-usage.ts), so without this allowance an image-heavy
 * request looks free and the guard waves through a payload the provider then
 * rejects. An image is priced by its pixels, not its bytes, and a full-page
 * capture is a few thousand tokens on every provider that accepts one: OpenAI
 * at high detail tiles a 1440x3000 capture into 18 tiles (~3.2K tokens),
 * Anthropic's pixel rule puts the same image near 1.6K after its own downscale.
 * This constant is the conservative ceiling of that range, so the estimate errs
 * toward refusing rather than toward a doomed send.
 */
export const IMAGE_TOKEN_ALLOWANCE = 4_000;

/**
 * The one place that decides whether a request carrying images may be built.
 * Null means yes. A refusal names the model, what it declares, and the offending
 * part, because the caller's next move (pick another model, re-encode the
 * image) depends on which of those failed.
 */
export function refuseImages(model: Model<Api>, images: readonly LlmImagePart[]): string | null {
  if (images.length === 0) return null;
  const declared = model.input ?? [];
  if (!declared.includes("image")) {
    return (
      `Image input refused: ${model.provider ?? "unknown"}/${model.id} declares input ` +
      `[${declared.join(", ") || "text"}] and does not accept images. A vision call needs an ` +
      `image-capable model; resolveVisionModel names one for the current session.`
    );
  }
  for (let index = 0; index < images.length; index++) {
    const image = images[index];
    const position = `Image part ${index + 1} of ${images.length}`;
    if (typeof image.data !== "string" || image.data.length === 0) {
      return `${position} carries no data. Expected base64 image bytes, not an empty string.`;
    }
    if (typeof image.mimeType !== "string" || !/^image\/[a-z0-9.+-]+$/i.test(image.mimeType)) {
      return (
        `${position} declares no image MIME type (got ${JSON.stringify(image.mimeType)}). ` +
        `Expected a type such as "image/png".`
      );
    }
  }
  return null;
}

/**
 * The user message content: a plain string for a text call, text-then-images for
 * a vision call. The text block comes first so an instruction that says "the
 * image below" reads in the order it was written.
 */
export function userContent(
  text: string,
  images: readonly LlmImagePart[],
):
  | string
  | Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> {
  if (images.length === 0) return text;
  return [
    { type: "text", text },
    ...images.map((image) => ({
      type: "image" as const,
      data: image.data,
      mimeType: image.mimeType,
    })),
  ];
}
