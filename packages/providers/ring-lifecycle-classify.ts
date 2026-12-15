/**
 * Failure classification for a dead turn or direct call: the route walk's
 * own vocabulary (key, payload, capacity, transport, shape, waf, none), the
 * death-class names and freshness bound the walk records, and the final
 * classifier. Consults the shared predicates and the connectivity watchdog's
 * transport predicate.
 */

import { classifyConnectivityFailure } from "./outage-watch";
// The transport predicate lives with the connectivity watchdog, which imports
// the WAF and key predicates from ring-lifecycle-predicates in turn. The
// dependency runs classify -> watchdog -> predicates, so neither side calls
// the other while loading. One definition of "this failure is transport" is
// what keeps the walk and the breaker from disagreeing about the same text.
import {
  httpStatusOf,
  isCapacityRefusal,
  isKeyRotationError,
  isWafBlockError,
} from "./ring-lifecycle-predicates";

/**
 * The failure class of a dead turn or direct call, in the route walk's own
 * vocabulary. Provider-blind by construction: an HTTP status class plus the
 * size idioms core's context-window classifier already uses
 * (packages/core/src/lib/errors/llm-error.ts, CONTEXT_WINDOW_PATTERNS), never a
 * provider, model or vendor error string.
 *
 *   - `payload`: the request is too large. It keeps its own recovery (core's
 *     emergency offload plus one in-place retry), so the walk must not move it
 *     to another route and quote a different provider for it.
 *   - `key`: the existing key-rotation predicate (`isKeyRotationError`). The
 *     key ring owns this class.
 *   - `waf`: an edge/WAF block page. The key is not at fault and the block is
 *     a fact about the (route, request) pair, so the class exists to let the
 *     walk speak about it without ever claiming a credential problem.
 *   - `capacity`: the serving cell refused this model id for lack of capacity
 *     ("prefill_cap_refused", "the cell is at capacity"). Neither a credential
 *     fact nor a fact about the request's size: the key ring is untouched, and
 *     the recovery is to serve the SAME logical model id through another
 *     route's model surface. Tested before `key`, so no status or quota idiom
 *     riding on the sentence can turn it into a credential death.
 *   - `transport`: the route never answered. The connectivity predicate in
 *     outage-watch.ts owns this class (timeouts, socket and DNS idioms, an
 *     HTTP 5xx from any hop), and it is consulted, not copied. No key is at
 *     fault, no other route is asked to serve the turn, and the turn is handed
 *     no marker: pi-core's own turn retry and the connectivity watchdog own
 *     this failure. Tested after `capacity` on purpose, because the transport
 *     vocabulary reads "at capacity" as availability and would otherwise
 *     swallow a capacity refusal.
 *   - `shape`: an HTTP 4xx that is neither of the above and not a WAF page:
 *     the route refused THIS request. A rate-limit `429` is deliberately NOT
 *     shape: the callers' own cooldown bounds it, and moving the request
 *     elsewhere would spend the walk's budget on a transient.
 *   - `none`: everything else (unrecognized text, and the plain `429` the
 *     callers' cooldowns bound).
 *
 * Evaluation order is the order of the tests below and matches
 * handleMessageEnd: WAF, then payload, then capacity, then transport, then
 * key, then the `429` carve-out, then shape.
 */
export type FailureClass =
  | "key"
  | "payload"
  | "capacity"
  | "transport"
  | "shape"
  | "waf"
  | "none";

export interface FailureClassification {
  class: FailureClass;
  /** The 4xx/5xx status the text names, when it names one. */
  status: number | null;
}

/**
 * Death-class name the walk records when a route refuses a request. It is NOT
 * `isKeyRotationError`'s vocabulary: this name records a per-request rejection
 * (class + status + model id, no key hash), which is what the walk's skip and
 * its freshness window are about.
 */
export const SHAPE_DEATH_CLASS = "request-shape";

/**
 * Death-class name the walk records when a route refused a model id for lack of
 * serving capacity. Scoped to the model id by construction: the fact is about
 * the id (this cell cannot take it now), not about the route's credential, and
 * the record carries no key hash.
 */
export const MODEL_CAPACITY_DEATH_CLASS = "model-capacity";

/**
 * How long a recorded model-capacity death keeps a route out of the walk for
 * that one model id.
 *
 * Measured from the cell's own refusal: every `prefill_cap_refused` answer
 * states the delay it wants ("retry shortly (after N s)"). Across the answers
 * this seat's routes have recorded, N ran 2 s to 59 s in 235 observations, with
 * 30 s the mode and 59 s the largest (5 s and 14 s the next most common). Three
 * minutes is just over three times the largest delay the cell ever asked for and
 * six times the modal one, and short enough that a cell which has recovered is
 * tried again within a turn boundary's worth of work. Every fresh refusal
 * re-records the death, so a cell that stays full keeps its own entry alive;
 * only a cell that has been quiet for the whole bound is asked again.
 */
export const MODEL_CAPACITY_FRESHNESS_MS = 180_000;

const CONTEXT_WINDOW_PATTERNS = [
  /413/,
  /context[_ ]length[_ ]exceeded/i,
  /context[_ ]window/i,
  /maximum[_ ]context/i,
  /prompt[_ ]is[_ ]too[_ ]long/i,
];

export function classifyFailure(errText: unknown): FailureClassification {
  const text = String(errText ?? "").toLowerCase();
  if (!text.trim()) return { class: "none", status: null };
  // WAF text is its own class, not `none`: the walk is consulted for a
  // repeated block and must answer in WAF vocabulary (a per-request refusal,
  // never a credential diagnosis).
  if (isWafBlockError(text)) {
    return { class: "waf", status: httpStatusOf(text) };
  }
  const status = httpStatusOf(text);
  // Precedence: payload is tested BEFORE key, so a size error that also carries
  // a 4xx status the key predicate claims (a `403 context_length_exceeded` body
  // reads as forbidden to `isKeyRotationError`) is classified payload and the
  // ring is left untouched. The request is what is too large, so exhausting a
  // key would burn a healthy credential and hand the same oversized request to
  // the next route, which refuses it identically; the payload recovery (core's
  // emergency offload plus one in-place retry) is the only path that can shrink
  // the request. Payload must win over key for that input.
  if (CONTEXT_WINDOW_PATTERNS.some((pattern) => pattern.test(text))) {
    return { class: "payload", status };
  }
  // Capacity is tested BEFORE key for the reason payload is: the sentence can
  // arrive behind a status the key predicate claims (a gateway answers it 429,
  // 403 or 503 depending on the edge in front of it) or beside a quota idiom.
  // Exhausting a healthy key over a full cell burns the credential on a turn
  // the next route would refuse identically; the model id is what moves.
  if (isCapacityRefusal(text)) return { class: "capacity", status };
  // Transport is tested AFTER payload and capacity, both of which own their
  // recovery, and BEFORE key and shape, whose verdicts a host:port would
  // otherwise forge: the connectivity predicate is the single definition of
  // "the route never answered" (timeouts, socket and DNS idioms, an HTTP 5xx
  // from any hop). A transport failure is not a route decision, so it is a
  // class of its own: no key is exhausted, the walk rotates nothing and the
  // turn is handed no marker. The clause that makes the order load-bearing is
  // "at capacity", which the connectivity vocabulary reads as availability.
  if (classifyConnectivityFailure(text)) return { class: "transport", status };
  if (isKeyRotationError(text)) return { class: "key", status };
  if (status === 429) return { class: "none", status };
  if (status !== null && status < 500) return { class: "shape", status };
  return { class: "none", status };
}
