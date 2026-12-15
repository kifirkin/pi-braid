/**
 * Evidence pool state and persistence: the on-disk/session shape, the
 * cross-session load and persist path, the shared conflicts cap, and the
 * conflict-classifier degradation counters. The module-level lazy-load and
 * sink-refusal flags live in this module only; every other part reaches the
 * state through these accessors.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getExtensionState } from "../../state/extension-state.js";
import { loadState, saveState } from "../../state/async-storage.js";
import { evidencePoolFilePath } from "../../config/braid-paths.js";
import { createLogger } from "../../core/logger.js";

const log = createLogger("evidence-pool");

// ── Cross-session persistence ────────────────────────────────────────────────

let loadedFromDisk = false;

/** Warned once per process about a refused evidence-pool store. Persistence
 *  here is best-effort by design; a refusal is loud but never thrown. */
let _warnedSinkRefusal = false;

function reportSinkRefusal(action: string, err: unknown): void {
  if (_warnedSinkRefusal) return;
  _warnedSinkRefusal = true;
  const message = err instanceof Error ? err.message : String(err);
  log.warn(`evidence pool ${action} refused (${message}); the pool is session-local`);
}

function loadFromDisk(ctx: ExtensionContext): void {
  if (loadedFromDisk) return;
  loadedFromDisk = true;
  let file: string;
  try {
    file = evidencePoolFilePath();
  } catch (err) {
    reportSinkRefusal("read", err);
    return;
  }
  loadState<EvidencePoolState>(file)
    .then((diskState) => {
      if (!diskState) return;
      const raw = getExtensionState(ctx, "evidence-pool", createEvidencePoolState);
      const state = raw as unknown as EvidencePoolState;
      // Merge: prefer in-memory evidence (current session) over disk
      // but keep unresolved conflicts from previous sessions.
      const existingIds = new Set(state.evidence.map((e) => e.id));
      for (const e of diskState.evidence) {
        if (!existingIds.has(e.id)) {
          state.evidence.push(e);
          existingIds.add(e.id);
        }
      }
      const existingConflictIds = new Set(state.conflicts.map((c) => c.id));
      for (const c of diskState.conflicts) {
        if (!existingConflictIds.has(c.id)) {
          state.conflicts.push(c);
          existingConflictIds.add(c.id);
        }
      }
      if (diskState.lastCleanup > state.lastCleanup) {
        state.lastCleanup = diskState.lastCleanup;
      }
    })
    .catch(() => {
      // File doesn't exist yet - first session, no persistence needed
    });
}

export function persistState(state: EvidencePoolState): void {
  let file: string;
  try {
    file = evidencePoolFilePath();
  } catch (err) {
    reportSinkRefusal("write", err);
    return;
  }
  saveState(file, {
    evidence: state.evidence,
    conflicts: state.conflicts,
    lastCleanup: state.lastCleanup,
  });
}

// ── Types ────────────────────────────────────────────────────────────────────

export type EvidenceSource = "memory" | "web" | "docs" | "code" | "session" | "unknown";

/** How the confidence was derived - affects reliability weighting (XoT Stage 1) */
export type EvidenceConfidenceType = "parametric" | "retrieved" | "observed";

/** XoT Stage 1: Conflict classification */
export type ConflictClassification = "direct" | "implication" | "reliability";

/**
 * Source reliability baseline scores - prior probability that source is accurate.
 * Used as multiplicative factor when computing evidence reliability.
 */
export const SOURCE_RELIABILITY: Record<EvidenceSource, number> = {
  code: 0.95, // Executed code is ground truth
  docs: 0.85, // Documentation is highly reliable
  memory: 0.7, // Memory is moderate reliability
  web: 0.6, // Web is variable quality
  session: 0.5, // Session knowledge may be outdated
  unknown: 0.4,
};

export interface Evidence {
  id: string;
  claim: string;
  normalized: string;
  content: string;
  source: EvidenceSource;
  confidence: number; // Caller-provided confidence (0-1)
  confidenceType: EvidenceConfidenceType;
  reliability: number; // Computed: SOURCE_RELIABILITY[source] x confidence
  /** Project path where this evidence was created. Used for provenance tagging (HaluMem, 2511.03506). */
  project: string;
  timestamp: number;
  turn?: number;
}

export interface Conflict {
  id: string;
  claim: string;
  for: Evidence[];
  against: Evidence[];
  verdict: "unresolved" | "resolved_for" | "resolved_against" | "uncertain";
  resolvedBy?: string;
  resolvedAt?: number;
  detectedAt: number;
  /** XoT Stage 1 result - how the conflict was classified */
  classification: ConflictClassification;
}

export interface EvidencePoolState {
  evidence: Evidence[];
  conflicts: Conflict[];
  lastCleanup: number;
  classifierStats: ConflictClassifierStats;
}

/**
 * Counters for the conflict-classifier's non-fatal failure paths. Each one is
 * a place where a failed LLM check falls back to the heuristic or skips a
 * pair; without the counters those paths are indistinguishable from a run
 * where every classification succeeded.
 */
export interface ConflictClassifierStats {
  /** classifyConflictViaCritic's classify() call threw and the heuristic took over. */
  llmFallbacks: number;
  /** One conflict in classifyConflictsWithLLM failed before classification finished. */
  reclassifyFailures: number;
  /** One candidate pair in detectSemanticConflicts failed its check. */
  semanticFailures: number;
  /** Message from the most recent recorded failure. */
  lastError: string | null;
}

// ── uniform conflicts cap ────────────────────────────────────────
//
// The conflicts array was capped ONLY inside detectConflicts() (20 -> 10);
// the detectConflictsFor (per-evidence) and detectSemanticConflicts paths
// pushed conflicts WITHOUT any cap — so conflicts (which hold Evidence
// references, keeping evicted evidence alive) grew unbounded on the most
// common path (every addEvidence call). This helper applies the SAME
// existing cap semantics after EVERY push path. Disk persistence (persist-)
// State) already mirrors the trimmed array, so disk and memory stay in step
// with the pre-existing cap semantics — no new persistence layer.

const CONFLICTS_CAP = 20;
const CONFLICTS_KEEP = 10;

export function trimConflicts(state: EvidencePoolState): void {
  if (state.conflicts.length > CONFLICTS_CAP) {
    state.conflicts = state.conflicts.slice(-CONFLICTS_KEEP);
  }
}

// ── State factory ────────────────────────────────────────────────────────────

function createEvidencePoolState(): EvidencePoolState {
  return {
    evidence: [],
    conflicts: [],
    lastCleanup: Date.now(),
    classifierStats: {
      llmFallbacks: 0,
      reclassifyFailures: 0,
      semanticFailures: 0,
      lastError: null,
    },
  };
}

export function getState(ctx: ExtensionContext): EvidencePoolState {
  loadFromDisk(ctx);
  return getExtensionState(ctx, "evidence-pool", createEvidencePoolState);
}

export function recordClassifierFailure(
  state: EvidencePoolState,
  kind: "llmFallbacks" | "reclassifyFailures" | "semanticFailures",
  error: unknown,
  context: string,
): void {
  const message = error instanceof Error ? error.message : String(error);
  state.classifierStats[kind]++;
  state.classifierStats.lastError = message;
  log.warn(`[conflict-classifier] ${context}: ${message}`);
}

/**
 * Classifier degradation counters for this session. These are what make a
 * dark classifier tier distinguishable from a quiet one.
 */
export function getConflictClassifierStats(ctx: ExtensionContext): ConflictClassifierStats {
  return { ...getState(ctx).classifierStats };
}
