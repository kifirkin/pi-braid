/**
 * The client facade: the TelegramClient contract and the bound-fetch factory
 * over the outbound and inbound API calls. `createTelegramClient` binds one
 * injectable fetch to every call.
 */

import {
  answerCallbackQuery,
  editMessageReplyMarkup,
  editMessageText,
  sendChatAction,
  sendMessage,
  sendVoiceNote,
} from "./outbound.js";
import {
  downloadFile,
  getFile,
  getMe,
  getUpdates,
  testToken,
} from "./inbound.js";
import type {
  AnswerCallbackQueryOptions,
  TelegramActionResult,
  TelegramClientOptions,
  TelegramDownloadResult,
  TelegramGetFileResult,
  TelegramGetMeResult,
  TelegramGetUpdatesResult,
  TelegramSendOptions,
  TelegramSendResult,
  TelegramTestTokenResult,
} from "./types.js";

export interface TelegramClient {
  sendMessage(
    token: string,
    chatId: number | string,
    text: string,
    options?: TelegramSendOptions,
  ): Promise<TelegramSendResult>;
  editMessageText(
    token: string,
    chatId: number | string,
    messageId: number,
    text: string,
    options?: TelegramSendOptions,
  ): Promise<TelegramSendResult>;
  editMessageReplyMarkup(
    token: string,
    chatId: number | string,
    messageId: number,
    options?: TelegramSendOptions,
  ): Promise<TelegramSendResult>;
  answerCallbackQuery(
    token: string,
    callbackQueryId: string,
    options?: AnswerCallbackQueryOptions,
  ): Promise<TelegramActionResult>;
  sendChatAction(
    token: string,
    chatId: number | string,
    action?: string,
    options?: TelegramClientOptions,
  ): Promise<TelegramActionResult>;
  sendVoiceNote(
    token: string,
    chatId: number | string,
    oggPathOrBuffer: string | Buffer | Uint8Array,
    caption?: string,
    options?: TelegramClientOptions,
  ): Promise<TelegramSendResult>;
  getUpdates(
    token: string,
    offset?: number,
    timeout?: number,
    options?: TelegramClientOptions,
  ): Promise<TelegramGetUpdatesResult>;
  getFile(
    token: string,
    fileId: string,
    options?: TelegramClientOptions,
  ): Promise<TelegramGetFileResult>;
  downloadFile(
    token: string,
    filePath: string,
    options?: TelegramClientOptions,
  ): Promise<TelegramDownloadResult>;
  getMe(
    token: string,
    options?: TelegramClientOptions,
  ): Promise<TelegramGetMeResult>;
  testToken(
    token: string,
    options?: TelegramClientOptions,
  ): Promise<TelegramTestTokenResult>;
}

/**
 * Convenience factory binding one injectable fetch (and baseUrl) to every call.
 * `createTelegramClient({ fetch: fakeFetch })` is the primary test seam.
 */
export function createTelegramClient(
  options: TelegramClientOptions = {},
): TelegramClient {
  return {
    sendMessage: (token, chatId, text, perCall) =>
      sendMessage(token, chatId, text, { ...options, ...perCall }),
    editMessageText: (token, chatId, messageId, text, perCall) =>
      editMessageText(token, chatId, messageId, text, {
        ...options,
        ...perCall,
      }),
    editMessageReplyMarkup: (token, chatId, messageId, perCall) =>
      editMessageReplyMarkup(token, chatId, messageId, {
        ...options,
        ...perCall,
      }),
    answerCallbackQuery: (token, callbackQueryId, perCall) =>
      answerCallbackQuery(token, callbackQueryId, { ...options, ...perCall }),
    sendChatAction: (token, chatId, action) =>
      sendChatAction(token, chatId, action, options),
    sendVoiceNote: (token, chatId, ogg, caption) =>
      sendVoiceNote(token, chatId, ogg, caption, options),
    getUpdates: (token, offset, timeout) =>
      getUpdates(token, offset, timeout, options),
    getFile: (token, fileId) => getFile(token, fileId, options),
    downloadFile: (token, filePath) => downloadFile(token, filePath, options),
    getMe: (token) => getMe(token, options),
    testToken: (token) => testToken(token, options),
  };
}
