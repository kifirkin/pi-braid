/**
 * Retry-marker vocabulary and turn-retry reclassification for ring-lifecycle:
 * the marker strings appended to replaced message_end payloads, the fatal
 * account-level token gate that suppresses the rewrite, and the WAF error-body
 * sanitizer. Pure text, no imports, no state.
 */

// Retry reclassification for self-healing
// pi-core classifies provider quota/auth/403 errors as NON-retryable (fail-fast)
// via isRetryableAssistantError (pi-ai dist/utils/retry.js), so a 403 turn dies
// with no follow-up LLM call — the key-ring cannot rotate mid-turn on its own.
// When message_end exhausts a key and a fresh key remains, we append a factual
// marker so pi-core's OWN turn-level retry (agent_end -> agent.continue) re-runs
// the turn. auth.apiKey.resolve re-runs per streamSimple, so the re-run picks
// the NEXT key automatically. The marker is bounded: pi-core caps retries at
// settings.retry.maxRetries (default 3), and we only rewrite while a usable key
// remains — when all keys are gone the loud ALL-KEYS-EXHAUSTED warn fires and
// the turn ends with the real error (no retry storm).
//
// Round-6 invariant preserved: every decision below resolves ITS OWN ring from
// the event's provider/model — no module-global last-writer-wins ever.
export const SELF_HEAL_RETRY_MARKER =
  " — [pi-braid-providers] Provider returned error; exhausted the active key, auto-rotating to the next API key, retrying the turn.";

/**
 * WAF/infra retry marker. Same pi-core retry-flip mechanism as
 * SELF_HEAL_RETRY_MARKER: pi-core classifies the REPLACED message, so this
 * text itself must carry pi-ai's retry phrase "Provider returned error"
 * (utils/retry.js RETRYABLE_PROVIDER_ERROR_PATTERN). No key exhaustion or
 * rotation is claimed: the turn re-runs on the SAME key once the edge clears.
 */
export const WAF_RETRY_MARKER =
  " — [pi-braid-providers] Provider returned error; an edge/WAF block (transient infra, no key exhausted), retrying the turn on the same key.";

/**
 * Shape-rejection retry marker. Same pi-core retry-flip phrase as the markers
 * above (a rejected request is worth ONE re-run, on another route), but it
 * claims what actually happened: the route refused this request and no key was
 * at fault, so nothing about the key ring changed. The status is interpolated
 * because it is the same number the convergence rule keys on, and it is the
 * operator's next question ("which status").
 */
export const SHAPE_RETRY_MARKER =
  " — [pi-braid-providers] Provider returned error; the route rejected this request";

export function shapeRetryMarker(status: number | null): string {
  return (
    `${SHAPE_RETRY_MARKER} (HTTP ${status ?? "4xx"}, no key exhausted), ` +
    "rotated to the next configured route, retrying the turn there."
  );
}

/**
 * Capacity-refusal retry marker. Same pi-core retry-flip phrase as the markers
 * above, and the same claim discipline: the cell serving the model id is full,
 * so the SAME logical model moves to another route. No key is named because
 * none was at fault, and the status is interpolated only when the refusal
 * carried one (the same sentence arrives with no status at all from some
 * gateways).
 */
export const CAPACITY_RETRY_MARKER =
  " — [pi-braid-providers] Provider returned error; the serving cell is at capacity";

export function capacityRetryMarker(status: number | null): string {
  return (
    `${CAPACITY_RETRY_MARKER}${status === null ? "" : ` (HTTP ${status})`}, ` +
    "no key exhausted — rotated to another route serving the same model, " +
    "retrying the turn there."
  );
}

/**
 * Backend-unavailability retry marker. The upstream serving a model can be out
 * for a moment in words pi's retry vocabulary does not know: opencode-go
 * answered `model_backend_error: The model is temporarily unavailable. Please
 * try again later.`, and RETRYABLE_PROVIDER_ERROR_PATTERN lists "service" and
 * "provider" as unavailable-but-retryable, never "model". The turn ended the
 * loop instead of being retried. Same pi-core retry-flip mechanism as the
 * markers above: this text carries the retry phrase the classifier keys on.
 */
export const UNAVAILABLE_RETRY_MARKER =
  " — [pi-braid-providers] Provider returned error; the model's backend is temporarily unavailable, retrying the turn.";

/**
 * Fatal account-level failures pi-ai will not retry
 * (dist/utils/retry.js NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN). pi-ai joins
 * its entries with "|" and tests case-insensitively. The literal entries below
 * are listed verbatim and lowercased, so a literal substring test agrees with
 * its regex; the one entry pi-ai declares as a pattern is tested as a pattern,
 * in NON_RETRYABLE_ERROR_PATTERN.
 *
 * Pinned by test/key-ring-selfheal.test.mjs, which parses the installed pi-ai
 * module's pattern source and requires every entry it declares to be refused
 * below: an upstream addition turns that test red instead of silently
 * re-enabling the rewrite.
 */
const NON_RETRYABLE_ERROR_TOKENS = [
  "gousagelimiterror",
  "freeusagelimiterror",
  "monthly usage limit reached",
  "available balance",
  "insufficient_quota",
  "out of budget",
  "quota exceeded",
  "billing",
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_workplace_individual_usage_limit_exceeded",
  // pi-ai 1.9.0's Google AI Ultra plan walls, lowercase (the check lowercases
  // the message first).
  "monthly google ai ultra allowance reached",
  "is not available on the google ai ultra plan",
];

/**
 * The fatal entries pi-ai declares as patterns rather than literals, matched
 * as pi-ai matches them. The digit guard keeps a longer number from matching a
 * 1308 prefix, which is also why that entry cannot be flattened into the
 * literal list above; the Google sentence carries two alternation sites, so
 * flattening it would need a text per combination and the pattern keeps the
 * union instead.
 */
const NON_RETRYABLE_ERROR_PATTERN =
  /"code"\s*:\s*"?1308(?![0-9])|reached (?:your monthly|today's) .*?(?:allowance|limit)/i;

/**
 * True when appending SELF_HEAL_RETRY_MARKER can flip pi-core's retry
 * classification. If the raw error already carries one of the fatal
 * account-level tokens above, pi-ai refuses to retry it regardless of the
 * marker, so rewriting is pointless and would only mutate history.
 */
export function canReclassifyForTurnRetry(errorMessage: unknown): boolean {
  const text = String(errorMessage ?? "");
  if (!text.trim()) return false;
  if (NON_RETRYABLE_ERROR_PATTERN.test(text)) return false;
  const lower = text.toLowerCase();
  return !NON_RETRYABLE_ERROR_TOKENS.some((tok) => lower.includes(tok));
}

/**
 * Compact replacement for a WAF edge-block error body.
 * The edge page is a full HTML document (incl. Base64 assets) that pi-core
 * would surface verbatim, flooding the TUI — and pi-core STORES the returned
 * text as the failed turn's errorMessage, where it rides in every subsequent
 * request body and re-enters every future compaction summarize call. The
 * sanitized text keeps the "WAF" + "edge" tokens so isWafBlockError still
 * recognizes it, and carries ONLY the raw body length as diagnostic value.
 * The retry phrase lives in the WAF branch's marker, not here.
 *
 * Invariant: the sanitized output contains ZERO page markup. No excerpt
 * substring of the raw body is kept — not even truncated — so error-page
 * fragments can never re-enter stored history, request bodies, or summarize
 * windows. Applied to message.errorMessage in the WAF branch below (both
 * retry and non-retry) — the returned message is what pi-core stores and
 * displays (same mechanism the WAF turn retry already relies on).
 */
export function sanitizeWafError(original: unknown): string {
  const body = String(original ?? "");
  return `Edge/WAF block (transient infra, NOT key-rotation): page fragment redacted (body length ${body.length} chars).`;
}
