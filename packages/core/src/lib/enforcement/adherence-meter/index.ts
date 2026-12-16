/**
 * Public surface of the adherence meter, re-exported from its parts:
 * thresholds and paths, entry reading and aggregation, escalation planning and
 * the owner report. Module-private session metadata helpers stay out of this
 * surface.
 */

export {
  ADHERENCE_ESCALATION_BUDGET_PER_SESSION,
  ADHERENCE_ESCALATION_MILESTONES,
  ADHERENCE_REPEAT_THRESHOLD_K,
  ADHERENCE_REPORT_SCHEMA,
  ADHERENCE_ROLLING_K,
  ADHERENCE_SCAN_MAX_TOTAL_BYTES,
  adherenceDir,
  adherenceReportPath,
} from "./constants.js";
export {
  activeBranchEntries,
  aggregateRuleAdherence,
  listSiblingSessionFiles,
  readSessionEntriesFromFile,
  stripWhisperEnvelope,
} from "./reading.js";
export type { RuleAdherence } from "./reading.js";
export {
  ADHERENCE_DIGEST_WINDOW_MS,
  commitDigest,
  createEscalationState,
  markEscalated,
  planDigest,
  planEscalation,
  recordEscalation,
  ruleHolds,
} from "./escalation.js";
export type {
  AdherenceEscalationState,
  DigestPlan,
  DigestPlanReason,
  EscalationPlan,
  EscalationPlanReason,
  PendingEscalation,
} from "./escalation.js";
export { buildAdherenceReport, writeAdherenceReport } from "./report.js";
export type {
  AdherenceHistoryEntry,
  AdherenceReport,
  AdherenceReportDeps,
  AdherenceRuleReport,
  AdherenceSessionInput,
  AdherenceWriteResult,
} from "./report.js";
