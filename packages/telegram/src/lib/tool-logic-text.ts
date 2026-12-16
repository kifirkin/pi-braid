/**
 * telegram_send tool logic validation and truncation helpers: param checks,
 * concise truncation, the over-limit error, and the effective cap.
 */

import { DEFAULT_SEND_MAX_CHARS } from "./telegram-settings.js";
import type {
  OverLimitStrategy,
  TelegramSendDeps,
  TelegramSendToolParams,
} from "./tool-logic-types.js";

/**
 * Validate tool params. Refuses empty/whitespace `text`.
 */
export function validateSendParams(
  params: Partial<TelegramSendToolParams>,
): { ok: true; text: string } | { ok: false; error: string } {
  const text = typeof params?.text === "string" ? params.text.trim() : "";
  if (!text) {
    return {
      ok: false,
      error: "telegram_send: `text` is required and must be non-empty",
    };
  }
  return { ok: true, text };
}

/**
 * Concise enforcement: returns the (trimmed) message, truncating with an
 * ellipsis when it exceeds `maxLen`. `truncated` flags the shortening so the
 * agent knows delivery was shortened. Used ONLY for an explicit
 * `strategy: "truncate"` choice (A1: no silent truncation path remains).
 */
export function enforceConcise(
  text: string,
  maxLen: number = DEFAULT_SEND_MAX_CHARS,
): { text: string; truncated: boolean } {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return { text: trimmed, truncated: false };
  const head = trimmed.slice(0, Math.max(0, maxLen - 1)).trimEnd();
  return { text: head + "…", truncated: true };
}

/**
 * Build the over-limit error the agent receives when nothing was sent (A1
 * default path). States the limit, the body size, and the three options —
 * the agent can then pick rich:true, a shorter text, or an explicit strategy.
 */
export function overLimitError(textLen: number, limit: number): string {
  return (
    `telegram_send: text is ${textLen} chars; the limit is ${limit} — NOTHING was sent. ` +
    `Pick one: rich:true (long formatted report, split-to-fit at Telegram's 4096-cap), ` +
    `shorter text, or strategy:"truncate" (explicit hard truncation) / strategy:"error" (this error).`
  );
}

/**
 * The cap a plain send actually enforces: the explicit `limit` when it is a
 * usable positive number, else the settings-driven default. Shared so the
 * pre-send length check and the conversion's `renderedCap` agree on one value.
 */
export function resolveEffectiveLimit(
  limit: unknown,
  defaultLimit: number,
): number {
  return typeof limit === "number" && Number.isFinite(limit) && limit >= 1
    ? Math.floor(limit)
    : defaultLimit;
}

/**
 * Resolve the outbound plain text under the truncation contract.
 *
 *   body ≤ effectiveLimit            -> send verbatim (no crafting)
 *   strategy "truncate" (explicit)   -> hard-truncate to the limit (skip crafting:
 *                                        the user chose truncate, not a rewrite)
 *   strategy "error" (explicit)      -> refuse (nothing sent)
 *   no strategy (default)            -> crafting model distills (stays; an LLM
 *                                        rewrite, not a truncate). Craft
 *                                        unavailable/failed/empty OR crafted
 *                                        result still over the limit -> ERROR.
 *                                        NEVER a silent hard truncate.
 *
 * Returns either the text to deliver (truncated:false unless the explicit
 * truncate strategy ran) or an `error` — the caller sends nothing on error.
 */
export async function resolveSendText(
  text: string,
  opts: {
    limit?: number;
    /** Cap when `limit` is absent (settings-driven; see TelegramSendDeps). */
    defaultLimit: number;
    strategy?: OverLimitStrategy;
    craft?: TelegramSendDeps["craft"];
  },
): Promise<{ text: string; truncated: boolean } | { error: string }> {
  const trimmed = text.trim();
  const effectiveLimit = resolveEffectiveLimit(opts.limit, opts.defaultLimit);

  if (trimmed.length <= effectiveLimit) {
    return { text: trimmed, truncated: false };
  }

  // Explicit strategy ALWAYS wins (and skips crafting — the user chose how
  // to handle THEIR text; a rewrite would not be their choice).
  if (opts.strategy === "truncate") {
    const enforced = enforceConcise(trimmed, effectiveLimit);
    return { text: enforced.text, truncated: true };
  }
  if (opts.strategy === "error") {
    return { error: overLimitError(trimmed.length, effectiveLimit) };
  }

  // Default path: try the crafting model (distillation stays per contract);
  // any failure — unavailable, malformed, or crafted-but-still-over — is an
  // ERROR to the agent (never a silent truncate). The error names the limit
  // and the options so the agent can pick rich / shorter / explicit strategy.
  if (opts.craft) {
    try {
      const crafted = await opts.craft(trimmed);
      if (crafted?.crafted && crafted.text?.trim()) {
        const craftedText = crafted.text.trim();
        if (craftedText.length <= effectiveLimit) {
          return { text: craftedText, truncated: false };
        }
        // Crafted but still over: fall through to the default error (the
        // distillation did not produce a deliverable message).
      }
    } catch {
      // crafting failed — fall through to the default error
    }
  }
  return { error: overLimitError(trimmed.length, effectiveLimit) };
}
