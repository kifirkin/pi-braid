/**
 * transcribe.ts — the "recognize" half of voice inbound,
 * extended with the key-pool failover + quiet-audio retry orchestrator.
 *
 * Two provider paths, selected by `mode`:
 *
 *  - `"chat"` (DEFAULT for this deployment): Venice `chat/input_audio`. POSTs
 *    the saved voice bytes as a base64 `input_audio` content part to
 *    `{baseUrl}/chat/completions` (Venice does NOT expose
 *    OpenAI's `/v1/audio/transcriptions` route). Reads the transcript from
 *    `choices[0].message.content`. Default baseUrl https://api.venice.ai/api/v1,
 *    default model gemini-3-8-flash; the configured `language`
 *    (BRAID_TG_STT_LANGUAGE) is threaded into the prompt (default "Russian").
 *
 *  - `"transcriptions"`: OpenAI / groq / any OpenAI-compatible
 *    `/v1/audio/transcriptions` endpoint with the bytes as a multipart form
 *    (`file` Blob named voice.ogg, `model`, optional `language`).
 *
 * Both are provider-configurable via env (baseUrl / apiKey / model /
 * language / mode); only the env config changes.
 *
 * Key failover (): `keys` carries the ordered candidate pool from
 * stt-keys.ts; the request advances past 401/403/429 and quota-class error
 * bodies to the next candidate, stops at the first success, and the winner
 * is remembered process-lifetime (tried first next time). Observability
 * names candidate index + source kind only — never key material.
 *
 * Retry orchestrator: `transcribeVoiceReliable` bounds inbound
 * transcription to two rounds — the first round on the raw bytes; when it fails or
 * returns an empty transcript and normalization is enabled, the second round on
 * ffmpeg-amplified bytes. The final failure line carries endpoint host,
 * round count, the last candidate index/source, the last error class, and
 * the remediation hint.
 *
 * Transport retry: a request that THROWS instead of answering (no HTTP
 * status — DNS/TCP/TLS) is retried once, on the same candidate, after
 * `transportRetryDelayMs`. Nothing was learned about the key, so the pool is
 * not advanced; one retry per round, not a loop.
 *
 * Pure + injectable-fetch driven: `fetchFn` defaults to globalThis.fetch, so
 * tests substitute a recorded fixture fake with NO network. Never throws —
 * any non-ok response or network failure returns `{ ok: false, error }` so
 * the caller degrades instead of dropping the voice message.
 *
 * Split into parts under `./transcribe/`: `types.ts` (provider defaults,
 * config and result shapes, key-present predicate), `attempt.ts` (one request
 * against one key and its failure classification), `voice.ts` (candidate
 * ordering, failover loop and transport retry), `reliable.ts` (the two-round
 * orchestrator and its failure line) and `index.ts` (the public re-export
 * surface). The export surface of this path is unchanged.
 */

export * from "./transcribe/index.js";
