/**
 * Connectivity-failure classification for the outage watch: transport idioms
 * the breaker owns, after excluding outcomes another subsystem already owns.
 */

import {
  isWafBlockError,
  isKeyRotationError,
} from "../ring-lifecycle-predicates";

// Failure classification

/**
 * Outcomes another subsystem already owns. They keep their existing retry
 * behavior and never open the breaker; the key/quota/auth branch is
 * delegated to the key ring's own predicate so the two layers cannot drift.
 */
const RATE_LIMIT_EXCLUSION = /429|rate[_ ]?limit|too many requests|throttl/;
const PAYLOAD_EXCLUSION =
  /413|context[_ ]length[_ ]exceeded|context[_ ]window|maximum[_ ]context|prompt[_ ]is[_ ]too[_ ]long|payload too large|request entity too large/;
const ABORT_EXCLUSION =
  /aborterror|operation was aborted|signal is aborted|user abort|aborted by user|cancelled by user/;

/** HTTP status literals named in the text (3-digit 5xx runs only). */
const STATUS_5XX = /\b5\d{2}\b/;

/**
 * Transport-level idioms. Positive vocabulary only: the caller's exclusions
 * run first, so a bare "5xx" in a quota body cannot reach here.
 */
const CONNECTIVITY_PATTERNS: RegExp[] = [
  /timed? out|timeout|etimedout|connect[_ ]timeout/,
  /econnreset|econnrefused|econnaborted|enotfound|eai_again|epipe|enetunreach|ehostunreach|ehostdown|enetdown/,
  /network is unreachable|network error|socket hang up|fetch failed|other side closed|connection refused|connection reset|connection closed|connection lost|premature close|getaddrinfo|upstream connect|reset before headers|stream ended before|ended without|http2 request did not get a response/,
  /overloaded|service unavailable|server error|internal error|bad gateway|gateway time-?out|temporarily unavailable|high demand|at capacity|exceeded request buffer/,
];

/**
 * True when the text reports a transport-level (connectivity) failure the
 * breaker owns. Evaluation order is deliberate: outcomes owned by another
 * subsystem are excluded FIRST (their retry semantics stay untouched), then
 * the transport vocabulary is matched. `isKeyRotationError` covers quota
 * (402/billing/spent allowance), auth (401) and 403; `isWafBlockError`
 * covers edge-block pages. Text is lowercased once for those predicates.
 */
export function classifyConnectivityFailure(errText: unknown): boolean {
  const raw = String(errText ?? "");
  if (!raw.trim()) return false;
  const text = raw.toLowerCase();
  if (isWafBlockError(raw) || isWafBlockError(text)) return false;
  if (RATE_LIMIT_EXCLUSION.test(text)) return false;
  if (PAYLOAD_EXCLUSION.test(text)) return false;
  if (ABORT_EXCLUSION.test(text)) return false;
  if (isKeyRotationError(text)) return false;
  if (STATUS_5XX.test(text)) return true;
  return CONNECTIVITY_PATTERNS.some((p) => p.test(text));
}
