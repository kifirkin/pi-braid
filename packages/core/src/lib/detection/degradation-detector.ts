/**
 * Degradation Detector - Track performance metrics and detect degradation
 *
 * Session-scoped via ExtensionContext (in-memory). Global fallback for legacy callers.
 * File persistence is process-global (separate concern).
 */

export type {
  PerformanceMetrics,
  DegradationConfig,
  DegradationState,
} from "./degradation-state.js";
export { captureSystemMetrics } from "./degradation-state.js";
export {
  getConfig,
  updateConfig,
  recordTurnMetrics,
  recordError,
  recordToolSuccess,
  recordCommandExitNonzero,
  isDegraded,
  getDegradationReasons,
  getRecentMetrics,
  getAllMetrics,
  getMetricsSummary,
  saveMetrics,
  resetMetrics,
} from "./degradation-api.js";
export { loadMetrics } from "./degradation-load.js";
