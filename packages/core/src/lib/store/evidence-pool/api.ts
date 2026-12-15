/**
 * Evidence pool public API: evidence ingestion and queries, conflict lookup
 * and resolution, acknowledgment formatting, evidence pruning, and the reset
 * used by tests and session reset.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { nextId } from "../../utils/id.js";
import {
  SOURCE_RELIABILITY,
  getState,
  persistState,
  trimConflicts,
  type Conflict,
  type Evidence,
  type EvidenceConfidenceType,
  type EvidenceSource,
} from "./state.js";
import { detectConflictsFor, extractClaim, normalize } from "./detection.js";

// ── Public API ──────────────────────────────────────────────────────────────

/**
 * Add evidence to the pool from a knowledge source.
 * Reliability is computed as: SOURCE_RELIABILITY[source] x confidence.
 */
export function addEvidence(
  ctx: ExtensionContext,
  claim: string,
  source: EvidenceSource,
  content: string,
  confidence = 0.7,
  confidenceType: EvidenceConfidenceType = "retrieved",
): string {
  const state = getState(ctx);

  const evidence: Evidence = {
    id: nextId("e"),
    claim: extractClaim(claim),
    normalized: normalize(claim),
    content: content.slice(0, 500),
    source,
    confidence,
    confidenceType,
    reliability: SOURCE_RELIABILITY[source] * confidence,
    project: ctx.cwd ?? "unknown",
    timestamp: Date.now(),
  };
  state.evidence.push(evidence);

  // Cleanup old evidence (>50 entries -> keep last 30)
  if (state.evidence.length > 50) {
    state.evidence = state.evidence.slice(-30);
  }

  detectConflictsFor(ctx, evidence.id);

  // DetectConflictsFor pushes conflicts with no cap — apply the
  // uniform cap here too (same 20->10 semantics as detectConflicts).
  trimConflicts(state);

  persistState(state);

  return evidence.id;
}

/**
 * Get all evidence for a given context (optional filter by source).
 */
export function getEvidence(
  ctx: ExtensionContext,
  {
    source,
    project,
    minConfidence,
    maxAgeMs,
  }: { source?: EvidenceSource; project?: string; minConfidence?: number; maxAgeMs?: number } = {},
): Evidence[] {
  const state = getState(ctx);
  const currentProject = ctx.cwd ?? "unknown";
  let result = state.evidence;

  if (source) result = result.filter((e) => e.source === source);
  if (minConfidence !== undefined) result = result.filter((e) => e.confidence >= minConfidence);
  if (maxAgeMs !== undefined) result = result.filter((e) => Date.now() - e.timestamp <= maxAgeMs);

  // HaluMem (2511.03506): Cross-session isolation - project-aware filtering
  if (project !== undefined) {
    result = result.filter((e) => e.project === project);
  } else if (source === undefined) {
    // Default: prefer current project, allow legacy (project="unknown"), allow recent cross-project
    result = result.filter((e) => {
      if (!e.project || e.project === currentProject || e.project === "unknown") return true;
      // Cross-project: only if <1h old and high confidence
      const ageMs = Date.now() - e.timestamp;
      return ageMs < 3600000 && e.confidence >= 0.8;
    });
  }

  return result;
}

/**
 * Get unresolved conflicts.
 */
export function getUnresolvedConflicts(ctx: ExtensionContext): Conflict[] {
  return getState(ctx).conflicts.filter((c) => c.verdict === "unresolved");
}

/**
 * Get all conflicts.
 */
export function getAllConflicts(ctx: ExtensionContext): Conflict[] {
  return [...getState(ctx).conflicts];
}

/**
 * Resolve a conflict with a verdict.
 */
export function resolveConflict(
  ctx: ExtensionContext,
  conflictId: string,
  verdict: "resolved_for" | "resolved_against" | "uncertain",
  resolvedBy: string,
): void {
  const state = getState(ctx);
  const conflict = state.conflicts.find((c) => c.id === conflictId);
  if (!conflict) return;
  conflict.verdict = verdict;
  conflict.resolvedBy = resolvedBy;
  conflict.resolvedAt = Date.now();
  persistState(state);
}

/**
 * Generate a faithful conflict acknowledgment message for enforcement.
 * XoT Stage 2: Faithful reasoning - surfaces disagreement rather than picking sides.
 */
export function formatConflictMessage(conflict: Conflict): string {
  const forSource = conflict.for[0]?.source || "unknown";
  const againstSource = conflict.against[0]?.source || "unknown";
  const forRel = (conflict.for[0]?.reliability ?? 0).toFixed(2);
  const againstRel = (conflict.against[0]?.reliability ?? 0).toFixed(2);

  return (
    `[conflict:${conflict.classification}] Sources disagree: "${conflict.claim.slice(0, 60)}". ` +
    `${forSource} (rel ${forRel}) vs ${againstSource} (rel ${againstRel}). ` +
    `Consider acknowledging: "Sources disagree on X. Based on Y, I conclude Z."`
  );
}

/**
 * Prune evidence entries that are only referenced by resolved conflicts.
 * Cleans up the evidence pool without losing unresolved or validated data.
 */
export function pruneResolvedEvidence(ctx: ExtensionContext): number {
  const state = getState(ctx);
  const unresolvedIds = new Set(
    state.conflicts.filter((c) => c.verdict === "unresolved").map((c) => c.id),
  );
  const activeEvidenceIds = new Set<string>();
  for (const c of state.conflicts) {
    if (unresolvedIds.has(c.id)) {
      for (const e of c.for) activeEvidenceIds.add(e.id);
      for (const e of c.against) activeEvidenceIds.add(e.id);
    }
  }
  // Keep evidence in unresolved conflicts, plus the "for" side of resolved_for conflicts (validated)
  for (const c of state.conflicts) {
    if (c.verdict === "resolved_for") {
      for (const e of c.for) activeEvidenceIds.add(e.id);
    }
    if (c.verdict === "resolved_against") {
      for (const e of c.against) activeEvidenceIds.add(e.id);
    }
  }
  const before = state.evidence.length;
  state.evidence = state.evidence.filter((e) => activeEvidenceIds.has(e.id));
  const removed = before - state.evidence.length;
  persistState(state);
  return removed;
}

/**
 * Clear all evidence and conflicts (for testing or session reset).
 */
export function clearEvidence(ctx: ExtensionContext): void {
  const state = getState(ctx);
  state.evidence = [];
  state.conflicts = [];
  persistState(state);
}
