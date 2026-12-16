/**
 * One transcription request against one key: the two provider payloads
 * (Venice chat/input_audio and OpenAI audio/transcriptions), response
 * parsing and the failure classification the failover policy reads.
 */

import {
  DEFAULT_STT_BASE_URL,
  DEFAULT_STT_CHAT_BASE_URL,
  DEFAULT_STT_CHAT_MODEL,
  DEFAULT_STT_MODEL,
  type TranscribeResult,
  type TranscribeVoiceOptions,
} from "./types.js";

/** Error class for the failure line + counters (never key material). */
function classifySttFailure(status: number, body: string): string {
  const lower = body.toLowerCase();
  if (lower.includes("quota")) return "quota";
  if (lower.includes("rate limit") || lower.includes("too many requests")) {
    return "rate";
  }
  if (status === 401) return "auth";
  if (status === 403) return "auth";
  if (status === 429) return "rate";
  if (status >= 400 && status < 500) return "client";
  return "other";
}

/** Advance to the next candidate on 401/403/429 and on quota-class bodies. */
export function shouldAdvance(status: number, errorClass: string): boolean {
  return (
    status === 401 || status === 403 || status === 429 || errorClass === "quota"
  );
}

/** Await `ms` (only ever the transport-retry pause). */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Internal outcome of one request: the public result plus the markers the
 * failover/retry policy needs (never key material).
 */
type AttemptOutcome = TranscribeResult & {
  lastStatus?: number;
  lastClass?: string;
  /** The request threw before any response arrived, so there is no HTTP
   *  status and nothing was learned about the key — the transport-class
   *  failure (DNS/TCP/TLS) the inbound path retries once. A non-ok RESPONSE
   *  never sets this, whatever its class. */
  transportFailure?: boolean;
};

/** Options for one single-candidate attempt (internal). */
type AttemptOptions = TranscribeVoiceOptions & { key: string };

/** One request against one key. Returns ok/failure plus classification. */
export async function attemptTranscribe(
  opts: AttemptOptions,
): Promise<AttemptOutcome> {
  const {
    bytes,
    key,
    mode = "transcriptions",
    fetchFn = globalThis.fetch,
  } = opts;
  try {
    if (mode === "chat") {
      const baseUrl = opts.baseUrl ?? DEFAULT_STT_CHAT_BASE_URL;
      const model = opts.model ?? DEFAULT_STT_CHAT_MODEL;
      // Venice chat/input_audio: base64 of the ogg bytes as an input_audio
      // content part; the transcript comes back as a plain chat text content.
      // Thread the configured source-language into the prompt so
      // BRAID_TG_STT_LANGUAGE is honored in chat mode too (default "Russian"
      // — the deployment's spoken language).
      const language = opts.language?.trim() || "Russian";
      const body = {
        model,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "input_audio",
                input_audio: {
                  data: Buffer.from(bytes).toString("base64"),
                  format: "ogg",
                },
              },
              {
                type: "text",
                text: `Transcribe this voice message verbatim (${language}). Return only the transcript.`,
              },
            ],
          },
        ],
      };
      const res = await fetchFn(
        `${baseUrl.replace(/\/$/, "")}/chat/completions`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        },
      );
      if (!res.ok) {
        const resBody = await res.text().catch(() => "");
        const detail = resBody ? `: ${resBody.slice(0, 200)}` : "";
        return {
          ok: false,
          error: `HTTP ${res.status}${detail}`,
          lastStatus: res.status,
          lastClass: classifySttFailure(res.status, resBody),
        };
      }
      const json = (await res.json().catch(() => null)) as {
        choices?: Array<{ message?: { content?: unknown } }>;
      } | null;
      const text = json?.choices?.[0]?.message?.content;
      if (typeof text !== "string") {
        return {
          ok: false,
          error: "STT response missing text",
          lastClass: "other",
        };
      }
      return { ok: true, text: text.trim() };
    }

    // transcriptions path (kept intact)
    const baseUrl = opts.baseUrl ?? DEFAULT_STT_BASE_URL;
    const model = opts.model ?? DEFAULT_STT_MODEL;
    const language = opts.language;
    const mimeType = opts.mimeType ?? "audio/ogg";

    const form = new FormData();
    // TS lib requires a Uint8Array<ArrayBuffer> for BlobPart; copy so the
    // backing store is a plain ArrayBuffer (mirrors oggToBlob in the client).
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    form.append("file", new Blob([copy], { type: mimeType }), "voice.ogg");
    form.append("model", model);
    if (language && language.trim()) form.append("language", language.trim());

    const res = await fetchFn(
      `${baseUrl.replace(/\/$/, "")}/audio/transcriptions`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}` },
        body: form,
      },
    );
    if (!res.ok) {
      const resBody = await res.text().catch(() => "");
      const detail = resBody ? `: ${resBody.slice(0, 200)}` : "";
      return {
        ok: false,
        error: `HTTP ${res.status}${detail}`,
        lastStatus: res.status,
        lastClass: classifySttFailure(res.status, resBody),
      };
    }
    const json = (await res.json().catch(() => null)) as {
      text?: unknown;
    } | null;
    const text = json?.text;
    if (typeof text !== "string") {
      return {
        ok: false,
        error: "STT response missing text",
        lastClass: "other",
      };
    }
    return { ok: true, text: text.trim() };
  } catch (error) {
    // The request never produced a response (network/DNS/TLS/connection).
    // Flagged so the failover layer retries it once; the reported class stays
    // "other" (what this case has always been labelled).
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      lastClass: "other",
      transportFailure: true,
    };
  }
}
