/**
 * telegram_send tool logic — pure, unit-testable without pi-core runtime.
 *
 * Responsibilities:
 *  - param validation: `text` is required and must be non-empty.
 *  - truncation contract: when text exceeds
 *    the applicable limit, the crafting model distills first (LLM rewrite);
 *    if that is unavailable/failed/still-over, the result is an ERROR to the
 *    agent (nothing sent) unless an explicit strategy:"truncate" was passed.
 *    There is NO silent hard-truncation path. `limit` (chars) sets an
 *    explicit cap; `strategy` ("truncate"|"error") is the explicit handling.
 *    Refuses empty.
 *  - delivery: text via sendMessage, or voice via sendVoiceNote when a TTS
 *    synthesis hook is supplied (when no TTS source is configured, requesting
 *    voice returns a clear error rather than silently sending text). Outbound
 *    carries NO [tg-end] marker — that marker is an INBOUND parse boundary
 *    only.
 */

export type {
  OverLimitStrategy,
  TelegramSendDeps,
  TelegramSendOutcome,
  TelegramSendToolParams,
  VoiceTtsHook,
} from "./tool-logic-types.js";
export {
  enforceConcise,
  overLimitError,
  validateSendParams,
} from "./tool-logic-text.js";
export { runTelegramSend } from "./tool-logic-send.js";
