/**
 * Shared wire, option and result types for the Telegram Bot API client: the
 * Bot API request and response shapes, the injectable client options, and the
 * result envelopes every call resolves to. No runtime code.
 */

export type TelegramFetch = typeof fetch;

/** Telegram parse_mode for formatted text (HTML | Markdown). */
export type ParseMode = "HTML" | "Markdown";

/** Inline keyboard (reply_markup) — pause/resume control. */
export interface TelegramReplyMarkup {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
}

/** Options accepted by every client call; `fetch` is injectable for tests. */
export interface TelegramClientOptions {
  /** Fetch implementation to use. Defaults to globalThis.fetch. */
  fetch?: TelegramFetch;
  /** API base url override (tests / mirrors). Defaults to https://api.telegram.org. */
  baseUrl?: string;
  /**
   * parse_mode for sendMessage/editMessageText (HTML | Markdown) — rich
   * formatted responses. Optional; when absent the message is
   * delivered as plain text.
   */
  parseMode?: ParseMode;
}

/**
 * Per-call options for sendMessage/editMessageText: the shared client
 * options plus an optional inline keyboard (reply_markup) attached to the
 * message. `createTelegramClient` merges its bound options
 * with these per-call ones.
 */
export interface TelegramSendOptions extends TelegramClientOptions {
  /** Inline keyboard (reply_markup) to attach to the message/edited message. */
  replyMarkup?: TelegramReplyMarkup;
}

// Wire types (Telegram Bot API shapes relevant to this channel)

export interface TelegramFrom {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface TelegramChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
  username?: string;
  first_name?: string;
  last_name?: string;
  title?: string;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramFrom;
  chat: TelegramChat;
  date: number;
  text?: string;
  caption?: string;
  voice?: unknown;
  chat_type?: string;
  [key: string]: unknown;
}

/** Inline-keyboard tap — `data` carries the button's callback_data. */
export interface TelegramCallbackQuery {
  id: string;
  from?: TelegramFrom;
  /** The message the button was attached to (absent when the tap is inline-mode). */
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  channel_post?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
  [key: string]: unknown;
}

// Result shapes returned to callers (never throw for API/network errors)

export interface TelegramSendResult {
  ok: boolean;
  messageId?: number;
  error?: string;
  raw?: unknown;
}

export interface TelegramGetUpdatesResult {
  ok: boolean;
  updates: TelegramUpdate[];
  error?: string;
}

export interface TelegramGetMeResult {
  ok: boolean;
  bot?: {
    id: number;
    is_bot?: boolean;
    username?: string;
    first_name?: string;
  };
  error?: string;
}

export interface TelegramTestTokenResult extends TelegramGetMeResult {
  httpStatus?: number;
}

/** Result of a bare action call (e.g. sendChatAction) that returns ok:true only. */
export interface TelegramActionResult {
  ok: boolean;
  error?: string;
}

export interface AnswerCallbackQueryOptions {
  /** Toast/alert text shown to the user who tapped the button. */
  text?: string;
  /** true → show an alert dialog instead of a toast. Default false. */
  showAlert?: boolean;
  fetch?: TelegramFetch;
  baseUrl?: string;
}

/** Result of a getFile call (file metadata incl. the download file_path). */
export interface TelegramGetFileResult {
  ok: boolean;
  file?: {
    file_id?: string;
    file_unique_id?: string;
    file_size?: number;
    file_path?: string;
  };
  error?: string;
}

/** Result of a file-bytes download from the /file/bot<token>/<file_path> route. */
export interface TelegramDownloadResult {
  ok: boolean;
  bytes?: Uint8Array;
  error?: string;
}
