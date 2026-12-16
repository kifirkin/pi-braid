/**
 * The single-round transcription call: orders the candidate key pool and
 * advances past auth/quota/rate failures, with one transport-class retry on
 * the same candidate.
 */

import {
  type SttKeyCandidate,
  getPreferredSttKey,
  countSttAttempt,
  countSttFailure,
  countSttTransportRetry,
  countSttTransportRetrySuccess,
} from "../stt-keys.js";
import {
  DEFAULT_STT_TRANSPORT_RETRY_DELAY_MS,
  type TranscribeResult,
  type TranscribeVoiceOptions,
} from "./types.js";
import { attemptTranscribe, shouldAdvance, sleep } from "./attempt.js";

/** Build the ordered candidate list from keys/apiKey (keys wins when set). */
function orderedCandidates(opts: {
  keys?: SttKeyCandidate[];
  apiKey?: string;
}): SttKeyCandidate[] {
  const pool = opts.keys?.length
    ? opts.keys
    : opts.apiKey
      ? [{ key: opts.apiKey, source: "explicit" as const, index: 0 }]
      : [];
  const preferred = getPreferredSttKey();
  if (preferred && pool.some((c) => c.key === preferred.key)) {
    return [preferred, ...pool.filter((c) => c.key !== preferred.key)];
  }
  return [...pool];
}

/**
 * Transcribe the voice bytes. With `mode: "chat"` POSTs `{baseUrl}/chat/completions`
 * with the bytes as a base64 `input_audio` content part and reads
 * `choices[0].message.content` (Venice). With `mode: "transcriptions"` POSTs
 * `{baseUrl}/audio/transcriptions` as multipart (file = Blob of the bytes with
 * filename voice.ogg, model, optional language). On the chat path the optional
 * language is threaded into the prompt (default "Russian"). When `keys` carries
 * a pool, auth/quota/rate failures advance to the next candidate (). A request
 * that throws (no HTTP status) is retried once on the same candidate, since a
 * transport failure is not key-specific.
 * Returns `{ ok: true, text }` on success, `{ ok: false, error }` on any
 * non-ok response or network failure. Never throws.
 */
export async function transcribeVoice(
  opts: TranscribeVoiceOptions,
): Promise<TranscribeResult> {
  const candidates = orderedCandidates(opts);
  if (candidates.length === 0) {
    countSttFailure("no-key");
    return { ok: false, error: "no STT api key configured" };
  }
  let attempts = 0;
  let retries = 0;
  let lastFailure: {
    error: string;
    lastStatus?: number;
    lastClass?: string;
  } = { error: "no attempts made" };
  for (const candidate of candidates) {
    attempts += 1;
    countSttAttempt();
    let r = await attemptTranscribe({ ...opts, key: candidate.key });
    // One transport retry per call (= per round), never a loop: the budget is
    // scoped here, so the added requests and latency of a round are bounded.
    // A throw says nothing about the key, so the SAME candidate is retried
    // rather than the pool advanced.
    if (!r.ok && r.transportFailure && retries === 0) {
      retries += 1;
      countSttTransportRetry();
      await sleep(
        opts.transportRetryDelayMs ?? DEFAULT_STT_TRANSPORT_RETRY_DELAY_MS,
      );
      r = await attemptTranscribe({ ...opts, key: candidate.key });
      if (r.ok) countSttTransportRetrySuccess();
    }
    if (r.ok) {
      return {
        ok: true,
        text: r.text,
        key: { index: candidate.index, source: candidate.source },
      };
    }
    lastFailure = {
      error: r.error,
      lastStatus: r.lastStatus,
      lastClass: r.lastClass,
    };
    const advance = shouldAdvance(r.lastStatus ?? 0, r.lastClass ?? "other");
    if (!advance) break;
  }
  return {
    ok: false,
    error: lastFailure.error,
    attempts,
    retries,
    candidateIndex:
      candidates[Math.min(attempts, candidates.length) - 1]?.index,
    candidateSource:
      candidates[Math.min(attempts, candidates.length) - 1]?.source,
    lastStatus: lastFailure.lastStatus,
    lastClass: lastFailure.lastClass,
  };
}
