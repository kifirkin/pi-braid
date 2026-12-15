/**
 * Braid settings folder facade: re-exports the public surface of the split
 * settings reader modules from one path.
 */

export type {
  AutoCompactSettings,
  ContextEmergencyOffloadSettings,
  ToolResultSizeCapSettings,
  ImageAgeSettings,
  StaleToolResultOffloadSettings,
} from "./types.js";

export {
  areCognitiveNudgesDisabled,
  getRawNudgeConfigOverrides,
  OVER_CORRECTION_GATE_DEFAULTS,
  resolveOverCorrectionGate,
  getOverCorrectionGateConfig,
  CLOSE_GATE_WELL_FORMEDNESS_DEFAULTS,
  resolveCloseGateWellFormedness,
  getCloseGateWellFormedness,
  getMemoryWriteGateConfig,
  resolveMemoryWriteGateConfig,
  resolveReservedProvenance,
  getMemoryReservedProvenance,
  DEFAULT_TIME_ZONE,
  getOwnerTimeZone,
} from "./core-settings.js";

export type {
  OverCorrectionGateMode,
  OverCorrectionGateConfig,
  CloseGateWellFormednessMode,
  CloseGateWellFormednessConfig,
  ReservedProvenanceConfig,
} from "./core-settings.js";

export {
  SKILLS_RANKING_DEFAULT,
  resolveSkillsRankingMode,
  getSkillsRankingMode,
  SKILLS_INFORM_DEFAULT,
  resolveSkillsInformMode,
  getSkillsInformMode,
  CODEMODE_COMPACT_DEFAULT,
  resolveCodemodeCompact,
  getCodemodeCompactEnabled,
  getCatalogFirstSentence,
  getToolsGuidanceCompact,
} from "./skills-prompt-settings.js";

export type { SkillsRankingMode, SkillsInformMode } from "./skills-prompt-settings.js";

export {
  STALE_TOOL_RESULT_OFFLOAD_DEFAULTS,
  resolveStaleToolResultOffloadConfig,
  getStaleToolResultOffloadConfig,
  CONTEXT_EMERGENCY_OFFLOAD_DEFAULTS,
  resolveContextEmergencyOffloadConfig,
  getContextEmergencyOffloadConfig,
} from "./context-offload-settings.js";

export type {
  ResolvedStaleToolResultOffloadConfig,
  ResolvedContextEmergencyOffloadConfig,
} from "./context-offload-settings.js";

export {
  TOOL_RESULT_SIZE_CAP_DEFAULTS,
  resolveToolResultSizeCapConfig,
  getToolResultSizeCapConfig,
  IMAGE_AGE_DEFAULTS,
  resolveImageAgeConfig,
  getImageAgeConfig,
  AUTO_COMPACT_DEFAULTS,
  resolveAutoCompactConfig,
  getAutoCompactConfig,
} from "./context-lifecycle-settings.js";

export type {
  ResolvedToolResultSizeCapConfig,
  ResolvedImageAgeConfig,
  ResolvedAutoCompactConfig,
} from "./context-lifecycle-settings.js";

export {
  MAX_WAKE_ATTEMPTS_DEFAULT,
  MAX_WAKE_ATTEMPTS_MAX,
  resolveMaxWakeAttempts,
  getMaxWakeAttempts,
  TERMINAL_BREAKER_DEFAULT_THRESHOLD,
  TERMINAL_BREAKER_THRESHOLD_MAX,
  resolveTerminalBreaker,
  getTerminalBreakerConfig,
  ROUTE_BREAKER_DEFAULT_THRESHOLD,
  ROUTE_BREAKER_THRESHOLD_MAX,
  ROUTE_BREAKER_DEFAULT_FLOOR_MS,
  ROUTE_BREAKER_FLOOR_MIN_MS,
  ROUTE_BREAKER_FLOOR_MAX_MS,
  resolveRouteBreaker,
  getRouteBreakerConfig,
  WAKE_DELIVERY_ALERT_DEFAULT,
  WAKE_ALERT_OUTCOME_TIMEOUTS_MAX,
  resolveWakeDeliveryAlertConfig,
  getWakeDeliveryAlertConfig,
  WAKE_RETRY_HOLD_MAX_MS,
  resolveWakeRetryHoldMs,
  getWakeRetryHoldMs,
} from "./wake-settings.js";

export type {
  TerminalBreakerConfig,
  RouteBreakerConfig,
  WakeDeliveryAlertConfig,
} from "./wake-settings.js";

export {
  resolveContextLimitTokens,
  getResolvedContextWindow,
  getConfiguredContextLimitTokens,
  applyConfiguredContextWindow,
} from "./context-window-settings.js";

export type {
  ConfiguredWindowWrite,
  ConfiguredWindowApplyResult,
} from "./context-window-settings.js";

export {
  MIN_COMPACTION_RESERVE_TOKENS,
  resolveCompactionReserveTokens,
  getConfiguredCompactionReserveTokens,
  applyCompactionReserveTokens,
} from "./compaction-reserve-settings.js";

export type {
  CompactionReserveDerivation,
  CompactionReserveApplyResult,
} from "./compaction-reserve-settings.js";
