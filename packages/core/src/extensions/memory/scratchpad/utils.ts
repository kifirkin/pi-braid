/**
 * Shared scratchpad utilities.
 *
 * Both index.ts and handlers.ts import from here (this module breaks their
 * import cycle). index.ts also re-exports these names for backward
 * compatibility with any existing importers.
 */

import { nextId } from "../../../lib/utils/id.js";
import { createLogger } from "../../../lib/core/logger.js";
import { saveScratchpadToDisk } from "./persistence.js";
import type { TaskScratchpad } from "./types.js";

const log = createLogger("scratchpad-flush");

export const RECYCLE = {
  MAX_PLAN: 20,
  MAX_DONE: 50,
  MAX_DECISIONS: 30,
  MAX_HYPOTHESES: 20,
  MAX_NOTES: 30,
  MAX_LEARNINGS: 50,
  MAX_CONSTRAINTS: 20,
  MAX_TASKS: 50,
  GOAL_HISTORY: 3,
} as const;

export type RecycleStats = {
  pruned_plan: number;
  pruned_done: number;
  pruned_decisions: number;
  pruned_hypotheses: number;
  pruned_notes: number;
  pruned_learnings: number;
  pruned_constraints: number;
  archived_goal: string | null;
  total_pruned: number;
};

export function scratchpadClean(pad: TaskScratchpad): RecycleStats {
  const stats: RecycleStats = {
    pruned_plan: 0,
    pruned_done: 0,
    pruned_decisions: 0,
    pruned_hypotheses: 0,
    pruned_notes: 0,
    pruned_learnings: 0,
    pruned_constraints: 0,
    archived_goal: null,
    total_pruned: 0,
  };

  if (pad.plan.length > RECYCLE.MAX_PLAN) {
    stats.pruned_plan = pad.plan.length - RECYCLE.MAX_PLAN;
    pad.plan = pad.plan.slice(-RECYCLE.MAX_PLAN);
  }
  if (pad.done.length > RECYCLE.MAX_DONE) {
    stats.pruned_done = pad.done.length - RECYCLE.MAX_DONE;
    pad.done = pad.done.slice(-RECYCLE.MAX_DONE);
  }
  if (pad.decisions.length > RECYCLE.MAX_DECISIONS) {
    stats.pruned_decisions = pad.decisions.length - RECYCLE.MAX_DECISIONS;
    pad.decisions = pad.decisions.slice(-RECYCLE.MAX_DECISIONS);
  }
  if (pad.hypotheses.length > RECYCLE.MAX_HYPOTHESES) {
    stats.pruned_hypotheses = pad.hypotheses.length - RECYCLE.MAX_HYPOTHESES;
    pad.hypotheses = pad.hypotheses.slice(-RECYCLE.MAX_HYPOTHESES);
  }
  if (pad.notes.length > RECYCLE.MAX_NOTES) {
    stats.pruned_notes = pad.notes.length - RECYCLE.MAX_NOTES;
    pad.notes = pad.notes.slice(-RECYCLE.MAX_NOTES);
  }
  if (pad.key_learnings.length > RECYCLE.MAX_LEARNINGS) {
    stats.pruned_learnings = pad.key_learnings.length - RECYCLE.MAX_LEARNINGS;
    pad.key_learnings = pad.key_learnings.slice(-RECYCLE.MAX_LEARNINGS);
  }
  if (pad.constraints.length > RECYCLE.MAX_CONSTRAINTS) {
    stats.pruned_constraints = pad.constraints.length - RECYCLE.MAX_CONSTRAINTS;
    pad.constraints = pad.constraints.slice(-RECYCLE.MAX_CONSTRAINTS);
  }
  stats.total_pruned =
    stats.pruned_plan +
    stats.pruned_done +
    stats.pruned_decisions +
    stats.pruned_hypotheses +
    stats.pruned_notes +
    stats.pruned_learnings +
    stats.pruned_constraints;
  return stats;
}

/**
 * Append an item to an array, evicting the oldest items if the array
 * exceeds the cap. Eviction is silent (no return value) -- observable
 * pruning stats are computed by `scratchpadClean()` for the
 * `note_compact` action. Callers can use `scratchpadClean()` after a
 * batch of writes if they need an eviction count.
 */
export function capPush<T>(arr: T[], item: T, max: number): void {
  arr.push(item);
  if (arr.length > max) {
    arr.splice(0, arr.length - max);
  }
}

export function generateLearningId(): string {
  return nextId("lrn");
}

export function generateConstraintId(): string {
  return nextId("con");
}

/** How much of a candidate's text an ambiguity refusal prints, per row. */
const AMBIGUOUS_PREVIEW_CHARS = 60;

/**
 * Case-folded text with runs of whitespace collapsed, so a fragment copied
 * with different wrapping compares equal to the row it was cut from.
 */
function normalizeMatchText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/** The tier of the resolution order that identified a row. */
export type MatchTier = "id" | "text" | "substring";

export type RowLookup<T> =
  | { status: "found"; item: T; index: number; matchedBy: MatchTier }
  | { status: "ambiguous"; candidates: T[] }
  | { status: "missing" };

/**
 * Resolve a row from a reference a caller quoted. Tiers, in order: exact id,
 * exact normalized text, unique substring. The first tier that matches decides:
 * one row is that row, and more than one refuses with the candidate list,
 * because a resolution that guesses edits or deletes the wrong row.
 *
 * `textOf` names the field holding the row's text: notes, decisions,
 * hypotheses and plan steps carry `text`, constraints carry `description`.
 */
export function findByIdOrText<T extends { id: string }>(
  list: T[],
  idOrText: string,
  textOf: (item: T) => string,
): RowLookup<T> {
  // A reference with no content identifies nothing; every tier would match
  // rows by accident (an empty fragment is a substring of every text).
  const query = normalizeMatchText(idOrText);
  if (!query) return { status: "missing" };

  const byId = collectMatches(list, (item) => item.id === idOrText);
  if (byId.length > 0) return decideMatch(byId, "id");

  const byText = collectMatches(list, (item) => normalizeMatchText(textOf(item)) === query);
  if (byText.length > 0) return decideMatch(byText, "text");

  const bySubstring = collectMatches(list, (item) =>
    normalizeMatchText(textOf(item)).includes(query),
  );
  if (bySubstring.length > 0) return decideMatch(bySubstring, "substring");

  return { status: "missing" };
}

function collectMatches<T>(
  list: T[],
  matches: (item: T) => boolean,
): Array<{ item: T; index: number }> {
  const hits: Array<{ item: T; index: number }> = [];
  list.forEach((item, index) => {
    if (matches(item)) hits.push({ item, index });
  });
  return hits;
}

function decideMatch<T>(
  hits: Array<{ item: T; index: number }>,
  matchedBy: MatchTier,
): RowLookup<T> {
  if (hits.length === 1) {
    const hit = hits[0]!;
    return { status: "found", item: hit.item, index: hit.index, matchedBy };
  }
  return { status: "ambiguous", candidates: hits.map((hit) => hit.item) };
}

/**
 * The refusal an ambiguous reference earns: every candidate by id with the
 * first AMBIGUOUS_PREVIEW_CHARS characters of its text, so the caller can name
 * one instead of the tool taking the first match it saw.
 */
export function ambiguousReference<T extends { id: string }>(
  kind: string,
  query: string,
  candidates: T[],
  textOf: (item: T) => string,
): string {
  const listed = candidates.map((item) => `  ${item.id}: ${previewText(textOf(item))}`).join("\n");
  return (
    `Ambiguous ${kind} reference: "${previewText(query)}" matches ${candidates.length} entries. ` +
    `Nothing changed.\n${listed}\nPass one of these ids to name a single ${kind}.`
  );
}

/** One line of a row's text, cut to the preview length. */
function previewText(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, AMBIGUOUS_PREVIEW_CHARS);
}

export const VALID_LEARNING_CATEGORIES = [
  "root_cause",
  "pattern",
  "fix",
  "constraint",
  "codebase_fact",
] as const;
export type LearningCategory = (typeof VALID_LEARNING_CATEGORIES)[number];

/** Aliases that map to canonical categories. Lowercased before matching. */
export const LEARNING_CATEGORY_ALIASES: Record<string, LearningCategory> = {
  // root_cause aliases
  "rootcause": "root_cause",
  "root-cause": "root_cause",
  "root": "root_cause",
  "cause": "root_cause",
  "bug": "root_cause",
  "defect": "root_cause",
  // pattern aliases
  "pattern": "pattern",
  "convention": "pattern",
  "idiom": "pattern",
  "heuristic": "pattern",
  "insight": "pattern",
  // fix aliases
  "fix": "fix",
  "solution": "fix",
  "solution_summary": "fix",
  "resolved": "fix",
  "workaround": "fix",
  "patch": "fix",
  // constraint aliases
  "constraint": "constraint",
  "rule": "constraint",
  "limit": "constraint",
  "invariant": "constraint",
  "requirement": "constraint",
  // codebase_fact aliases
  "codebase_fact": "codebase_fact",
  "codebase": "codebase_fact",
  "fact": "codebase_fact",
  "codebase-fact": "codebase_fact",
  "code-fact": "codebase_fact",
  "codefact": "codebase_fact",
};

export function resolveCategory(raw: string): LearningCategory | null {
  const key = raw.trim().toLowerCase().replace(/\s+/g, "_");
  if ((VALID_LEARNING_CATEGORIES as readonly string[]).includes(key)) {
    return key as LearningCategory;
  }
  return LEARNING_CATEGORY_ALIASES[key] ?? null;
}

/**
 * Debounced write queue for scratchpad persistence.
 *
 * Batch rapid mutations into a single disk write.
 * When a handler calls mutateAndSave, we schedule a flush on the next
 * microtask tick (via setTimeout 0). If another mutateAndSave arrives
 * before the flush fires, we update the pending pad reference instead of
 * scheduling a second write. The final flush writes the latest state once.
 *
 * On turn-end, register-turn-end-hygiene.ts calls flushPendingScratchpadWrites()
 * to guarantee the pad is on disk before the next turn begins.
 *
 * Trade-off: disk write errors surface on the NEXT mutateAndSave call, or
 * are logged by flushPendingScratchpadWrites, not on the call that queued
 * them. Acceptable since write failures are rare and the error surface is the
 * same.
 */

/**
 * Pending pads keyed by owning pad (project slug + session id), not a single
 * slot: a debounce that coalesced two sessions' pads into one pending write
 * would silently drop the first session's mutation. Each pad carries its own
 * project and session binding, so flushing writes each to its own log.
 */
const _pendingPads = new Map<string, TaskScratchpad>();
let _flushTimer: ReturnType<typeof setTimeout> | null = null;
let _lastError: string | null = null;

function pendingKey(pad: TaskScratchpad): string {
  return `${pad.projectSlug}\u0000${pad.sessionId ?? ""}`;
}

/**
 * Flush every pending pad to disk. Called by the debounce timer and by
 * flushPendingScratchpadWrites(). Writes the latest state for each pad.
 */
async function doFlush(): Promise<void> {
  _flushTimer = null;
  const pads = [..._pendingPads.values()];
  _pendingPads.clear();
  if (pads.length === 0) return;
  let firstError: string | null = null;
  for (const pad of pads) {
    try {
      await saveScratchpadToDisk(pad);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // One pad's success must not silence another pad's failed write.
      firstError ??= `Disk write failed: ${msg}. Your changes are in memory only and will be lost on restart.`;
    }
  }
  _lastError = firstError;
}

/**
 * Persist the pad to disk (debounced). Returns null on success, or a
 * user-facing warning string on failure. Multiple rapid calls are
 * coalesced into a single disk write. The in-memory pad is mutated
 * (updatedAt bumped) regardless; only the disk write can fail.
 *
 * If a previous write failed, this call returns the error from that
 * failed write (so it surfaces to the user). A successful flush clears
 * the error state.
 */
export async function mutateAndSave(scratchpad: TaskScratchpad): Promise<string | null> {
  scratchpad.updatedAt = Date.now();
  _pendingPads.set(pendingKey(scratchpad), scratchpad);

  if (!_flushTimer) {
    _flushTimer = setTimeout(doFlush, 0);
  }

  // Surface any error from the previous flush
  if (_lastError) {
    const err = _lastError;
    _lastError = null;
    return err;
  }

  return null;
}

/**
 * Force-flush any pending scratchpad write. Call from turn-end handlers to
 * guarantee the pad is on disk before the next turn begins. Best-effort: a
 * failed write is logged here, where it is guaranteed a reader, rather than
 * returned to a caller that has nothing to do with the warning.
 */
export async function flushPendingScratchpadWrites(): Promise<void> {
  if (_flushTimer) {
    clearTimeout(_flushTimer);
  }
  await doFlush();
  if (_lastError) {
    log.warn(_lastError);
    _lastError = null;
  }
}
