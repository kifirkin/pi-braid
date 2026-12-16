/**
 * Outbound gate contract: the plain cap, request and plan shapes, refusal and
 * metrics records, and the sender interfaces. The gate entry re-exports every
 * name.
 */

import type {
  ParseMode,
  TelegramClient,
  TelegramReplyMarkup,
} from "../telegram-client.js";
import type { ConversionCounts } from "../format.js";

/** Longest body that may ship as PLAIN text with no parse mode and no `rich`. */
export const OUTBOUND_PLAIN_MAX_CHARS = 280;

/** Who asked for the message; the metrics bucket by it. */
export type OutboundSource =
  | "tool"
  | "tracked"
  | "summary"
  | "turn-notify"
  | "adherence-digest"
  | "watchdog-signal"
  | "outage-notify";

/** Why a body was refused before any network call. */
export type OutboundRefusalRule =
  | "plain-over-cap"
  | "unstructured-over-cap"
  | "unsupported-tag"
  | "unclosed-tag"
  | "stray-end-tag"
  | "html-syntax";

export interface OutboundRefusal {
  rule: OutboundRefusalRule;
  /** Body length at refusal time. */
  length: number;
  /** The rule's own offset in the body (the cap for `plain-over-cap`). */
  offset?: number;
  /** Offending tag name, lowercased, when the rule names one. */
  tag?: string;
  /** Owner-readable sentence naming the rule and the offending tag/offset. */
  error: string;
}

export interface OutboundRequest {
  text: string;
  /** Explicit `parse_mode` request. */
  parseMode?: ParseMode;
  /** Long-form request: may exceed the plain cap, converted once. */
  rich?: boolean;
  /**
   * Let the resolver pick Markdown for a well-formed no-request body (the
   * crafted-summary path). Off by default: a `rich` request keeps the legacy
   * behavior of leaving a plain body plain.
   */
  detectMarkdown?: boolean;
  /**
   * Wire cap for a conversion: a rendered body over it is refused and the
   * authored text ships instead (the tool's configured `sendMaxChars`).
   */
  renderedCap?: number;
  source: OutboundSource;
  /**
   * Label to attach instead of this process's own. Exactly one caller uses it:
   * the chat-keyed tracked message, whose persisted record outlives the process
   * that pinned it, so its label stays the pinner's. Every other caller omits
   * it and gets the line `identity.ts` renders from this process.
   */
  identityLine?: string;
  /** Inline keyboard, attached to the last chunk only. */
  replyMarkup?: TelegramReplyMarkup;
  /**
   * Events the caller folded into THIS message instead of sending each one
   * (the adherence meter's digest reports how many escalations it suppressed).
   * Recorded with the delivery, so the counter and the message agree.
   */
  suppressed?: number;
}

export type OutboundPlan =
  | {
      ok: true;
      /** The body to send (converted/sanitized once). */
      text: string;
      parseMode?: ParseMode;
      converted?: ConversionCounts;
      downgraded?: boolean;
    }
  | { ok: false; refusal: OutboundRefusal };

export interface OutboundMetricsSnapshot {
  /** Tracked "Working…" acks delivered (one per inbound batch, per chat). */
  trackedAcks: number;
  /** Owner-facing messages in the last hour, by source. */
  ownerMessagesLastHour: Partial<Record<OutboundSource, number>>;
  /** Owner-facing messages since the counters were last reset, by source. */
  ownerMessagesTotal: Partial<Record<OutboundSource, number>>;
  /** Escalations folded into an adherence digest (reported by the meter). */
  escalationsSuppressed: number;
  /** Refusals by rule, since the counters were last reset. */
  refusalsByRule: Partial<Record<OutboundRefusalRule, number>>;
  /** Rolling window the `LastHour` view uses. */
  windowMs: number;
}

export interface OutboundSendResult {
  ok: boolean;
  sent: number;
  total: number;
  messageIds: number[];
  source: OutboundSource;
  parseMode?: ParseMode;
  converted?: ConversionCounts;
  downgraded?: boolean;
  /** Present when the gate refused; nothing was sent in that case. */
  refusal?: OutboundRefusal;
  error?: string;
}

export interface OutboundSender {
  /** Plan without sending (the tracked-message text decisions use it). */
  plan(req: OutboundRequest): OutboundPlan;
  /** Plan then send; a refusal never reaches the client. */
  send(req: OutboundRequest): Promise<OutboundSendResult>;
}

export interface OutboundSenderDeps {
  client: Pick<TelegramClient, "sendMessage">;
  token: string;
  /** Target chat, or a resolver (the owner chat is captured at first inbound). */
  chatId: number | string | (() => number | string);
  /** Per-chunk cap (default Telegram's 4096). */
  maxLen?: number;
  log?: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    ...rest: unknown[]
  ) => void;
}
