/**
 * Direct-call ring feedback and the cross-package seam: reportKeyRingFailure
 * and reportKeyRingSuccess for auxiliary LLM calls, the feedback handler core
 * and contrib look up structurally, and the process-global publish slot.
 */

import { sanitizeWafError } from "./ring-lifecycle-markers";
import {
  isKeyRotationError,
  isWafBlockError,
  llmErrorWaf,
} from "./ring-lifecycle-predicates";
import {
  resolveRingForMessage,
  resolveRingMetaForMessage,
  routeUsable,
} from "./ring-lifecycle-registry";

// Direct-call feed-back (keyring self-heal)
// handleMessageEnd is the ONLY ring-lifecycle path for the agent loop, but
// direct extension LLM calls (telegram notify's completeSimple; core callLlm for
// utility/max-power) never emit message_end, so a 429/403 from them left NO
// trace in the ring — no exhaust, no rotation, no warn; the ring served the
// same dead key forever on those paths. These functions feed such outcomes
// back into the ring so a direct-call 429/403 exhausts + persists + fires the
// throttled warn + ALL-KEYS-EXHAUSTED exactly like handleMessageEnd, and the
// NEXT getActiveKey() re-resolution (auth.apiKey.resolve runs per
// streamSimple) serves the next key.
//
// Round-6/25/40 invariants preserved: every decision resolves ITS OWN ring
// from the reported model/provider via resolveRingForMessage — no module-global
// last-writer-wins — and mutations go through the ring's own atomic
// temp+rename persisted writes.

/**
 * Feed a failed direct LLM call back into the ring that owns the reported
 * model/provider. Resolves the ring from ITS OWN identity (resolveRingForMessage),
 * classifies with the SAME predicate as handleMessageEnd, and on a
 * quota/auth/403 exhausts the active key (fires the throttled warn + persists
 * + ALL-KEYS-EXHAUSTED via the ring's own machinery). The next getActiveKey()
 * then serves the next key. Returns true when the ring was exhausted, false
 * when the call was foreign or not key-rotation style (lossy-safe no-op).
 */
export function reportKeyRingFailure(
  modelId: string,
  providerId: string | undefined,
  errText: unknown,
): boolean {
  const text = String(errText ?? "").toLowerCase();
  if (!text.trim()) return false;
  const meta = resolveRingMetaForMessage(providerId, modelId);
  if (!meta) return false;
  const ring = meta.ring;
  const errorLog = meta.errorLog;
  // WAF / infra block: transient, NOT key-rotation. Log once per window and
  // leave the key untouched so the next direct call is served from the same
  // (healthy) key after the edge block clears.
  if (isWafBlockError(text)) {
    llmErrorWaf.occurrence(
      "warn",
      "providers/ring-lifecycle",
      `[pi-braid-providers] Direct LLM call edge/WAF block (${providerId ?? modelId}): ${sanitizeWafError(text)} ` +
        `— key left healthy.`,
    );
    return false;
  }
  if (!isKeyRotationError(text)) return false;

  // Throttled: first direct-call failure in a burst is loud, repeats
  // within the window are silent — same throttler handleMessageEnd uses.
  errorLog.occurrence(
    "warn",
    "providers/ring-lifecycle",
    `[pi-braid-providers] Direct LLM call error (${providerId ?? modelId}): "${text.slice(0, 160)}" — ` +
      `exhausting active key + persisting state.`,
  );
  ring.exhaustActiveKey();
  return true;
}

/**
 * Feed a successful direct LLM call back into the ring so a key that served a
 * real request has its backoff healed (mirrors handleMessageEnd's success
 * path). No-op when the call is foreign, or when no key is currently exhausted
 * (avoids a redundant state-file write on every healthy utility call).
 */
export function reportKeyRingSuccess(
  modelId: string,
  providerId: string | undefined,
): void {
  const ring = resolveRingForMessage(providerId, modelId);
  if (!ring) return;
  if (ring.health().exhausted === 0) return; // nothing to heal — skip persist
  ring.markSuccess();
}

/**
 * The handler object core's callLlm and contrib's vision wrapper invoke on
 * direct-call outcomes. Structurally compatible with core's
 * KeyRingFeedbackHandler interface (packages/core/src/lib/state/global-state.ts);
 * core reads `routeUsable` by structural lookup, so its interface need not
 * name it.
 */
export function createKeyRingFeedbackHandler(): {
  reportFailure(
    modelId: string,
    providerId: string | undefined,
    errText: string,
  ): void;
  reportSuccess(modelId: string, providerId: string | undefined): void;
  routeUsable(modelId: string, providerId: string | undefined): boolean;
} {
  return {
    reportFailure: (modelId, providerId, errText) => {
      reportKeyRingFailure(modelId, providerId, errText);
    },
    reportSuccess: (modelId, providerId) => {
      reportKeyRingSuccess(modelId, providerId);
    },
    routeUsable,
  };
}

// Cross-package registration seam
// Core's callLlm and contrib's vision wrapper cannot import pi-braid-providers
// (standalone package, no exports map), and providers cannot import pi-braid
// core (no pi-core import). The ONE deliberate seam is this process-global key:
// providers publishes its ring-feedback handler here at extension load
// (publishKeyRingFeedback, called from index.ts); core's global-state.ts
// getKeyRingFeedbackHandler() (re-exported via pi-braid/lib) reads it. The
// literal MUST stay in sync with
// packages/core/src/lib/state/global-state.ts KEY_RING_FEEDBACK_KEY.
export const KEY_RING_FEEDBACK_KEY = "__braid_key_ring_feedback_handler";

/**
 * Publish the ring-feedback handler into the process-global slot core/contrib
 * read. Called once from the providers extension factory (index.ts).
 * Idempotent; on /reload the factory re-runs and re-publishes a fresh handler
 * bound to the (re-created) rings.
 */
export function publishKeyRingFeedback(): void {
  (globalThis as Record<string, unknown>)[KEY_RING_FEEDBACK_KEY] =
    createKeyRingFeedbackHandler();
}
