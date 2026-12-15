/**
 * Key-ring lifecycle for the pi-braid providers extension.
 *
 * Split out of index.ts so the handler logic is unit-testable without loading
 * pi-ai at runtime (pi-ai ships ESM-only with an `import`-only exports map, so
 * a compiled CJS test module can't import index.ts, which imports pi-ai at the
 * top level). This module only depends on the model catalogs (pure data) and
 * key-ring.ts (node:fs only) — no pi-ai imports, so it loads under plain CJS.
 *
 * The race this module fixes: pre-fix code tracked the "current" provider in a
 * module-global `lastRequestProvider` inside before_provider_request, and read
 * it in after_provider_response / message_end to pick a key ring. With two
 * turns in flight the global is last-writer-wins:
 *
 *   before(agent-zero) -> before(second provider) -> after/message_end(agent-zero error)
 *
 * rotates the SECOND provider's ring instead of the agent-zero ring the event
 * belongs to. Every function here resolves the ring from ITS OWN event
 * payload instead.
 *
 * Ring inventory: the package registers the agent-zero gateway provider plus — when
 * the userland catalog exists — the venice-direct route (venice-direct.ts),
 * whose ring joins through the registerRoute() seam. That seam is also used
 * by the test suite to pin per-event attribution and the interleaved-turn
 * race against a second ring. The route-order rotation engine (below) walks
 * the registered routes in table order for two failure classes: a ring death
 * whose ring reports zero usable keys, and a request a route refused (HTTP 4xx)
 * without any key being at fault.
 *
 * The implementation lives in the sibling `ring-lifecycle-*.ts` modules; this
 * file stays the stable entry point re-exporting the module's public surface.
 */

export {
  SELF_HEAL_RETRY_MARKER,
  WAF_RETRY_MARKER,
  SHAPE_RETRY_MARKER,
  shapeRetryMarker,
  CAPACITY_RETRY_MARKER,
  capacityRetryMarker,
  UNAVAILABLE_RETRY_MARKER,
  canReclassifyForTurnRetry,
  sanitizeWafError,
} from "./ring-lifecycle-markers";

export {
  resolveFallbackConfig,
  resolveLastResortMap,
  resolveRoutesConfig,
} from "./ring-lifecycle-config";
export type {
  FallbackConfig,
  RouteProbe,
  RouteConfig,
  RoutesConfig,
} from "./ring-lifecycle-config";

export {
  DEFAULT_PROBE_FRESHNESS_MS,
  resolveProbeFreshnessMs,
  resolveModelFallback,
  readProvidersSettingsFromSettings,
  emitProvidersSettingsDiagnostics,
} from "./ring-lifecycle-settings";
export type {
  RouteProbeVerdict,
  ProvidersSettings,
} from "./ring-lifecycle-settings";

export { createEngageScaffold } from "./ring-lifecycle-scaffold";
export type {
  EngageScaffold,
  EngageEpisode,
  EngageOutcome,
} from "./ring-lifecycle-scaffold";

export {
  isWafBlockError,
  isCapacityRefusal,
  isBackendUnavailable,
  isKeyRotationError,
} from "./ring-lifecycle-predicates";

export {
  SHAPE_DEATH_CLASS,
  MODEL_CAPACITY_DEATH_CLASS,
  MODEL_CAPACITY_FRESHNESS_MS,
  classifyFailure,
} from "./ring-lifecycle-classify";
export type {
  FailureClass,
  FailureClassification,
} from "./ring-lifecycle-classify";

export {
  ROTATION_WHISPER_TYPE,
  ROTATION_RETRY_MARKER,
  FAILBACK_PROBE_INTERVAL_MS,
  FAILBACK_PROBE_TIMEOUT_MS,
  WAF_REPEAT_BLOCK,
  WAF_REPEAT_RETRY_MARKER,
} from "./ring-lifecycle-rotation-shared";
export type {
  FailBackOutcome,
  RotationEngageDeps,
  RotationProbeDeps,
  RotationEngine,
  RouteDeathVerdict,
  WalkDeathRecord,
  WalkRotationRecord,
} from "./ring-lifecycle-rotation-shared";

export { createRotationEngine } from "./ring-lifecycle-rotation-engine";

export {
  TRANSIENT_EXHAUSTION_API_KEY,
  resolveKeyRingAuth,
} from "./ring-lifecycle-auth";
export type { KeyRingAuthRing } from "./ring-lifecycle-auth";

export {
  AGENT_ZERO_ID,
  BRAID_AUTO_ID,
  AGENT_ZERO_KEY_PREFIX,
  veniceKeyRing,
  registerRoute,
  clearRouteRegistry,
  installDefaultGatewayRoute,
  createRouteRing,
  registerCatalogRoute,
  resolveRingForModelId,
  resolveRingForMessage,
  routeUsable,
  getKeyRingStatusForTest,
  listRouteIdsForTest,
  getRouteRegistrationForTest,
  getActiveKeyForTest,
} from "./ring-lifecycle-registry";
export type {
  ProviderId,
  RouteRegistration,
  RouteUsableDeps,
} from "./ring-lifecycle-registry";

export {
  neutralizeEdgeTriggerInPayload,
  handleBeforeProviderRequest,
  handleAfterProviderResponse,
} from "./ring-lifecycle-request";

export { handleMessageEnd } from "./ring-lifecycle-message-end";
export type { MessageEndHooks } from "./ring-lifecycle-message-end";

export {
  reportKeyRingFailure,
  reportKeyRingSuccess,
  createKeyRingFeedbackHandler,
  KEY_RING_FEEDBACK_KEY,
  publishKeyRingFeedback,
} from "./ring-lifecycle-feedback";
