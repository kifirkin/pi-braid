/**
 * telegram_send delivery orchestration: the outbound gate call, the text and
 * voice paths, and outcome mapping back to the tool result.
 */

import type {
  TelegramReplyMarkup,
  TelegramSendResult,
} from "./telegram-client.js";
import { prepareDecisionOptions } from "./decision-buttons.js";
import { attachIdentity } from "./identity.js";
import { markAgentDeliveredMessage } from "./notify/agent-delivery.js";
import {
  createOutboundSender,
  type OutboundSender,
} from "./notify/outbound.js";
import { resolveSendMaxChars } from "./telegram-settings.js";
import {
  resolveEffectiveLimit,
  resolveSendText,
  validateSendParams,
} from "./tool-logic-text.js";
import type {
  TelegramSendDeps,
  TelegramSendOutcome,
  TelegramSendToolParams,
} from "./tool-logic-types.js";

/**
 * Telegram's caption cap for a media message. The voice path sends the body as
 * the voice note's caption, so the identity label competes with it for room.
 */
const TELEGRAM_MAX_CAPTION_LENGTH = 1024;

/**
 * The outbound gate for this send. Built per call: it is stateless beyond the
 * injected client, and the owner chat is resolved by the caller.
 */
function gateFor(deps: TelegramSendDeps): OutboundSender {
  return createOutboundSender({
    client: deps.client,
    token: deps.token,
    chatId: deps.chatId,
  });
}

/** Turn a gate refusal into the tool's outcome (undefined when not a refusal). */
function refusalOutcome(
  result: { refusal?: { rule: string; offset?: number; error: string } },
  extra: { truncated: boolean; charCount: number },
): TelegramSendOutcome | undefined {
  if (!result.refusal) return undefined;
  return {
    ok: false,
    error: result.refusal.error,
    truncated: extra.truncated,
    charCount: extra.charCount,
    channel: "text",
    rule: result.refusal.rule,
    ...(result.refusal.offset !== undefined
      ? { offset: result.refusal.offset }
      : {}),
  };
}

/**
 * Run the send. Orchestrates validate -> cap/craft/strategy -> deliver
 * text/voice. With `rich: true` the cap/craft step is SKIPPED: the text
 * is delivered verbatim, split-to-fit across Telegram's 4096 cap, honoring
 * `parse_mode`. On the plain path, over-limit without an explicit strategy
 * is an ERROR result (nothing sent) — never a silent truncate (A1).
 */
export async function runTelegramSend(
  params: Partial<TelegramSendToolParams>,
  deps: TelegramSendDeps,
): Promise<TelegramSendOutcome> {
  const outcome = await runTelegramSendInner(params, deps);
  // Use-time inbound-liveness guard: a successful
  // send is the worst moment for the poller to be silently dead — the owner
  // answers and nothing consumes it. Only ok outcomes carry the warning; the
  // intentional outbound-only mode satisfies the check via its dep closure.
  if (outcome.ok && deps.pollerRunning && !deps.pollerRunning()) {
    const pollerWarn = deps.workerRole
      ? "inbound poller OFF — the orchestrator seat owns the Telegram poller; this message is delivered without inbound (owner replies reach the seat session)"
      : "inbound poller OFF — owner replies won't reach the agent; enable via telegram_poller action=enable";
    outcome.warn = outcome.warn ? `${outcome.warn}; ${pollerWarn}` : pollerWarn;
  }
  return outcome;
}

async function runTelegramSendInner(
  params: Partial<TelegramSendToolParams>,
  deps: TelegramSendDeps,
): Promise<TelegramSendOutcome> {
  const validated = validateSendParams(params);
  if (!validated.ok) {
    return {
      ok: false,
      error: validated.error,
      truncated: false,
      charCount: 0,
      channel: "text",
    };
  }

  // Defensive limit validation: an explicit but malformed limit is refused,
  // never silently ignored (explicit params must not fall back quietly).
  if (
    params.limit !== undefined &&
    (typeof params.limit !== "number" ||
      !Number.isFinite(params.limit) ||
      params.limit < 1)
  ) {
    return {
      ok: false,
      error: "telegram_send: `limit` must be a positive number of characters",
      truncated: false,
      charCount: validated.text.length,
      channel: "text",
    };
  }
  if (
    params.strategy !== undefined &&
    params.strategy !== "truncate" &&
    params.strategy !== "error"
  ) {
    return {
      ok: false,
      error: 'telegram_send: `strategy` must be "truncate" or "error"',
      truncated: false,
      charCount: validated.text.length,
      channel: "text",
    };
  }

  // decision buttons (explicit param; malformed rows refuse the send)
  // Prepared once here, threaded into the delivery paths below. The voice
  // path cannot carry buttons through this tool, so the combination is
  // refused rather than silently dropping the keyboard.
  let decision: { token: string; keyboard: TelegramReplyMarkup } | undefined;
  if (params.options !== undefined || params.decisionToken !== undefined) {
    if (params.voice === true) {
      return {
        ok: false,
        error:
          "telegram_send: `options` are not supported on the voice path — send a text message to attach decision buttons",
        truncated: false,
        charCount: validated.text.length,
        channel: "voice",
      };
    }
    const prepared = prepareDecisionOptions(
      params.options,
      params.decisionToken,
    );
    if (!prepared.ok) {
      return {
        ok: false,
        error: prepared.error,
        truncated: false,
        charCount: validated.text.length,
        channel: "text",
      };
    }
    decision = { token: prepared.token, keyboard: prepared.keyboard };
  }

  const wantsVoice = params.voice === true;
  const voiceText = wantsVoice
    ? typeof params.voiceText === "string" && params.voiceText.trim()
      ? params.voiceText
      : validated.text
    : undefined;

  if (wantsVoice) {
    if (!deps.tts) {
      return {
        ok: false,
        error:
          "telegram_send: voice notes requested but no TTS source is configured " +
          '(braid.telegram.tts source is "none"). Pass `voice: false` (or omit) to send text.',
        truncated: false,
        charCount: validated.text.length,
        channel: "voice",
      };
    }
    let ogg: Buffer | Uint8Array;
    try {
      ogg = await deps.tts.synthesize(voiceText ?? validated.text);
    } catch (error) {
      return {
        ok: false,
        error: `telegram_send: voice synthesis failed — ${
          error instanceof Error ? error.message : String(error)
        }`,
        truncated: false,
        charCount: validated.text.length,
        channel: "voice",
      };
    }
    // The voice caption is a message too, so it carries the same label. The
    // caption is capped at 1024 by the API and the sender's words are not ours
    // to cut: when the label would push it past that cap, the caption ships as
    // authored (unlabelled) instead of truncated.
    const labelled = attachIdentity(validated.text);
    const caption =
      labelled.length <= TELEGRAM_MAX_CAPTION_LENGTH
        ? labelled
        : validated.text;
    const result: TelegramSendResult = await deps.client.sendVoiceNote(
      deps.token,
      deps.chatId,
      ogg,
      caption,
    );
    return resultToOutcome(result, {
      truncated: false,
      charCount: validated.text.length,
      channel: "voice",
    });
  }

  const parseMode =
    params.parse_mode === "HTML" || params.parse_mode === "Markdown"
      ? params.parse_mode
      : undefined;

  // rich path: no cap enforcement — split-to-fit + optional parse_mode
  if (params.rich === true) {
    const result = await gateFor(deps).send({
      text: validated.text,
      ...(parseMode ? { parseMode } : {}),
      rich: true,
      source: "tool",
      // Buttons ride the LAST chunk: the end of the report is where the
      // reader answers, and an early chunk would leave a stale keyboard
      // behind it.
      ...(decision ? { replyMarkup: decision.keyboard } : {}),
    });
    if (result.ok) {
      // The agent explicitly delivered a report — live-update finish() will
      // suppress its own separate turn summary (no duplicate message).
      markAgentDeliveredMessage();
      return {
        ok: true,
        messageId: result.messageIds[0],
        truncated: false,
        charCount: validated.text.length,
        channel: "text",
        chunks: result.total,
        ...(decision ? { decisionToken: decision.token } : {}),
        ...(result.converted ? { converted: result.converted } : {}),
        ...(result.downgraded
          ? {
              warn: "parse_mode Markdown dropped — text has unbalanced markdown delimiters",
            }
          : {}),
      };
    }
    return (
      refusalOutcome(result, {
        truncated: false,
        charCount: validated.text.length,
      }) ?? {
        ok: false,
        error: `telegram_send failed: ${result.error ?? "unknown error"}`,
        truncated: false,
        charCount: validated.text.length,
        channel: "text",
        chunks: result.total,
        ...(decision ? { decisionToken: decision.token } : {}),
      }
    );
  }

  // default (plain) path — truncation contract
  // Over-limit without an explicit strategy is an ERROR (nothing sent);
  // crafting still distills first; an explicit truncate strategy is the
  // only hard-truncation path. The default cap is long (sendMaxChars,
  // 4096 when unset): plain sends are verbatim up to Telegram's per-message
  // limit — there is no tweet-length default.
  const defaultLimit =
    typeof deps.sendMaxChars === "number" &&
    Number.isFinite(deps.sendMaxChars) &&
    deps.sendMaxChars >= 1
      ? Math.floor(deps.sendMaxChars)
      : resolveSendMaxChars();
  const effectiveLimit = resolveEffectiveLimit(params.limit, defaultLimit);
  const resolved = await resolveSendText(validated.text, {
    limit: params.limit,
    defaultLimit,
    strategy: params.strategy,
    craft: deps.craft,
  });
  if ("error" in resolved) {
    return {
      ok: false,
      error: resolved.error,
      truncated: false,
      charCount: validated.text.length,
      channel: "text",
    };
  }
  const { text, truncated } = resolved;
  // The GATE decides the wire, once: format resolution, HTML validation, and
  // the plain-length rule (a body over OUTBOUND_PLAIN_MAX_CHARS with neither
  // parse_mode nor rich is refused here — nothing is sent, and the error names
  // the rule, the length and the cap). A refusal is an outcome, never a throw.
  const result = await gateFor(deps).send({
    text,
    ...(parseMode ? { parseMode } : {}),
    rich: false,
    source: "tool",
    // A conversion must never push the body past the configured cap: over it,
    // the conversion is refused and the authored text ships (see
    // resolveDeliveryFormat's renderedCap).
    renderedCap: effectiveLimit,
    ...(decision ? { replyMarkup: decision.keyboard } : {}),
  });
  const refused = refusalOutcome(result, { truncated, charCount: text.length });
  if (refused) return refused;
  if (!result.ok) {
    return {
      ok: false,
      error: `telegram_send failed: ${result.error ?? "unknown error"}`,
      truncated,
      charCount: text.length,
      channel: "text",
      chunks: result.total,
      ...(decision ? { decisionToken: decision.token } : {}),
    };
  }
  markAgentDeliveredMessage();
  const sent: TelegramSendOutcome = {
    ok: true,
    ...(result.messageIds[0] !== undefined
      ? { messageId: result.messageIds[0] }
      : {}),
    truncated,
    ...(truncated
      ? {
          warn: 'message truncated to the explicit limit (strategy: "truncate")',
        }
      : {}),
    charCount: text.length,
    channel: "text",
    // One message is the plain path's normal shape; the count only appears
    // when the gate had to split (a converted body past Telegram's cap).
    ...(result.total > 1 ? { chunks: result.total } : {}),
    ...(result.converted ? { converted: result.converted } : {}),
    ...(decision ? { decisionToken: decision.token } : {}),
  };
  return sent;
}

function resultToOutcome(
  result: TelegramSendResult,
  extra: { truncated: boolean; charCount: number; channel: "text" | "voice" },
): TelegramSendOutcome {
  if (result.ok) {
    // The agent explicitly delivered a report — live-update finish() will
    // suppress its own separate turn summary (no duplicate message).
    markAgentDeliveredMessage();
    return {
      ok: true,
      messageId: result.messageId,
      truncated: extra.truncated,
      warn: extra.truncated
        ? `message truncated to the explicit limit (strategy: "truncate")`
        : undefined,
      charCount: extra.charCount,
      channel: extra.channel,
    };
  }
  return {
    ok: false,
    error: `telegram_send failed: ${result.error ?? "unknown error"}`,
    truncated: extra.truncated,
    warn: extra.truncated
      ? `message truncated to the explicit limit (strategy: "truncate")`
      : undefined,
    charCount: extra.charCount,
    channel: extra.channel,
  };
}
