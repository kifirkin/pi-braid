/**
 * Outbound Telegram Bot API calls: send and edit text, edit the inline reply
 * markup, answer callback queries, send chat actions and send voice notes.
 * Every function takes an injectable fetch and resolves to a result object.
 */

import type {
  AnswerCallbackQueryOptions,
  TelegramActionResult,
  TelegramClientOptions,
  TelegramSendOptions,
  TelegramSendResult,
} from "./types.js";
import {
  DEFAULT_BASE_URL,
  TelegramApiError,
  apiUrl,
  oggToBlob,
  parseJsonOk,
  toErrorMessage,
} from "./transport.js";

// Outbound: text

/**
 * Send a text message. Returns the delivered `message_id` via `result.messageId`.
 * Honors `options.parseMode` (HTML | Markdown) ��� rich formatted responses.
 * See sendMessage request shape: https://core.telegram.org/bots/api#sendmessage
 */
export async function sendMessage(
  token: string,
  chatId: number | string,
  text: string,
  options: TelegramSendOptions = {},
): Promise<TelegramSendResult> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  try {
    const body: Record<string, unknown> = { chat_id: chatId, text };
    if (options.parseMode) body.parse_mode = options.parseMode;
    if (options.replyMarkup) body.reply_markup = options.replyMarkup;
    const res = await fetchFn(apiUrl(baseUrl, token, "sendMessage"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = await parseJsonOk(res);
    return {
      ok: true,
      messageId: json?.result?.message_id as number | undefined,
      raw: json?.result ?? undefined,
    };
  } catch (error) {
    return { ok: false, error: toErrorMessage(error) };
  }
}

// Outbound: edit / chat action (live-update)

/**
 * Edit a previously-sent message in place (live-update tracked message).
 * Mirrors sendMessage's result contract: returns the (possibly unchanged)
 * `message_id` on success. Telegram returns `result: Message | true` — when
 * the body is identical it replies `true` (no message_id), which is still a
 * success ({ ok:true }). See editMessageText:
 * https://core.telegram.org/bots/api#editmessagetext
 */
export async function editMessageText(
  token: string,
  chatId: number | string,
  messageId: number,
  text: string,
  options: TelegramSendOptions = {},
): Promise<TelegramSendResult> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  try {
    const body: Record<string, unknown> = {
      chat_id: chatId,
      message_id: messageId,
      text,
    };
    if (options.parseMode) body.parse_mode = options.parseMode;
    if (options.replyMarkup) body.reply_markup = options.replyMarkup;
    const res = await fetchFn(apiUrl(baseUrl, token, "editMessageText"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = await parseJsonOk(res);
    const result = json?.result;
    return {
      ok: true,
      // result may be the boolean `true` (unchanged body) — no message_id then.
      messageId:
        result && typeof result === "object"
          ? (result as { message_id?: number }).message_id
          : undefined,
      raw: result ?? undefined,
    };
  } catch (error) {
    // Telegram rejects an edit that changes nothing with 400
    // "message is not modified" (e.g. re-tapping a control button). That is
    // an idempotent no-op, not a failure — report ok:true so callers don't
    // log spurious warnings (pause-control status taps). parseJsonOk throws
    // TelegramApiError before any body check runs, so inspect it here.
    if (
      error instanceof TelegramApiError &&
      String(error.message).includes("message is not modified")
    ) {
      return { ok: true, raw: undefined };
    }
    return { ok: false, error: toErrorMessage(error) };
  }
}

/**
 * Replace or remove the inline keyboard attached to a message — an empty
 * `{ inline_keyboard: [] }` removes it (the decision-button single-use path
 * strips the keyboard after the first tap). Same result contract as
 * editMessageText: Telegram answers `result: Message | true`, and an
 * identical body comes back as `true` (no-op, still ok). See
 * editMessageReplyMarkup:
 * https://core.telegram.org/bots/api#editmessagereplymarkup
 */
export async function editMessageReplyMarkup(
  token: string,
  chatId: number | string,
  messageId: number,
  options: TelegramSendOptions = {},
): Promise<TelegramSendResult> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  try {
    const body: Record<string, unknown> = {
      chat_id: chatId,
      message_id: messageId,
    };
    if (options.replyMarkup) body.reply_markup = options.replyMarkup;
    const res = await fetchFn(
      apiUrl(baseUrl, token, "editMessageReplyMarkup"),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    const json = await parseJsonOk(res);
    const result = json?.result;
    return {
      ok: true,
      messageId:
        result && typeof result === "object"
          ? (result as { message_id?: number }).message_id
          : undefined,
      raw: result ?? undefined,
    };
  } catch (error) {
    // Re-editing with identical markup is an idempotent no-op (Telegram
    // replies 400 "message is not modified") — report ok:true like
    // editMessageText does so callers don't log spurious warnings.
    if (
      error instanceof TelegramApiError &&
      String(error.message).includes("message is not modified")
    ) {
      return { ok: true, raw: undefined };
    }
    return { ok: false, error: toErrorMessage(error) };
  }
}

/**
 * Answer an inline-keyboard callback_query. The button tap
 * shows a brief loading spinner on the client until this is answered;
 * `text` shows as a toast (unless `showAlert: true`, which pops an alert).
 * Bare `ok:true` result (Telegram returns no message).
 * See answerCallbackQuery: https://core.telegram.org/bots/api#answercallbackquery
 */
export async function answerCallbackQuery(
  token: string,
  callbackQueryId: string,
  options: AnswerCallbackQueryOptions = {},
): Promise<TelegramActionResult> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  try {
    const body: Record<string, unknown> = {
      callback_query_id: callbackQueryId,
    };
    if (options.text) body.text = options.text;
    if (options.showAlert !== undefined) body.show_alert = options.showAlert;
    const res = await fetchFn(apiUrl(baseUrl, token, "answerCallbackQuery"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    await parseJsonOk(res);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: toErrorMessage(error) };
  }
}

/**
 * Send a chat action (typing indicator, etc.) to keep the UI alive — used
 * before the mid-turn live-update edits so the owner sees the bot is working.
 * Bare `ok:true` result (Telegram returns no message).
 * See sendChatAction: https://core.telegram.org/bots/api#sendchataction
 */
export async function sendChatAction(
  token: string,
  chatId: number | string,
  action: string = "typing",
  options: TelegramClientOptions = {},
): Promise<TelegramActionResult> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  try {
    const body = { chat_id: chatId, action };
    const res = await fetchFn(apiUrl(baseUrl, token, "sendChatAction"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    await parseJsonOk(res);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: toErrorMessage(error) };
  }
}

// Outbound: voice note (OGG/Opus)

/**
 * Send a voice note via sendVoice (OGG/Opus), mirroring agent-zero's send_voice path.
 * `oggPathOrBuffer` is either a filesystem path to an .ogg file or a Buffer of
 * OGG/Opus bytes (multipart/form-data upload, filename voice.ogg).
 */
export async function sendVoiceNote(
  token: string,
  chatId: number | string,
  oggPathOrBuffer: string | Buffer | Uint8Array,
  caption?: string,
  options: TelegramClientOptions = {},
): Promise<TelegramSendResult> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  try {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    if (caption && caption.trim()) form.append("caption", caption.trim());
    const audio = await oggToBlob(oggPathOrBuffer);
    form.append("voice", audio, "voice.ogg");
    const res = await fetchFn(apiUrl(baseUrl, token, "sendVoice"), {
      method: "POST",
      body: form,
    });
    const json = await parseJsonOk(res);
    return {
      ok: true,
      messageId: json?.result?.message_id as number | undefined,
      raw: json?.result ?? undefined,
    };
  } catch (error) {
    return { ok: false, error: toErrorMessage(error) };
  }
}
