/**
 * Transient-exhaustion auth steering: resolveKeyRingAuth discriminates a
 * genuinely unconfigured ring from one whose keys are all momentarily in
 * backoff, failing the turn BEFORE a request is sent with a local retryable
 * provider error rather than placing a fake credential on the wire. Owns the
 * throttled steering whisper for that branch and the per-ring served-key slot
 * record that lets message_end charge a key failure to the slot that actually
 * served the request.
 */

import { createThrottledLogger } from "./log";
import { LOCAL_RING_EXHAUSTION_PREFIX } from "./ring-lifecycle-predicates";

// Transient-exhaustion steering
// When ALL keys in a provider ring are momentarily exhausted (every key in
// backoff after quota/403), getActiveKey() returns null. auth.apiKey.resolve
// (keyRingAuth in ring-provider.ts) delegates here so the decision is
// unit-testable without loading index.ts (which imports pi-ai). The two null-key
// states are discriminated by the ring, keeping the config-mislabel accurate
// where it is true:
//   - health().total === 0
//       genuinely NOT configured (no keys at all) -> resolve undefined, so
//       pi-core's prepareRequest keeps the accurate "Provider is not
//       configured" throw.
//   - health().total > 0 && isFullyExhausted()
//       TRANSITORY: keys ARE configured but every one is momentarily in
//       backoff. Resolving undefined here would make prepareRequest throw
//       "Provider is not configured: agent-zero" and cancel the turn with a
//       config mislabel. Returning a fake key value instead sends it as the
//       Authorization bearer to the upstream gateway, which answers a REAL
//       401 "Invalid API key" that pi-ai classifies as a non-retryable
//       credential failure AND that ring-lifecycle classifies as key-rotation
//       and charges to the active key, spiralling backoff. Instead raise a
//       LOCAL error before any network request is made: its message carries
//       pi-ai's retryable provider-error phrase ("Provider returned error",
//       utils/retry.js RETRYABLE_PROVIDER_ERROR_PATTERN) and none of the
//       non-retryable limit tokens, so pi-ai's lazyStream turns the setup
//       rejection into a retryable assistant error and pi-core's own retry
//       ladder waits out the backoff; once a key's window elapses getActiveKey
//       re-enables it and the retried turn succeeds on the real key. The text
//       is guarded as non-key-rotation in ring-lifecycle-predicates so
//       message_end and ring feedback leave every key untouched.

/**
 * Legacy sentinel value from the previous auth-steering design. Kept exported
 * so the package's public surface does not break, but never returned to a
 * caller and never placed on the wire: an exhausted ring now raises
 * KeyRingExhaustedError instead of presenting a fake bearer credential.
 */
export const TRANSIENT_EXHAUSTION_API_KEY = "pi-braid-key-ring-exhausted";

/** Minimal ring surface auth resolution needs to discriminate the two null-key states. */
export interface KeyRingAuthRing {
  getActiveKey(): string | null;
  health(): { total: number; activeIndex?: number };
  isFullyExhausted(): boolean;
  /** Optional read-only retry estimate; the real KeyRing exposes it. */
  getStatus?(): { usable: number; total: number; nextRetryMs: number | null };
}

/**
 * The ring slot the most recent successful resolve handed out: the active-slot
 * index at serve time plus the served key value (held in memory only, never
 * logged or persisted). message_end compares the index against the ring's
 * current active index to avoid charging a failure to a slot that rotated in
 * between the request's auth resolution and its failure event.
 */
export interface ServedKeySlot {
  activeIndex: number;
  key: string;
}

const servedSlots = new WeakMap<object, ServedKeySlot>();

/** The slot last handed out for this ring, or null when none was recorded. */
export function lastServedKeySlot(ring: object): ServedKeySlot | null {
  return servedSlots.get(ring) ?? null;
}

/**
 * The local, retryable failure raised when every configured key is inside its
 * backoff window. No HTTP request was sent and no key was tested; pi-ai's
 * retry classifier recognizes the provider-error phrase and the operator sees
 * the next retry estimate.
 */
export class KeyRingExhaustedError extends Error {
  readonly retryInMs: number;
  readonly total: number;

  constructor(name: string, total: number, retryInMs: number) {
    super(
      `${LOCAL_RING_EXHAUSTION_PREFIX} (${name}): 0 of ${total} configured key(s) usable; ` +
        `not a credential error, retrying the turn after the backoff (retry in ${retryInMs}ms).`,
    );
    this.name = "KeyRingExhaustedError";
    this.retryInMs = retryInMs;
    this.total = total;
  }
}

// Steering whisper: surface the turn
// outcome through the EXISTING ring-lifecycle log/advice channel (providerLog
// -> native notify sink), throttled so resolve-per-turn cannot spam. No new
// surface.
const exhaustedResolutionLog = createThrottledLogger();

/**
 * Resolve auth for a key-ring provider (the body of keyRingAuth.resolve in
 * ring-provider.ts). Returns the active key's resolution, undefined for a
 * genuinely unconfigured ring (total === 0), or throws KeyRingExhaustedError
 * when keys exist but are all momentarily in backoff.
 */
export function resolveKeyRingAuth(
  name: string,
  ring: KeyRingAuthRing,
): { auth: { apiKey: string }; source: "key-ring" } | undefined {
  const key = ring.getActiveKey();
  if (key) {
    const active = ring.health();
    if (typeof active.activeIndex === "number") {
      servedSlots.set(ring, { activeIndex: active.activeIndex, key });
    }
    return { auth: { apiKey: key }, source: "key-ring" };
  }

  const health = ring.health();
  if (health.total === 0) return undefined; // genuinely unconfigured — the config error is accurate.
  if (ring.isFullyExhausted()) {
    servedSlots.delete(ring); // no request was served; a stale slot must not judge a later failure
    const retryInMs = ring.getStatus?.()?.nextRetryMs ?? 0;
    exhaustedResolutionLog.occurrence(
      "warn",
      "providers/ring-lifecycle",
      `[pi-braid-providers] ${name}: all ${health.total} configured key(s) transiently exhausted ` +
        `(0 usable) — backoff + auto-retry on the next key; NOT a configuration error. ` +
        `Refusing locally with a retryable error (retry in ${retryInMs}ms); no request sent.`,
    );
    throw new KeyRingExhaustedError(name, health.total, retryInMs);
  }
  // Unreachable given current getActiveKey semantics: it returns null exactly
  // when every entry is exhausted (countUsable === 0 == isFullyExhausted). The
  // conservative default keeps this safe if getActiveKey semantics change.
  return undefined;
}
