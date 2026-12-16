/**
 * The inbound orchestrator: bounded two-round transcription with quiet-audio
 * normalization, provenance-keyed success counters and the honest failure
 * line.
 */

import {
  type SttKeyCandidate,
  countSttSuccess,
  countSttFailure,
  countSttNormalizationApplied,
} from "../stt-keys.js";
import { normalizeAudioBytes } from "../audio-normalize.js";
import {
  DEFAULT_STT_BASE_URL,
  DEFAULT_STT_CHAT_BASE_URL,
  type NormalizeBytesFn,
  type TranscribeResult,
  type TranscribeVoiceOptions,
} from "./types.js";
import { transcribeVoice } from "./voice.js";

/** Options for transcribeVoiceReliable (the inbound orchestrator). */
export interface TranscribeVoiceReliableOptions extends Omit<
  TranscribeVoiceOptions,
  "apiKey"
> {
  /** Single-candidate fallback (keys takes precedence). */
  apiKey?: string;
  /** Quiet-audio retry gate: enabled + optional injectable amplification
   *  (defaults to the real ffmpeg normalizeAudioBytes). */
  normalize?: { enabled: boolean; normalizeBytes?: NormalizeBytesFn };
}

/** Endpoint host for the failure line (never the full URL, never keys). */
function endpointHost(baseUrl: string | undefined, mode: string): string {
  try {
    const url = new URL(
      baseUrl ??
        (mode === "chat" ? DEFAULT_STT_CHAT_BASE_URL : DEFAULT_STT_BASE_URL),
    );
    return url.host;
  } catch {
    return "unknown-endpoint";
  }
}

/**
 * The inbound orchestrator: bounded to TWO transcription rounds.
 * The first round runs the key-pool failover on the raw bytes; when it fails or
 * returns an EMPTY transcript and normalization is enabled, the bytes are
 * amplified (ffmpeg; absent ffmpeg → the second round is skipped silently)
 * and the second round reruns the pool on the normalized bytes. Counters (attempts, successes by
 * candidate index, normalizations applied, failures by class) live in
 * stt-keys.ts. The final failure error carries endpoint host, round count,
 * the requests issued in that round (the transport retry named on its own),
 * the last candidate index/source, the last error class, and the remediation
 * hint — never key material. Never throws.
 */
export async function transcribeVoiceReliable(
  opts: TranscribeVoiceReliableOptions,
): Promise<TranscribeResult> {
  const host = endpointHost(opts.baseUrl, opts.mode ?? "chat");
  const round = async (
    bytes: Uint8Array,
  ): Promise<{ result: TranscribeResult; okNonEmpty: boolean }> => {
    const result = await transcribeVoice({ ...opts, bytes });
    const okNonEmpty = result.ok && result.text.length > 0;
    return { result, okNonEmpty };
  };

  const first = await round(opts.bytes);
  if (first.okNonEmpty) {
    if (first.result.ok) countSttSuccessWithProvenance(first.result);
    return first.result;
  }

  // Empty-but-ok first round is retried like a failure.
  const normalize = opts.normalize;
  if (!normalize?.enabled) {
    // No normalization → report the first round honestly (empty ok → failure
    // with class "empty", real failures keep their enriched line).
    return finalizeFailure(first.result, host, 1, normalize?.enabled === true);
  }

  const normalizeBytes =
    normalize.normalizeBytes ??
    ((bytes: Uint8Array) => normalizeAudioBytes(bytes));
  const amplified = await normalizeBytes(opts.bytes);
  if (!amplified) {
    return finalizeFailure(first.result, host, 1, true);
  }

  const second = await round(amplified);
  if (second.result.ok) {
    countSttNormalizationApplied();
    if (second.okNonEmpty) countSttSuccessWithProvenance(second.result);
    else return finalizeFailure(second.result, host, 2, true);
    return second.result;
  }
  return finalizeFailure(second.result, host, 2, true);
}

/** Count a final success by provenance (counters keyed by candidate index). */
function countSttSuccessWithProvenance(
  result: TranscribeResult & { ok: true },
): void {
  if (result.key) {
    countSttSuccess({
      key: "",
      index: result.key.index,
      source: result.key.source as SttKeyCandidate["source"],
    });
  }
}

/** Compose the honest failure line + record the failure class. */
function finalizeFailure(
  result: TranscribeResult,
  host: string,
  rounds: number,
  normalizationAvailable: boolean,
): TranscribeResult {
  if (result.ok) {
    // Empty transcript after the bounded rounds → report as failure.
    const error = `empty transcript after ${rounds} round(s) (endpoint ${host} — hint: enable BRAID_TG_STT_NORMALIZE)`;
    countSttFailure("empty");
    return {
      ok: false,
      error,
      attempts: result.key ? 1 : 1,
      lastClass: "empty",
    };
  }
  const attempts = result.attempts ?? 1;
  const retries = result.retries ?? 0;
  const parts = [
    `endpoint ${host}`,
    // Requests actually issued in this round: candidate hits plus the
    // transport retry, which is named so the total is not read as key work.
    `${rounds} round(s), ${attempts + retries} request(s)${
      retries > 0 ? ` (${retries} transport retry)` : ""
    }`,
    result.candidateIndex !== undefined
      ? `key ${result.candidateIndex}/${result.candidateSource ?? "unknown"}`
      : undefined,
    result.lastClass ? `class ${result.lastClass}` : undefined,
  ].filter(Boolean);
  const hint = normalizationAvailable
    ? "hint: add keys (BRAID_TG_STT_KEYS / keyring) or enable BRAID_TG_STT_NORMALIZE"
    : "hint: add keys (BRAID_TG_STT_KEYS / keyring)";
  countSttFailure(result.lastClass ?? "other");
  return {
    ...result,
    error: `${result.error} (${parts.join(", ")} — ${hint})`,
  };
}
