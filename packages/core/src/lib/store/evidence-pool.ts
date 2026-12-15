/**
 * Evidence Pool - Tracks knowledge from multiple sources with conflict detection.
 * Uses the triple-critic LLM classification system for evidence conflict
 * detection with three-tier fallback (heuristic -> utility -> session).
 *
 * XoT (Cross-observational Thinking) two-stage decomposition:
 *   Stage 1 - Evidence Explanation: classify conflicts via classify() + CRITICS.evidenceConflict
 *   Stage 2 - Faithful Reasoning: acknowledgment generation (formatConflictMessage)
 *
 * Flow:
 * 1. memory (recall_search), web search, docs reading, code execution -> addEvidence()
 * 2. tool_result -> addEvidence() (calibration tracking)
 * 3. message_end -> detectConflicts() (heuristic O(N^2) pre-filter) ->
 *    classifyConflictsWithLLM() (async triple-critic LLM re-classification)
 * 4. conflict-qa -> Stage 2: question generation + enforcement whisper
 *
 * Conflict detection is a two-phase process:
 *   Phase 1 (sync): O(N^2) token-overlap heuristic pre-filter + classifyConflict()
 *   Phase 2 (async): classifyConflictViaCritic() with classify() + CRITICS.evidenceConflict
 *     upgrades "implication" conflicts to "direct" when LLM detects a real contradiction.
 *
 * Replaces the previous implementation that maintained a local STOP_WORDS
 * copy (80+ words) and used raw token-overlap thresholds for conflict detection.
 * The stop-word list is now shared via import from critic-registry.ts, and
 * conflict classification uses the triple-critic system.
 */

export type {
  Conflict,
  ConflictClassification,
  ConflictClassifierStats,
  Evidence,
  EvidenceConfidenceType,
  EvidencePoolState,
  EvidenceSource,
} from "./evidence-pool/state.js";
export { getConflictClassifierStats } from "./evidence-pool/state.js";
export {
  classifyConflict,
  classifyConflictViaCritic,
  classifyConflictsWithLLM,
  detectConflicts,
  detectSemanticConflicts,
  tokenOverlap,
} from "./evidence-pool/detection.js";
export {
  addEvidence,
  clearEvidence,
  formatConflictMessage,
  getAllConflicts,
  getEvidence,
  getUnresolvedConflicts,
  pruneResolvedEvidence,
  resolveConflict,
} from "./evidence-pool/api.js";
