/**
 * Public surface of the speech-to-text transcription module, re-exported from
 * its parts: constants and types, the single-round failover call and the
 * two-round reliable orchestrator. The one-request attempt stays out of this
 * surface.
 */

export {
  DEFAULT_STT_BASE_URL,
  DEFAULT_STT_MODEL,
  DEFAULT_STT_CHAT_BASE_URL,
  DEFAULT_STT_CHAT_MODEL,
  DEFAULT_STT_TRANSPORT_RETRY_DELAY_MS,
  isSttConfigured,
} from "./types.js";
export type {
  NormalizeBytesFn,
  SttConfig,
  SttKeyProvenance,
  TranscribeResult,
  TranscribeVoiceOptions,
} from "./types.js";
export { transcribeVoice } from "./voice.js";
export { transcribeVoiceReliable } from "./reliable.js";
export type { TranscribeVoiceReliableOptions } from "./reliable.js";
