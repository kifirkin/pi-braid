/**
 * STT contract: provider defaults, config and result shapes, and the
 * key-present predicate. The entry re-exports every name.
 */
import type { TelegramFetch } from "../telegram-client.js";
import type { SttKeyCandidate } from "../stt-keys.js";

/** Default OpenAI-compatible STT base URL (the /audio/transcriptions route). */
export const DEFAULT_STT_BASE_URL = "https://api.openai.com/v1";
/** Default transcription model. */
export const DEFAULT_STT_MODEL = "whisper-1";
/** Venice input_audio chat-completions base URL (the deployment default). */
export const DEFAULT_STT_CHAT_BASE_URL = "https://api.venice.ai/api/v1";
// model default: gemini-3-8-flash — it held up stable twice on the quiet
// initial clip while gemini-3-5-flash-lite wavered once even after gain.
export const DEFAULT_STT_CHAT_MODEL = "gemini-3-8-flash";

/**
 * Wait before the single transport-class retry (ms). A thrown request carries
 * no HTTP status, so it says nothing about the key: the observed failure mode
 * is a seconds-scale transport blip (the same bytes transcribed cleanly on a
 * later call from the same host). 2 s is long enough to clear a DNS/TCP/TLS
 * hiccup or a momentarily unavailable upstream, and short enough that a voice
 * note still lands while the owner waits; the bound keeps the worst case at
 * one extra pause per round.
 */
export const DEFAULT_STT_TRANSPORT_RETRY_DELAY_MS = 2000;

/** Injectable normalization step (bytes in → amplified bytes out, or null). */
export type NormalizeBytesFn = (
  bytes: Uint8Array,
) => Promise<Uint8Array | null>;

/** STT (speech-to-text) config threaded to both inbound consumers. */
export interface SttConfig {
  /** Base URL of the API (default by mode: Venice for chat, OpenAI for transcriptions). */
  baseUrl?: string;
  /** API key. Absent → voice is still delivered (path), with an "unavailable" note. */
  apiKey?: string;
  /** Model name (default by mode: gemini-3-8-flash for chat, whisper-1 for transcriptions). */
  model?: string;
  /** Optional source-language hint (both paths): appended as `language` on
   *  the transcriptions form AND threaded into the chat-mode prompt — default
   *  "Russian" (the deployment's spoken language). */
  language?: string;
  /**
   * Provider path. "chat" = Venice input_audio /chat/completions (the
   * deployment default); "transcriptions" = OpenAI /audio/transcriptions
   * multipart (kept intact). transcribeVoice defaults to "transcriptions"
   * when omitted (backward compatible); index.ts always resolves an explicit
   * mode, defaulting to "chat".
   */
  mode?: "transcriptions" | "chat";
  /** Ordered key pool (stt-keys.ts) for failover; apiKey stays the first hit. */
  keys?: SttKeyCandidate[];
  /** Quiet-audio retry gate: enabled + the amplification step. */
  normalize?: { enabled: boolean; normalizeBytes?: NormalizeBytesFn };
}

/** True when an STT api key is present (transcription is possible). */
export function isSttConfigured(
  config: { apiKey?: string; keys?: SttKeyCandidate[] } | undefined,
): boolean {
  return Boolean(config?.apiKey || (config?.keys && config.keys.length > 0));
}

/** Winning-candidate provenance on a successful transcription. */
export interface SttKeyProvenance {
  index: number;
  source: string;
}

/** Outcome of transcribeVoice: recognized text, or a degraded error note.
 *  Enriched with observability metadata (candidate provenance, attempt
 *  count, last status/error class) — all key-material-free. */
export type TranscribeResult =
  | { ok: true; text: string; key?: SttKeyProvenance }
  | {
      ok: false;
      error: string;
      attempts?: number;
      /** Transport-class retries issued in the last round (0 = none).
       *  Kept apart from `attempts`, which counts key-pool hits only. */
      retries?: number;
      candidateIndex?: number;
      candidateSource?: string;
      lastStatus?: number;
      lastClass?: string;
    };

/** Options for transcribeVoice. */
export interface TranscribeVoiceOptions {
  /** The saved voice bytes (from materializeVoice). */
  bytes: Uint8Array;
  /** MIME type of the audio (default audio/ogg). */
  mimeType?: string;
  /** API base URL (default by mode: Venice for chat, OpenAI for transcriptions). */
  baseUrl?: string;
  /** API key (single-candidate form; keys takes precedence when set). */
  apiKey?: string;
  /** Ordered key pool — failover advances past auth/quota/rate failures. */
  keys?: SttKeyCandidate[];
  /** Model name (default by mode: gemini-3-8-flash for chat, whisper-1 for transcriptions). */
  model?: string;
  /** Optional source-language hint (both paths): appended as `language` on
   *  the transcriptions form AND threaded into the chat-mode prompt (default
   *  "Russian" for this deployment). */
  language?: string;
  /** Provider path: "chat" (Venice input_audio, default for this deployment)
   *  or "transcriptions" (OpenAI multipart). Defaults to "transcriptions"
   *  here for backward compatibility; index.ts resolves it explicitly. */
  mode?: "transcriptions" | "chat";
  /** Injectable fetch (tests use a recorded-fixture fake). */
  fetchFn?: TelegramFetch;
  /** Wait before the single transport-class retry (ms; default
   *  DEFAULT_STT_TRANSPORT_RETRY_DELAY_MS). Tests pass 0 to stay off the real
   *  delay. */
  transportRetryDelayMs?: number;
}
