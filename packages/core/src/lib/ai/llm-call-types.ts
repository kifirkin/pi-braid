/**
 * Public option and result types for auxiliary LLM calls. Re-exported by
 * ./llm-call.ts.
 */

import type { ModelThinkingLevel } from "@earendil-works/pi-ai";

/**
 * One image attached to an auxiliary request: base64 bytes and the MIME type
 * they carry. `data` is the payload itself, without a `data:` prefix.
 */
export interface LlmImagePart {
  /** Base64 payload. */
  data: string;
  /** Declared MIME type, e.g. "image/png". The transport passes it through. */
  mimeType: string;
}

/**
 * What an auxiliary call returns: the text (with the stop reason and usage the
 * provider reported) or one line naming why it failed. A vision call returns
 * the same shape, so a caller never branches on which kind of call it made.
 */
export type LlmCallResult =
  | {
      text: string;
      stopReason?: string;
      usage?: { input?: number; output?: number; totalTokens?: number };
    }
  | { error: string };

export interface LlmCallOptions {
  /** Temperature for generation. Default: 0.1 */
  temperature?: number;
  /** Max output tokens. Default: auto from prompt length (1000-4000) */
  maxTokens?: number;
  /**
   * Reasoning effort level - the SDK's own thinking-level union, so every
   * level pi-ai defines is nameable here: "off" through "max". Pass "off"
   * to disable thinking entirely for short mechanical tasks (yes/no
   * classification, polishing). Pass "high" / "xhigh" / "max" for tasks
   * that benefit from extended thinking (e.g. the think tool's review pass).
   *
   * Reasoning tokens count against max_tokens for most providers, so a
   * yes/no classifier with default reasoning enabled will burn its entire
   * budget on thinking and produce 0 output tokens (the empty-string
   * symptom).
   *
   * "off" is not part of the SDK's stream-options `ThinkingLevel` union;
   * pi-ai's clampThinkingLevel takes it and maps it anyway:
   *   - Models with "off" in their thinkingLevelMap: thinking disabled
   *     entirely (most efficient)
   *   - Models without "off" support: clamped to the lowest available level
   *     (e.g. "minimal")
   * The value therefore crosses the stream-options boundary through the
   * single cast in toSimpleStreamOptions.
   *
   * Default: undefined (provider default).
   */
  reasoning?: ModelThinkingLevel;
  /** Per-attempt timeout in ms. Default: 600000 (10 min) */
  timeoutMs?: number;
  /** Outer retry attempts. Default: 5 */
  maxRetries?: number;
  /** Inner SDK retries per attempt. Default: 3 */
  sdkRetries?: number;
  /** Optional AbortSignal for cancellation */
  signal?: AbortSignal;
  /**
   * Image parts attached to the user message. `callVision` is the entry point
   * that sets this: a text call leaves it out and its user content stays a
   * plain string, so the request shape of every existing caller is unchanged.
   *
   * The model's declared input is checked here as well as in `callVision`,
   * because the transport would otherwise drop the image silently or return a
   * provider error that reads like a transient failure.
   */
  images?: readonly LlmImagePart[];
}
