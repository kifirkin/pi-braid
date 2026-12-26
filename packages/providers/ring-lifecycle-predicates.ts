/**
 * Error-text predicates and the shared WAF throttle sink: WAF/edge-page
 * detection, the key-rotation, allowance, capacity and backend predicates,
 * the framed HTTP-status parser, and error-text extraction for the request
 * handlers. Owns the throttled logger the WAF paths share.
 */

import { createThrottledLogger } from "./log";

// Repeated-error throttle
// A quota/auth 403 flood fires message_end once per turn; without throttling,
// every turn would emit a fresh "Agent LLM error … exhausting active key" warn
// and spam the TUI. One throttler per provider ring, 5-min window, mirrors the
// telegram 16c/16d pattern: first occurrence loud, repeats silent, re-loud once
// per window; a successful turn resets it and emits a single recovery line.
// Edge/WAF blocks get their own throttled sink so the flood stays quiet while
// remaining loud once per window like the others.
export const llmErrorWaf = createThrottledLogger();

// Error Detection

export function extractErrorText(event: any): string {
  if (!event) return "";
  const candidates: unknown[] = [
    event.body,
    event.response,
    event.error,
    event.message,
    event.data,
  ];
  const parts: string[] = [];
  for (const c of candidates) {
    if (!c) continue;
    if (typeof c === "string") parts.push(c);
    else parts.push(JSON.stringify(c));
  }
  return parts.join(" ").toLowerCase();
}

// WAF / infra-block classification
// A 403 (or any status) whose body is an HTML edge/WAF page (Cloudflare-style)
// is an INFRASTRUCTURE block, NOT a quota/auth condition: the key is fine, the
// request was stopped at the edge. Marking such a key exhausted would poison
// the SHARED state file (~/.pi/agent/.key-ring-state-{name}.json) for every
// instance — observed live: a `403 <!doctype html>` WAF page exhausted a
// healthy key and flipped the whole ring to ALL-KEYS-EXHAUSTED while the
// orchestrator kept working on the same keys. WAF blocks are transient and
// retried on the SAME key; they never rotate.
const WAF_BLOCK_MARKERS = [
  "<!doctype html",
  "<html",
  "text/html",
  "cf-ray",
  "__cfduid",
  "__cf_bm",
  "cloudflare",
  "just a moment",
  "challenge-platform",
  "tetris challenge",
  "attention required",
  "request blocked",
  "blocked by waf",
  "waf",
];

/**
 * True when error text is an edge/WAF HTML block page (not a provider JSON
 * error). Callers pass LOWERCASED text (same convention as isKeyRotationError).
 * The markers are case-insensitive by convention of the lowercase contract;
 * the matrix markers are written lowercase.
 */
export function isWafBlockError(errText: string): boolean {
  if (!errText) return false;
  // Short-circuit: only probe for edge/WAF when the body looks non-JSON.
  // A JSON quota/auth body contains neither `<` markup nor CF markers.
  if (errText.includes("{error") || errText.includes('{"error')) return false;
  return WAF_BLOCK_MARKERS.some((m) => errText.includes(m));
}

/**
 * Prefix of the local transient-exhaustion refusal the auth resolver raises
 * when every key in a ring is inside its backoff window. No request was sent,
 * so no credential was tested — the phrase "Provider returned error" is
 * pi-ai's retryable-provider-error idiom (utils/retry.js
 * RETRYABLE_PROVIDER_ERROR_PATTERN), which makes pi-core retry the turn after
 * its normal backoff; the rest of the sentence avoids every non-retryable
 * limit token. The marker lets classification recognize the local refusal
 * without matching any upstream response body.
 */
export const LOCAL_RING_EXHAUSTION_PREFIX =
  "Provider returned error: key ring temporarily exhausted";

/**
 * True when error text is the local auth-resolution refusal for a fully
 * exhausted ring. The key ring already recorded that state; the failure is not
 * a credential verdict and must never rotate or exhaust a key.
 */
export function isLocalRingExhaustionError(errText: string): boolean {
  if (!errText) return false;
  return errText
    .toLowerCase()
    .includes(LOCAL_RING_EXHAUSTION_PREFIX.toLowerCase());
}

/**
 * Classifies a non-2xx status as key-rotation style (quota/auth/429) for
 * diagnostics in handleAfterProviderResponse. Actual rotation happens in
 * handleMessageEnd, where the request's own model is available.
 * Note: status codes alone cannot distinguish quota from other errors (a 400
 * body may be a plain bad request), so bodies are classified separately in
 * isKeyRotationError. A WAF/edge HTML body NEVER rotates the key.
 */
export function shouldExhaustKey(status: number, bodyText: string): boolean {
  if (isWafBlockError(bodyText)) return false;
  if (status === 400) return true;
  if (status === 401) return true;
  if (status === 403) return true;
  if (status === 429) return true;
  return false;
}

/**
 * True when an error text is key-rotation style (quota/auth/403). This is the
 * EXACT predicate handleMessageEnd uses to decide whether to exhaust the
 * active key, extracted so direct LLM calls feed 429/403 back with the same
 * classification. Expects the text already lowercased (callers lowercase).
 *
 * Phrase patterns, not bare keywords, to avoid false positives (bare
 * "credit" would match "credentials"). "no quota left" is Venice's
 * documented quota surface. The includes() status checks cover SDK-thrown
 * errors; these phrases cover body-only error text (e.g. proxy-path errors
 * without a status prefix). 403 on Venice = quota/credits exhaustion
 * ("User has no quota left"). Treat bare 403 as rotatable too — a
 * permission/guardrail block won't be fixed by rotation, but the key isn't
 * proven bad either; the conservative tradeoff Venice requires.
 *
 * A spent allowance (subscription/plan/usage cap) belongs to the same class as
 * a quota denial: neither a fresh key nor a backoff helps, only rotating the
 * route — see isSpentAllowanceError for the allowance vocabulary.
 */
/**
 * Serving-capacity idioms: the cell cannot take this request for this model id
 * right now. Every string here is one a live route answered with
 * (`prefill_cap_refused` / "the cell is at capacity"), plus the bare idiom the
 * outage vocabulary already reads as an availability statement.
 *
 * Lowercases its own input, unlike the predicates beside it: this one is
 * reached from both the class test and the key predicate, and a caller that
 * forgets the lowercase contract would silently lose the class.
 */
const CAPACITY_PATTERNS = [
  /prefill_cap/,
  /cell is at capacity/,
  /\bat capacity\b/,
  // The upstream serving a model id is out, said in the gateway's own words
  // behind a 429: measured on commandcode, where 3 of 5 requests for
  // subq-savant-1.4 were refused this way while the same key answered the other
  // 2. Nothing about the key changed, so the model id is what moves.
  /upstream model provider is temporarily unavailable/,
];

export function isCapacityRefusal(errText: string): boolean {
  if (!errText) return false;
  const text = errText.toLowerCase();
  return CAPACITY_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Backend-unavailability idioms: the upstream serving a model id is out for a
 * while, with no status the retry vocabulary recognises. Lowercases its own
 * input, like the capacity predicate beside it.
 */
const BACKEND_UNAVAILABLE_PATTERNS = [
  /the model is temporarily unavailable/,
  /model_backend_error/,
];

export function isBackendUnavailable(errText: string): boolean {
  if (!errText) return false;
  const text = errText.toLowerCase();
  return BACKEND_UNAVAILABLE_PATTERNS.some((pattern) => pattern.test(text));
}

export function isKeyRotationError(errText: string): boolean {
  // WAF / infra-block pages are NEVER key-rotation — they carry a stray
  // 403/402 status on an HTML edge page and must not exhaust a healthy key.
  // Check first so the 403 arm below can't fire on an edge page.
  if (isWafBlockError(errText)) return false;
  // A local ring-exhaustion refusal is raised before any request is sent: no
  // credential was tested, so it is never key-rotation. Guarded first so a
  // number in the retry hint (e.g. "40200ms") cannot reach the quota arm.
  if (isLocalRingExhaustionError(errText)) return false;
  // A capacity refusal is a statement about the serving cell. No key rotation
  // changes how full it is, so whatever status (`403`, `402`) or quota idiom
  // rides along with the sentence, the key is innocent.
  if (isCapacityRefusal(errText)) return false;
  const status = httpStatusOf(errText);
  const isQuota =
    errText.includes("402") ||
    /no quota|quota left|insufficient.{0,24}(credit|balance)|billing|out of budget|quota|balance/.test(
      errText,
    ) ||
    isSpentAllowanceError(errText);
  const isAuth =
    errText.includes("401") ||
    /invalid.{0,24}api.?key|invalid.?credentials|unauthorized/.test(errText);
  // 403 is forbidden as a STATUS, not as a substring: a byte count
  // ("expected 4032 bytes"), a size bound ("<= 1403") or a request id
  // ("403-abc") carries the digits inside a larger token and says nothing
  // about the credential. When the text frames no status at all, the old
  // answer is kept through a boundary-aware token test, so a bare
  // "403 Forbidden" still rotates and "1403" still does not.
  const isForbidden =
    status === 403 || (status === null && /\b403\b/.test(errText));
  return isQuota || isAuth || isForbidden;
}

/**
 * True when the text reports a spent allowance — a subscription, plan or usage
 * cap that will not reset within the turn ("usage limit exceeded", "you have
 * reached your limit"). Such a route cannot serve until the allowance resets,
 * so it is a key-class death: the ring rotates exactly as it does for a quota
 * denial. Provider-blind and vendor-blind by construction: `usage[_ ]?limit`
 * also matches the no-separator vendor *type* names that read as "usagelimit".
 *
 * A per-minute throttle is NOT an allowance: rate-limit wording is excluded
 * first, and the subject of "reached" must be an allowance noun, so a
 * "reached your request limit" throttle stays out. The deliberate 429
 * carve-out in classifyFailure then keeps a plain 429 `none`. Exhausting a
 * healthy key on a transient throttle would poison the shared key-ring state
 * file for every instance — the same failure mode the WAF guard above exists
 * to prevent.
 */
function isSpentAllowanceError(errText: string): boolean {
  if (/rate[_ ]?limit|too many requests/.test(errText)) return false;
  return (
    // "usage limit exceeded", and the no-separator vendor *type* names that
    // read as "usagelimit" (GoUsageLimitError, FreeUsageLimitError).
    /usage[_ ]?limit/.test(errText) ||
    // "you have reached your plan limit": an allowance noun must sit between
    // the verb and the noun, so "reached your request limit" is not an
    // allowance.
    /reached.{0,20}(usage|plan|subscription|quota|allowance)[_ ]?limit/.test(
      errText,
    ) ||
    /(plan|subscription|allowance)[_ ]limit/.test(errText)
  );
}

/**
 * How a text frames an HTTP status. Each pattern's digits are its last
 * element, so a match's digit position is `length - group.length`.
 *
 *   - the opening token of the text ("400 Bad Request", "429: {...}");
 *   - the opening token of a bracketed clause, an HTML tag boundary
 *     included, which is how an edge page carries its status
 *     ("<body>403 ...");
 *   - named as a status: "HTTP 429", "HTTP/1.1 502", "status 403",
 *     "StatusCode: 400", "code 400", "response 503" (at most eight filler
 *     characters between the marker and the digits).
 *
 * The frames are the ones the producers actually print: pi-ai's
 * `formatProviderError` renders `"<prefix> (<status>): <body>"` or
 * `"<status>: <body>"`, core's `llm-error` prefixes `"<status> <message>"`,
 * and the vendor SDKs append `"... status code 400"` or `"StatusCode: 400"`.
 *
 * A run that no frame introduces is not a status. `host:443`, `//host:443`,
 * the octet of a dotted address and the fraction of a decimal are the shapes
 * a transport failure names where a status would sit, and the old unbounded
 * `\b(4\d{2}|5\d{2})\b` read the port as the status: a connect timeout was
 * classified as a request the route had refused, and the walk rotated on it.
 */
const STATUS_FRAMES: readonly RegExp[] = [
  /^\s*(4\d{2}|5\d{2})(?![\d.])/,
  /[([{<>]\s*(4\d{2}|5\d{2})(?![\d.])/,
  /\bhttp(?:\/\d(?:\.\d)?)?\s*[:=]?\s*(4\d{2}|5\d{2})(?![\d.])/,
  /\b(?:status[_ ]?code|status|code|response)\b[^\d\n]{0,8}?(4\d{2}|5\d{2})(?![\d.])/,
];

/**
 * The HTTP status the text presents as one, or null. Bounded to 4xx/5xx
 * three-digit runs, so a model id or a token count cannot be read as a status,
 * and bounded to the framings above, so a port or an address cannot either.
 * The earliest framing wins: a status the text already gave is not outranked by
 * a port printed later. The walk needs the status CLASS, not a parsed response,
 * so an unframed run answers null rather than guessing.
 */
export function httpStatusOf(errText: string): number | null {
  let framed: { at: number; status: number } | null = null;
  for (const frame of STATUS_FRAMES) {
    const match = frame.exec(errText);
    if (!match) continue;
    const at = match.index + (match[0].length - match[1].length);
    if (framed === null || at < framed.at) {
      framed = { at, status: Number(match[1]) };
    }
  }
  return framed === null ? null : framed.status;
}
