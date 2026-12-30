/**
 * Compatibility loader for the pure session feedback miner.
 *
 * The implementation lives in src/lib/harness/owner-feedback-miner.ts. At
 * runtime the built dist module is preferred; a source checkout before a build
 * falls back to Node's native TypeScript type stripping.
 */
let mod;
try {
  mod = await import("../../dist/lib/harness/owner-feedback-miner.js");
} catch {
  mod = await import("../../src/lib/harness/owner-feedback-miner.ts");
}

export const {
  FEEDBACK_CANDIDATE_KIND,
  FEEDBACK_CANDIDATE_SCHEMA,
  MAX_CANDIDATES_PER_SESSION,
  normalizeSpaces,
  redactSecrets,
  truncateQuote,
  extractUserMessageText,
  isWhisperEnvelope,
  isWorkerBriefText,
  cleanCandidateText,
  hasCorrectionMarker,
  countTokens,
  isPureAcknowledgement,
  normalizeForCluster,
  clusterTokens,
  clusterSignature,
  isOwnerCorrectionCandidate,
  extractCandidates,
  mineOwnerFeedbackFromCandidates,
  mineOwnerFeedback,
  toCandidateRecord,
  dedupeCandidateRecords,
  isMinerDue,
  planIncrementalRead,
  mergeSessionCandidates,
} = mod;
