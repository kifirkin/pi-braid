/**
 * Public surface of the Telegram Bot API client, re-exported from its parts:
 * types, transport constants and error class, outbound calls, inbound calls
 * and the bound-fetch client factory. Module-private transport helpers stay
 * out of this surface.
 */

export type {
  AnswerCallbackQueryOptions,
  ParseMode,
  TelegramActionResult,
  TelegramCallbackQuery,
  TelegramChat,
  TelegramClientOptions,
  TelegramDownloadResult,
  TelegramFetch,
  TelegramFrom,
  TelegramGetFileResult,
  TelegramGetMeResult,
  TelegramGetUpdatesResult,
  TelegramMessage,
  TelegramReplyMarkup,
  TelegramSendOptions,
  TelegramSendResult,
  TelegramTestTokenResult,
  TelegramUpdate,
} from "./types.js";
export { DEFAULT_BASE_URL, TelegramApiError } from "./transport.js";
export {
  answerCallbackQuery,
  editMessageReplyMarkup,
  editMessageText,
  sendChatAction,
  sendMessage,
  sendVoiceNote,
} from "./outbound.js";
export {
  downloadFile,
  getFile,
  getMe,
  getUpdates,
  testToken,
} from "./inbound.js";
export type { TelegramClient } from "./client.js";
export { createTelegramClient } from "./client.js";
