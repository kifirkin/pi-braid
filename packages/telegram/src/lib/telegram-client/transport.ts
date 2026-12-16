/**
 * Telegram Bot API transport plumbing: the default base url, the URL builder,
 * the envelope parser that turns a non-ok answer into TelegramApiError, the
 * error-message helper, and the OGG voice-note blob conversion.
 */

export const DEFAULT_BASE_URL = "https://api.telegram.org";

// Errors

export class TelegramApiError extends Error {
  readonly status: number | undefined;
  readonly raw: unknown;
  constructor(message: string, status?: number, raw?: unknown) {
    super(message);
    this.name = "TelegramApiError";
    this.status = status;
    this.raw = raw;
  }
}

export function apiUrl(baseUrl: string, token: string, method: string): string {
  return `${baseUrl.replace(/\/$/, "")}/bot${token}/${method}`;
}

export async function parseJsonOk(response: Response): Promise<any> {
  const status = response.status;
  let json: any = null;
  try {
    json = await response.json();
  } catch {
    // non-JSON error body (e.g. 404 from a wrong token route)
  }
  if (!response.ok || json == null || json.ok !== true) {
    const description =
      json?.description ?? json?.error ?? json?.message ?? `HTTP ${status}`;
    throw new TelegramApiError(String(description), status, json ?? undefined);
  }
  return json;
}

export function toErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export async function oggToBlob(
  oggPathOrBuffer: string | Buffer | Uint8Array,
): Promise<Blob> {
  let bytes: Uint8Array;
  if (typeof oggPathOrBuffer === "string") {
    const { readFile } = await import("node:fs/promises");
    bytes = await readFile(oggPathOrBuffer);
  } else {
    bytes = oggPathOrBuffer;
  }
  // TS lib requires a Uint8Array<ArrayBuffer> for BlobPart; copy so the
  // backing store is a plain ArrayBuffer (shared/foreign buffers are rejected
  // by the typings even though they work at runtime).
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy], { type: "audio/ogg" });
}
