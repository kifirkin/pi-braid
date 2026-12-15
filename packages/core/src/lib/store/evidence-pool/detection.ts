/**
 * Evidence pool conflict detection and classification: token normalization,
 * the sync heuristic classifier, the triple-critic LLM classification and
 * semantic re-detection, and the pair scans that build Conflict records.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { STOP_WORDS, CRITICS } from "../../ai/critic-registry.js";
import { classify } from "../../ai/text-classifier.js";
import { nextId } from "../../utils/id.js";
import {
  getState,
  persistState,
  recordClassifierFailure,
  trimConflicts,
  type Conflict,
  type ConflictClassification,
  type Evidence,
} from "./state.js";

// ── Normalization helpers (uses shared STOP_WORDS from critic-registry) ─

/** Normalize claim for comparison: lowercase, remove stopwords, sort words */
export function normalize(text: string): string {
  const tokens = text
    .toLowerCase()
    .split(/\W+/)
    .filter((t) => t.length > 2 && !STOP_WORDS.has(t));
  return tokens.sort().join(" ");
}

/** Token overlap ratio between two texts. Exported for conflict-qa reuse. */
export function tokenOverlap(a: string, b: string): number {
  const tokensA = new Set(normalize(a).split(" "));
  const tokensB = new Set(normalize(b).split(" "));
  if (tokensA.size === 0 || tokensB.size === 0) return 0;
  let overlap = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) overlap++;
  }
  return overlap / Math.max(tokensA.size, tokensB.size);
}

/** Extract the core claim from text (first sentence, stripped) */
export function extractClaim(text: string, maxLen = 80): string {
  const first = text.split(/[.!?\n]/)[0].trim();
  return first.length > maxLen ? first.slice(0, maxLen) + "..." : first;
}

// ── XoT Stage 1: Conflict Classification (triple-critic) ──────────────────────

/**
 * Classify a conflict using triple-critic LLM classification.
 * XoT Stage 1: Evidence Explanation.
 *
 * Three-tier fallback:
 *   Tier 1: evidenceConflictFallback (token overlap)
 *   Tier 2: utility model (if configured)
 *   Tier 3: session model (always available)
 */

/**
 * Classify a conflict using source reliability and claim overlap.
 * Kept for backward compatibility (sync callers).
 *
 * @deprecated Prefer classifyConflictViaCritic for async contexts with ExtensionContext.
 */
export function classifyConflict(
  forEvidence: Evidence[],
  againstEvidence: Evidence[],
): ConflictClassification {
  const forText = forEvidence.map((e) => e.normalized).join(" ");
  const againstText = againstEvidence.map((e) => e.normalized).join(" ");
  const overlap = tokenOverlap(forText, againstText);

  // Direct: High overlap between the claims (same topic being contradicted)
  if (overlap > 0.5) return "direct";

  // Reliability: Source reliability difference > 0.2
  const forReliability = forEvidence[0]?.reliability ?? 0.5;
  const againstReliability = againstEvidence[0]?.reliability ?? 0.5;
  if (Math.abs(forReliability - againstReliability) > 0.2) return "reliability";

  // Default: implication-based (one claim may logically contradict another)
  return "implication";
}

/**
 * Classify a conflict using the triple-critic LLM system.
 *
 * The async replacement for classifyConflict(). Uses classify() with
 * CRITICS.evidenceConflict to determine if two pieces of evidence
 * directly contradict each other. When the LLM says "yes", returns
 * "direct". When the LLM says "no" or is unavailable, falls back to
 * the heuristic classifyConflict() result.
 *
 * This is the function that the deprecated classifyConflict() JSDoc
 * tells callers to use -- it was referenced in a comment but never
 * implemented.
 */
export async function classifyConflictViaCritic(
  forEvidence: Evidence[],
  againstEvidence: Evidence[],
  ctx: ExtensionContext,
): Promise<ConflictClassification> {
  const evidenceA = forEvidence.map((e) => e.claim).join("; ");
  const evidenceB = againstEvidence.map((e) => e.claim).join("; ");

  try {
    const result = await classify(
      ctx,
      CRITICS.evidenceConflict.criteria,
      { evidenceA, evidenceB },
      {
        timeoutMs: 60_000,
        label: CRITICS.evidenceConflict.label,
        tierPolicy: "always-llm",
        modelPreference: "quality",
      },
    );

    if (result.label === "yes") return "direct";
  } catch (e) {
    // LLM failure -- fall through to heuristic, but leave a countable trace.
    recordClassifierFailure(getState(ctx), "llmFallbacks", e, "classify() threw; using heuristic");
  }

  return classifyConflict(forEvidence, againstEvidence);
}

/**
 * Re-classify all unresolved conflicts using the triple-critic LLM system.
 * Runs in the background -- does not block the caller. Conflicts where the
 * LLM detects a direct contradiction get upgraded from "implication" to
 * "direct".
 */
export async function classifyConflictsWithLLM(
  ctx: ExtensionContext,
  conflicts: Conflict[],
): Promise<void> {
  for (const conflict of conflicts) {
    if (conflict.verdict !== "unresolved") continue;
    if (conflict.classification === "direct") continue; // already classified

    try {
      const llmResult = await classifyConflictViaCritic(conflict.for, conflict.against, ctx);
      if (llmResult === "direct") {
        conflict.classification = llmResult;
      }
    } catch (e) {
      // Per-conflict errors are non-fatal, but they must not be silent: this
      // conflict was never re-classified.
      recordClassifierFailure(
        getState(ctx),
        "reclassifyFailures",
        e,
        `re-classification failed for conflict ${conflict.id}`,
      );
    }
  }
}

/**
 * Detect semantically similar evidence pairs missed by the heuristic
 * token-overlap pre-filter (< 0.3). Uses classify() with CRITICS.evidenceConflict
 * to check if evidence about the same topic (but different wording) contradicts.
 *
 * Limited to MAX_SEMANTIC_CHECKS_PER_TURN (10) per call. Only checks pairs with
 * overlap between SEMANTIC_OVERLAP_MIN (0.1) and SEMANTIC_OVERLAP_MAX (0.3) --
 * pairs below 0.1 are considered truly unrelated.
 *
 * Returns newly detected conflicts.
 */
export async function detectSemanticConflicts(
  ctx: ExtensionContext,
  limit = MAX_SEMANTIC_CHECKS_PER_TURN,
): Promise<Conflict[]> {
  const state = getState(ctx);
  const evidence = state.evidence;
  const newConflicts: Conflict[] = [];

  // Collect candidate pairs with overlap in the semantic gap zone
  const candidates: Array<{ a: Evidence; b: Evidence; overlap: number }> = [];
  for (let i = 0; i < evidence.length; i++) {
    for (let j = i + 1; j < evidence.length; j++) {
      const a = evidence[i];
      const b = evidence[j];

      if (a.source === b.source) continue;

      const overlap = tokenOverlap(a.normalized, b.normalized);
      if (overlap < SEMANTIC_OVERLAP_MIN || overlap >= SEMANTIC_OVERLAP_MAX) continue;

      const reliabilityDiff = Math.abs(a.reliability - b.reliability);
      if (reliabilityDiff < 0.02) continue;

      const existing = state.conflicts.find(
        (c) =>
          c.for.some((e) => e.id === a.id || e.id === b.id) ||
          c.against.some((e) => e.id === a.id || e.id === b.id),
      );
      if (existing) continue;

      candidates.push({ a, b, overlap });
    }
  }

  // Sort by overlap descending -- most likely related first
  candidates.sort((a, b) => b.overlap - a.overlap);

  const toCheck = candidates.slice(0, limit);

  for (const { a, b } of toCheck) {
    try {
      const evidenceA = a.claim;
      const evidenceB = b.claim;

      const result = await classify(
        ctx,
        CRITICS.evidenceConflict.criteria,
        { evidenceA, evidenceB },
        {
          timeoutMs: 60_000,
          label: `semantic-${CRITICS.evidenceConflict.label}`,
          tierPolicy: "always-llm",
          modelPreference: "quality",
        },
      );

      if (result.label !== "yes") continue;

      // LLM confirmed these semantically similar claims contradict
      const forEvidence = a.reliability > b.reliability ? [a] : [b];
      const againstEvidence = a.reliability > b.reliability ? [b] : [a];

      const conflict: Conflict = {
        id: nextId("c"),
        claim: `${a.claim.slice(0, 40)}... vs ${b.claim.slice(0, 40)}...`,
        for: forEvidence,
        against: againstEvidence,
        verdict: "unresolved",
        detectedAt: Date.now(),
        classification: "direct",
      };
      state.conflicts.push(conflict);
      newConflicts.push(conflict);
    } catch (e) {
      // Per-pair errors are non-fatal, but they must not be silent.
      recordClassifierFailure(state, "semanticFailures", e, "semantic pair check failed");
    }
  }

  // Semantic path previously pushed without any cap.
  trimConflicts(state);

  return newConflicts;
}

/**
 * Detect conflicts among all evidence in the pool.
 * Uses triple-critic LLM classification (XoT Stage 1) with heuristic token-overlap
 * as a cheap pre-filter to avoid O(N^2) LLM calls for unrelated evidence pairs.
 *
 * Returns newly detected conflicts.
 */
export function detectConflicts(ctx: ExtensionContext): Conflict[] {
  const state = getState(ctx);
  const evidence = state.evidence;
  const newConflicts: Conflict[] = [];

  for (let i = 0; i < evidence.length; i++) {
    for (let j = i + 1; j < evidence.length; j++) {
      const a = evidence[i];
      const b = evidence[j];

      if (a.source === b.source) continue;

      // Cheap pre-filter: token overlap must be substantial
      const overlap = tokenOverlap(a.normalized, b.normalized);
      if (overlap < 0.3) continue;

      const reliabilityDiff = Math.abs(a.reliability - b.reliability);
      if (reliabilityDiff < 0.02) continue;

      const existing = state.conflicts.find(
        (c) =>
          c.for.some((e) => e.id === a.id || e.id === b.id) ||
          c.against.some((e) => e.id === a.id || e.id === b.id),
      );
      if (existing) continue;

      // Higher reliability goes in "for"
      const forEvidence = a.reliability > b.reliability ? [a] : [b];
      const againstEvidence = a.reliability > b.reliability ? [b] : [a];

      const conflict: Conflict = {
        id: nextId("c"),
        claim:
          overlap >= 0.5 ? a.claim : `${a.claim.slice(0, 40)}... vs ${b.claim.slice(0, 40)}...`,
        for: forEvidence,
        against: againstEvidence,
        verdict: "unresolved",
        detectedAt: Date.now(),
        classification: classifyConflict(forEvidence, againstEvidence),
      };
      state.conflicts.push(conflict);
      newConflicts.push(conflict);
    }
  }

  trimConflicts(state);

  persistState(state);

  return newConflicts;
}

/**
 * Maximum semantic conflict checks per turn. Prevents O(N^2) LLM cost when
 * the evidence pool is large. Only the most promising pairs (highest overlap)
 * are checked in each call.
 */
const MAX_SEMANTIC_CHECKS_PER_TURN = 10;

/**
 * Minimum token overlap for semantic conflict detection. Evidence pairs with
 * overlap below this threshold are considered unrelated and skipped.
 */
const SEMANTIC_OVERLAP_MIN = 0.1;

/**
 * Maximum token overlap for semantic conflict detection. Pairs above this
 * threshold are already caught by the heuristic detectConflicts().
 */
const SEMANTIC_OVERLAP_MAX = 0.3;

/** Detect conflicts for a single new evidence entry */
export function detectConflictsFor(ctx: ExtensionContext, evidenceId: string): Conflict[] {
  const state = getState(ctx);
  const newEvidence = state.evidence.find((e) => e.id === evidenceId);
  if (!newEvidence) return [];

  const newConflicts: Conflict[] = [];
  for (const existing of state.evidence) {
    if (existing.id === evidenceId) continue;
    if (existing.source === newEvidence.source) continue;

    const overlap = tokenOverlap(newEvidence.normalized, existing.normalized);
    if (overlap < 0.3) continue;

    const reliabilityDiff = Math.abs(newEvidence.reliability - existing.reliability);
    if (reliabilityDiff < 0.02) continue;

    const existingConflict = state.conflicts.find(
      (c) =>
        c.for.some((e) => e.id === evidenceId || e.id === existing.id) ||
        c.against.some((e) => e.id === evidenceId || e.id === existing.id),
    );
    if (existingConflict) continue;

    const forEvidence = newEvidence.reliability > existing.reliability ? [newEvidence] : [existing];
    const againstEvidence =
      newEvidence.reliability > existing.reliability ? [existing] : [newEvidence];

    const conflict: Conflict = {
      id: nextId("c"),
      claim:
        overlap >= 0.5
          ? newEvidence.claim
          : `${newEvidence.claim.slice(0, 40)}... vs ${existing.claim.slice(0, 40)}...`,
      for: forEvidence,
      against: againstEvidence,
      verdict: "unresolved",
      detectedAt: Date.now(),
      classification: classifyConflict(forEvidence, againstEvidence),
    };
    state.conflicts.push(conflict);
    newConflicts.push(conflict);
  }

  return newConflicts;
}
