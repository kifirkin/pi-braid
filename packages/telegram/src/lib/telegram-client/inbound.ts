/**
 * Inbound and validation Telegram Bot API calls: the getUpdates long poll,
 * getFile plus the file download, getMe, and the zero-failure testToken
 * pre-flight check. Every function takes an injectable fetch and resolves to
 * a result object.
 */

import type {
  TelegramClientOptions,
  TelegramDownloadResult,
  TelegramGetFileResult,
  TelegramGetMeResult,
  TelegramGetUpdatesResult,
  TelegramTestTokenResult,
  TelegramUpdate,
} from "./types.js";
import {
  DEFAULT_BASE_URL,
  TelegramApiError,
  apiUrl,
  parseJsonOk,
  toErrorMessage,
} from "./transport.js";

// Inbound: long poll

/**
 * Fetch updates via getUpdates with offset (confirm-on-read) and optional
 * long-poll `timeout` seconds. A timeout produces `{ ok: true, updates: [] }`.
 * See: https://core.telegram.org/bots/api#getupdates
 */
export async function getUpdates(
  token: string,
  offset?: number,
  timeout?: number,
  options: TelegramClientOptions = {},
): Promise<TelegramGetUpdatesResult> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  const params = new URLSearchParams();
  if (offset != null && Number.isFinite(offset))
    params.set("offset", String(offset));
  if (timeout != null && Number.isFinite(timeout))
    params.set("timeout", String(timeout));
  params.set("limit", "100");
  const qs = params.toString();
  const url = apiUrl(baseUrl, token, "getUpdates") + (qs ? `?${qs}` : "");
  try {
    const res = await fetchFn(url, { method: "GET" });
    const json = await parseJsonOk(res);
    const result = json?.result;
    return {
      ok: true,
      updates: Array.isArray(result) ? (result as TelegramUpdate[]) : [],
    };
  } catch (error) {
    return { ok: false, updates: [], error: toErrorMessage(error) };
  }
}

// Inbound: media download (photo inbound, owner photo attachments)

/**
 * getFile: resolve a file_id to its download metadata (file_path on the bot
 * file CDN). Returns `{ ok, file?, error? }`; never throws. See:
 * https://core.telegram.org/bots/api#getfile
 */
export async function getFile(
  token: string,
  fileId: string,
  options: TelegramClientOptions = {},
): Promise<TelegramGetFileResult> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  const url =
    apiUrl(baseUrl, token, "getFile") +
    `?file_id=${encodeURIComponent(fileId)}`;
  try {
    const res = await fetchFn(url, { method: "GET" });
    const json = await parseJsonOk(res);
    return { ok: true, file: json?.result ?? undefined };
  } catch (error) {
    return { ok: false, error: toErrorMessage(error) };
  }
}

/**
 * Download raw file bytes from the bot file CDN
 * (`https://api.telegram.org/file/bot<token>/<file_path>`). Returns
 * `{ ok, bytes?, error? }`; never throws. `filePath` is the `file_path` from
 * getFile. See: https://core.telegram.org/bots/api#file
 */
export async function downloadFile(
  token: string,
  filePath: string,
  options: TelegramClientOptions = {},
): Promise<TelegramDownloadResult> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  const url = `${baseUrl.replace(/\/$/, "")}/file/bot${token}/${filePath}`;
  try {
    const res = await fetchFn(url, { method: "GET" });
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status} downloading ${filePath}` };
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { ok: true, bytes };
  } catch (error) {
    return { ok: false, error: toErrorMessage(error) };
  }
}

// Validation

/** getMe: validates the token and returns bot identity. */
export async function getMe(
  token: string,
  options: TelegramClientOptions = {},
): Promise<TelegramGetMeResult> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  try {
    const res = await fetchFn(apiUrl(baseUrl, token, "getMe"), {
      method: "GET",
    });
    const json = await parseJsonOk(res);
    return { ok: true, bot: json?.result ?? undefined };
  } catch (error) {
    return { ok: false, error: toErrorMessage(error) };
  }
}

/**
 * testToken: zero-failure token validation mirroring agent-zero's
 * `api/test_connection.py`. Returns `{ ok, bot?, error?, httpStatus? }`; never
 * throws. Primary pre-flight check before starting the inbound poller.
 */
export async function testToken(
  token: string,
  options: TelegramClientOptions = {},
): Promise<TelegramTestTokenResult> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  try {
    const res = await fetchFn(apiUrl(baseUrl, token, "getMe"), {
      method: "GET",
    });
    const status = res.status;
    const json = await parseJsonOk(res);
    return { ok: true, httpStatus: status, bot: json?.result ?? undefined };
  } catch (error) {
    const status = error instanceof TelegramApiError ? error.status : undefined;
    return {
      ok: false,
      httpStatus: status,
      error: toErrorMessage(error),
    };
  }
}
