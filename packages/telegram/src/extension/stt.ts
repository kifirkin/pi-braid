/** Voice inbound STT configuration resolved once at factory start. */
import { DEFAULT_STT_CHAT_MODEL, type SttConfig } from "../lib/transcribe.js";
import { resolveSttKeyCandidates } from "../lib/stt-keys.js";
import { normalizeAudioBytes } from "../lib/audio-normalize.js";
import { readCatalogBaseUrl } from "../lib/venice-catalog-base-url.js";
import {
  env,
  resolveSttBaseUrl,
  ENV_STT_API_KEY,
  ENV_STT_BASE_URL,
  ENV_STT_KEYRING_SERVICE,
  ENV_STT_LANGUAGE,
  ENV_STT_MODE,
  ENV_STT_MODEL,
  ENV_STT_NORMALIZE,
} from "./env.js";

export async function resolveSttConfig(): Promise<SttConfig> {
  // voice inbound STT config
  // One config object threaded to both inbound consumers (poller + inbox);
  // absent apiKey means voice notes are still received (delivered as the saved
  // path) but not transcribed.
  // Venice chat/input_audio is the default path on the existing
  // AGENT_ZERO_API_KEY (no new env required); BRAID_TG_STT_MODE=transcriptions
  // opts back to the OpenAI-compatible route. BRAID_TG_STT_API_KEY /
  // BRAID_TG_STT_BASE_URL / BRAID_TG_STT_MODEL stay as explicit overrides for
  // non-Venice providers; the Venice default path requires none of them.
  // Resolve the STT mode first: the Venice AGENT_ZERO_API_KEY fallback below is
  // gated on it. In mode=transcriptions (or any non-Venice baseUrl) with no
  // explicit BRAID_TG_STT_API_KEY, the Venice key would be sent to the
  // OpenAI/foreign endpoint → 401 + credential exposure.
  // Chat-mode baseUrl default: the deployed key is gateway-scoped —
  // Venice DIRECT rejects it (voice STT 401 on every note). Default to the
  // userland venice catalog's gateway baseUrl (readCatalogBaseUrl, mirroring
  // packages/providers/venice-catalog.ts) so the key pairs with the gateway
  // the rest of the deployment already uses; absent catalog → legacy default.
  const sttMode: "transcriptions" | "chat" =
    env(ENV_STT_MODE) === "transcriptions" ? "transcriptions" : "chat";
  // Key pool (failover): explicit key first, then BRAID_TG_STT_KEYS, the
  // macOS keyring (absent item tolerated), then every AGENT_ZERO_API_KEY*
  // env var in stable order. Resolved once at boot; the pool advances past
  // auth/quota/rate failures at call time and the winning key is remembered
  // for the process lifetime (stt-keys.ts). Transcription is bounded to two
  // rounds; the second amplifies quiet audio via ffmpeg when
  // BRAID_TG_STT_NORMALIZE is on (default).
  const sttKeys = await resolveSttKeyCandidates({
    explicit: env(ENV_STT_API_KEY),
    env: process.env as Record<string, string | undefined>,
    keyringService: env(ENV_STT_KEYRING_SERVICE),
    // The AGENT_ZERO_API_KEY* family is Venice-specific: pool it for the chat
    // endpoint only, so transcriptions mode never sends a Venice key to the
    // OpenAI-compatible endpoint (cross-provider key leak).
    includeAgentZeroEnv: sttMode === "chat",
  });
  const stt: SttConfig = {
    baseUrl: resolveSttBaseUrl({
      env: env(ENV_STT_BASE_URL),
      catalogBaseUrl: readCatalogBaseUrl(),
      mode: sttMode,
    }),
    apiKey: sttKeys[0]?.key,
    keys: sttKeys,
    normalize: {
      enabled: env(ENV_STT_NORMALIZE) !== "0",
      normalizeBytes: (bytes) => normalizeAudioBytes(bytes),
    },
    model: env(ENV_STT_MODEL) ?? DEFAULT_STT_CHAT_MODEL,
    language: env(ENV_STT_LANGUAGE),
    mode: sttMode,
  };
  return stt;
}
