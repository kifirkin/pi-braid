/**
 * telegram_send tool logic types: params, outcome, and dependency contracts
 * shared by the tool's validation and delivery modules.
 */

import type { DecisionOptionRows } from "./decision-buttons.js";
import type { ConversionCounts } from "./format.js";
import type { ParseMode, TelegramClient } from "./telegram-client.js";

/**
 * Over-limit strategies (truncation contract):
 * an explicit `strategy` always wins; the DEFAULT when the body exceeds the
 * applicable cap with no explicit choice is an ERROR to the agent — never a
 * silent hard truncate. The crafting-model distillation stays the automatic
 * first rescue (an LLM rewrite, not a truncate); only its FAILURE falls
 * through to the default error.
 */
export type OverLimitStrategy = "truncate" | "error";

export interface TelegramSendToolParams {
  text: string;
  voice?: boolean;
  voiceText?: string;
  /** Rich-format parse mode (HTML | Markdown). Honored on the text path. */
  parse_mode?: ParseMode;
  /** Rich mode: text may exceed the default cap — split-to-fit instead. */
  rich?: boolean;
  /**
   * Explicit char cap for the plain path (default: the settings-driven
   * `braid.telegram.sendMaxChars`, 4096 when unset). An explicit limit is a
   * user choice: text within the limit sends verbatim; over the limit the
   * `strategy` applies (default: error, never truncate).
   */
  limit?: number;
  /**
   * Explicit over-limit handling: "truncate" hard-truncates to the limit
   * (ellipsis, `truncated:true`), "error" refuses with an explanatory error.
   * When set, crafting is SKIPPED — an explicit strategy means deliver MY text
   * (sized), not a rewrite. Absent + over limit + craft failed → error.
   */
  strategy?: OverLimitStrategy;
  /**
   * Decision buttons: 1-2 rows of up to 4 `{ label, value }` buttons attached
   * to the message as an inline keyboard. A tap reaches the agent as an
   * inbound `[decision] <token> → <label> (<value>)` message, carrying the
   * recommendation mark when the tapped button was marked `recommended`. At
   * most one button per row may be marked, and its rendered text gains the
   * mark; two in one row refuse the whole send. Malformed rows refuse the
   * whole send too (nothing delivered).
   */
  options?: DecisionOptionRows;
  /**
   * Correlation id for the decision buttons (1-16 chars of A-Za-z0-9_-).
   * Generated when omitted; echoed back on every tap and returned in the
   * outcome. Only meaningful together with `options`.
   */
  decisionToken?: string;
}

export interface TelegramSendOutcome {
  ok: boolean;
  messageId?: number;
  error?: string;
  /**
   * true ONLY when the delivered text was hard-truncated to the applicable
   * limit via an EXPLICIT `strategy: "truncate"` choice. There is no silent
   * truncation path anymore (A1): over-limit without an explicit strategy is
   * an error result, and the crafting path is an LLM rewrite (never flagged
   * as truncation).
   */
  truncated: boolean;
  warn?: string;
  /**
   * Per-kind counts of MarkdownV2 delimiter pairs (`**bold**`, `__underline__`,
   * `~strike~`, `||spoiler||`, `` `code` ``) that were rewritten to HTML so the
   * delivered message renders them instead of showing the raw markers. Present
   * only when a conversion happened and the message shipped as HTML.
   */
  converted?: ConversionCounts;
  charCount: number;
  channel: "text" | "voice";
  /** Rich split-to-fit: number of messages sent (1 = single message). */
  chunks?: number;
  /**
   * Correlation id carried by the decision buttons (present when `options`
   * were sent): a tap returns as `[decision] <token> → <label> (<value>)`,
   * with the recommendation mark before the option when that button was the
   * marked one.
   */
  decisionToken?: string;
  /**
   * Set when the outbound gate REFUSED the body before any network call: the
   * rule that refused it, and where in the body (the cap offset, or the
   * offending tag's offset). `error` carries the same sentence for a human.
   */
  rule?: string;
  offset?: number;
}

/** Optional TTS hook. When absent, voice delivery is refused with a clear error. */
export interface VoiceTtsHook {
  /**
   * Synthesize `text` into OGG/Opus bytes for a Telegram voice note. A throw
   * is surfaced by runTelegramSend as a failed voice outcome — never a silent
   * text fallback.
   */
  synthesize(text: string): Promise<Buffer | Uint8Array>;
}

export interface TelegramSendDeps {
  client: Pick<TelegramClient, "sendMessage" | "sendVoiceNote">;
  token: string;
  chatId: number | string;
  /** Voice path. Absent (no TTS source configured) => voice is refused. */
  tts?: VoiceTtsHook;
  /**
   * LLM-crafted content hook: on the default over-limit path (no
   * explicit strategy), the crafting model produces the actual message
   * instead of truncation. Return `null` when crafting is unavailable/not
   * applicable — the caller now ERRORS (A1: never silent-truncate) instead
   * of falling back to a hard truncate. When present, the hook is also used
   * for /telegram send. Never decorates with [tg-end].
   */
  craft?: (text: string) => Promise<{ text: string; crafted: boolean } | null>;
  /**
   * Default cap override — tests/wiring seam. Absent: the settings-driven
   * `braid.telegram.sendMaxChars` (4096 when unset), read per call so an
   * edit to ~/.pi/agent/settings.json applies without a restart.
   */
  sendMaxChars?: number;
  /**
   * Inbound-poller liveness check: consulted
   * AFTER a successful send — when it returns false the outcome gains a
   * `warn`, because a dead poller means the owner's reply is never consumed
   * and the agent waits forever. Intentional outbound-only deployments
   * (BRAID_TG_POLL_DISABLED) pass () => true. Absent => no check.
   */
  pollerRunning?: () => boolean;
  /**
   * Worker-role send: the poller is the orchestrator seat's machine-wide
   * singleton, so the dead-poller warning must NOT advise enabling it —
   * the seat owns inbound; this delivery is outbound-only.
   */
  workerRole?: boolean;
}
