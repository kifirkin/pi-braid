/**
 * Provider outage watch — out-of-loop connectivity health for the registered
 * routes, the connectivity circuit breaker, and stalled-call visibility.
 *
 * Failure mode this module exists for: a single route's transport path dies
 * (a gateway/tunnel storm or hung requests). pi-core's turn-level retry then
 * re-sends the same request, each attempt hangs for the provider's idle
 * window and fails, and the whole retry budget is spent while nothing tells
 * the owner. The agent loop is held for the duration, so an in-loop watchdog
 * whisper cannot be the notifier; this watcher runs on its own timer and
 * pushes through the Telegram channel's outbound path (the process-global
 * slot the telegram package publishes, same seam pattern as the watchdog
 * tunnel hub and the key-ring feedback handler).
 *
 * Three mechanisms, one state machine:
 *
 *   1. Classification. A failure is connectivity-class when it reports a
 *      transport-level problem (timeouts, socket/DNS idioms, HTTP 5xx from
 *      any hop) and is NOT an outcome another subsystem already owns:
 *      key-style quota/auth/403 (the key ring rotates those), a spent
 *      allowance, a rate limit (429), an edge/WAF page, a payload/context
 *      window rejection, a request-shape refusal that names no transport
 *      idiom, or an abort. Throttle and quota classes keep their existing
 *      behavior; the breaker never touches them.
 *
 *   2. Breaker. K consecutive connectivity failures inside a T-minute window
 *      open the breaker for that route. While open, the provider dispatch
 *      this package registers is wrapped so stream/streamSimple throw an
 *      actionable terminal message instead of re-sending into the outage:
 *      the message names the route, the failure count and first-failure
 *      time, the next probe time, and the owner-alert status. The wording is
 *      deliberately outside pi-core's retryable-provider-error vocabulary,
 *      so pi-core stops retrying the turn instead of running all of its
 *      attempts into the outage. After a cooldown the gate admits ONE call
 *      (half-open); its success closes the breaker, its failure re-arms the
 *      cooldown. A failure class the breaker does not count (a quota death,
 *      a payload rejection) leaves it exactly as it was.
 *
 *   3. Watch and recovery. While a breaker is open the module runs a cheap,
 *      bounded probe of the route's own base URL (one attempt, short
 *      timeout, any answer below 500 counts as reachable) and closes the
 *      breaker on the first success, so nothing needs a manual restart. The
 *      probe cadence and the half-open cooldown are the same interval, so a
 *      recovered route is admitted to a real request within one interval
 *      even when it carries no probe target.
 *
 * Notifications: one transition message per episode (down, up), plus one
 * stall line per session per failing episode. Each transition claims a
 * machine-global floor record first (the same HOME-based state directory the
 * route store uses), so a fleet of pi processes sharing the host produces
 * ONE owner message per transition instead of one per process. A failed send
 * releases the claim so another process or a later episode can deliver.
 *
 * Stall visibility: a tracked session whose LLM attempts have been failing
 * without a success for longer than the stall window produces one log line
 * (through the providers notify sink) and, when a channel is published, one
 * Telegram line. The failure span is keyed by the session's own file path.
 *
 * Placement: this module is mechanism. It names no provider id, no model id,
 * no vendor error string and no host; routes and their probe URLs are handed
 * in by the registration loop, and every threshold is data with a default.
 * It writes one file, the notify floor record (dedupe only), and nothing
 * else. It never writes route state, never touches the key ring, and never
 * retries on its own beyond the one bounded probe.
 *
 * The implementation lives in the sibling `outage-watch/*.ts` modules; this
 * file is the entry point re-exporting the module's public surface.
 *
 * @module
 */

export {
  PROVIDER_OUTAGE_NOTIFY_KEY,
  DEFAULT_OUTAGE_CONFIG,
  defaultOutageSettingsPath,
  defaultOutageClaimPath,
  resolveOutageConfig,
  loadOutageConfig,
  readOutageNotifySender,
} from "./outage-watch/config";
export type {
  ProviderOutageNotifySender,
  OutageConfig,
  OutageRouteTarget,
} from "./outage-watch/config";

export { classifyConnectivityFailure } from "./outage-watch/classify";

export {
  formatOutageClock,
  renderBlockedText,
  renderOwnerDownText,
  renderOwnerUpText,
  renderStallText,
  sessionLabel,
} from "./outage-watch/render";
export type {
  NotifyOutcome,
  DownFacts,
  StallFacts,
} from "./outage-watch/render";

export { claimNotify, releaseNotifyClaim } from "./outage-watch/claims";

export { httpReachable } from "./outage-watch/probe";

export { withBreakerStreams, withBreakerApi } from "./outage-watch/guard";
export type { ProviderCallGuard } from "./outage-watch/guard";

export type {
  OutageWatchDeps,
  ProviderOutageWatch,
} from "./outage-watch/types";

export { createOutageWatch } from "./outage-watch/watch";
