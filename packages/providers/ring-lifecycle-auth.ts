/**
 * Transient-exhaustion auth steering: resolveKeyRingAuth discriminates a
 * genuinely unconfigured ring from one whose keys are all momentarily in
 * backoff, returning the sentinel key so pi-core proceeds to a real 401/403.
 * Owns the throttled steering whisper for that branch.
 */

import { createThrottledLogger } from "./log";

// Transient-exhaustion steering
// When ALL keys in a provider ring are momentarily exhausted (every key in
// backoff after quota/403), getActiveKey() returns null. auth.apiKey.resolve
// (keyRingAuth in index.ts) delegates here so the decision is unit-testable
// without loading index.ts (which imports pi-ai). The two null-key states are
// discriminated by the ring, keeping the config-mislabel accurate where it is
// true:
//   - health().total === 0
//       genuinely NOT configured (no keys at all) -> resolve undefined, so
//       pi-core's prepareRequest keeps the accurate "Provider is not
//       configured" throw.
//   - health().total > 0 && isFullyExhausted()
//       TRANSITORY: keys ARE configured but every one is momentarily in
//       backoff. Resolving undefined here would make prepareRequest throw
//       "Provider is not configured: agent-zero" and cancel the turn with a
//       config mislabel. Instead return a TRUTHY resolution so prepareRequest
//       proceeds and the provider returns a REAL 401/403 that the message_end
//       machinery (isKeyRotationError + exhaustActiveKey, below) already
//       classifies and handles with backoff + the ALL-KEYS-EXHAUSTED warn.
//
// Why a sentinel instead of `apiKey: undefined`: pi-ai dist/api/openai-completions.js
// `getClientApiKey` THROWS `No API key for provider: <provider>` client-side
// when apiKey is undefined and no authorization header is present — the HTTP
// call never leaves the process, so no real 401/403 reaches ring-lifecycle
// and the thrown text is not classified as key-rotation style. The sentinel
// is a clearly-invalid, self-documenting key VALUE that getClientApiKey
// accepts, so the request DOES reach the provider and fails with a genuine
// 401/403 the existing rotation machinery handles. The sentinel is never a
// real credential, is only ever sent while the ring reports zero usable keys,
// and never touches the excluded venice model catalog.

/** Sentinel apiKey for the transiently-exhausted branch (see above). */
export const TRANSIENT_EXHAUSTION_API_KEY = "pi-braid-key-ring-exhausted";

/** Minimal ring surface auth resolution needs to discriminate the two null-key states. */
export interface KeyRingAuthRing {
  getActiveKey(): string | null;
  health(): { total: number };
  isFullyExhausted(): boolean;
}

// Steering whisper: surface the turn
// outcome through the EXISTING ring-lifecycle log/advice channel (providerLog
// -> native notify sink), throttled so resolve-per-turn cannot spam. No new
// surface.
const exhaustedResolutionLog = createThrottledLogger();

/**
 * Resolve auth for a key-ring provider (the body of keyRingAuth.resolve in
 * index.ts). Returns the active key's resolution, undefined for a genuinely
 * unconfigured ring (total === 0), or the transient-exhaustion sentinel when
 * keys exist but are all momentarily in backoff.
 */
export function resolveKeyRingAuth(
  name: string,
  ring: KeyRingAuthRing,
): { auth: { apiKey: string }; source: "key-ring" } | undefined {
  const key = ring.getActiveKey();
  if (key) return { auth: { apiKey: key }, source: "key-ring" };

  const health = ring.health();
  if (health.total === 0) return undefined; // genuinely unconfigured — the config error is accurate.
  if (ring.isFullyExhausted()) {
    exhaustedResolutionLog.occurrence(
      "warn",
      "providers/ring-lifecycle",
      `[pi-braid-providers] ${name}: all ${health.total} configured key(s) transiently exhausted ` +
        `(0 usable) — backoff + auto-retry on the next key; NOT a configuration error.`,
    );
    return {
      auth: { apiKey: TRANSIENT_EXHAUSTION_API_KEY },
      source: "key-ring",
    };
  }
  // Unreachable given current getActiveKey semantics: it returns null exactly
  // when every entry is exhausted (countUsable === 0 == isFullyExhausted). The
  // conservative default keeps this safe if getActiveKey semantics change.
  return undefined;
}
