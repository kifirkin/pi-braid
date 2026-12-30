/**
 * Bounded per-session dedupe ledger for recall whispers.
 *
 * A recall whisper can repeat the same memories across turns because the
 * signature tracked only the last emission and the cooldown was a fixed
 * timer. This ledger remembers recently injected item ids and normalized
 * content hashes (with a TTL and a FIFO cap), filters already-injected items
 * out of a batch, skips a batch when too much of it overlaps the ledger, and
 * skips batches with two or more near-duplicates of a very recent injection.
 */

import { createHash } from "node:crypto";

export const RECALL_DEDUPE_TTL_MS = 30 * 60_000;
export const RECALL_DEDUPE_MAX = 200;
export const RECALL_NEAR_DUP_TURNS = 5;
export const RECALL_NEAR_DUP_JACCARD = 0.85;
export const RECALL_BATCH_OVERLAP_SKIP_RATIO = 0.6;
export const RECALL_MIN_NEW_ITEMS_ON_OVERLAP = 2;

export interface RecallItem {
  id: string;
  content: string;
}

export interface InjectedRecallEntry {
  id: string;
  contentHash: string;
  tokens: string[];
  injectedAt: number;
  turn: number;
}

export interface RecallDedupeState {
  injected: InjectedRecallEntry[];
}

export interface RecallBatchDecision<T extends RecallItem> {
  items: T[];
  skipped: boolean;
  reason?: "empty" | "all-injected" | "overlap" | "near-duplicate";
  overlapCount: number;
  unseenCount: number;
}

export function createRecallDedupeState(): RecallDedupeState {
  return { injected: [] };
}

export function normalizeRecallContent(text: string): string {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function recallContentTokens(text: string): string[] {
  const normalized = normalizeRecallContent(text);
  return normalized ? normalized.split(/\s+/) : [];
}

export function recallContentHash(text: string): string {
  return createHash("sha256").update(normalizeRecallContent(text)).digest("hex");
}

function jaccard(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) return 1;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const token of setA) if (setB.has(token)) intersection += 1;
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 1 : intersection / union;
}

export function pruneRecallDedupe(state: RecallDedupeState, nowMs: number): void {
  state.injected = state.injected.filter(
    (entry) => nowMs - entry.injectedAt <= RECALL_DEDUPE_TTL_MS,
  );
  if (state.injected.length > RECALL_DEDUPE_MAX) {
    state.injected = state.injected.slice(-RECALL_DEDUPE_MAX);
  }
}

export function recordRecallInjections(
  state: RecallDedupeState,
  items: readonly RecallItem[],
  nowMs: number,
  turn: number,
): void {
  for (const item of items) {
    state.injected.push({
      id: String(item.id ?? ""),
      contentHash: recallContentHash(item.content),
      tokens: recallContentTokens(item.content),
      injectedAt: nowMs,
      turn,
    });
  }
  pruneRecallDedupe(state, nowMs);
}

/**
 * Decide which items in a recall batch should be emitted and update nothing.
 * The caller records the returned items after a successful send.
 */
export function filterRecallBatch<T extends RecallItem>(
  state: RecallDedupeState,
  items: readonly T[],
  nowMs: number,
  turn: number,
): RecallBatchDecision<T> {
  pruneRecallDedupe(state, nowMs);
  if (items.length === 0) {
    return { items: [], skipped: true, reason: "empty", overlapCount: 0, unseenCount: 0 };
  }

  const recent = state.injected;
  const recentHashes = new Set(recent.map((entry) => entry.contentHash));
  const recentIds = new Set(recent.map((entry) => entry.id).filter((id) => id.length > 0));

  const seen = (item: T): boolean =>
    (item.id.length > 0 && recentIds.has(item.id)) ||
    recentHashes.has(recallContentHash(item.content));

  const unseen: T[] = [];
  let overlapCount = 0;

  for (const item of items) {
    if (seen(item)) overlapCount += 1;
    else unseen.push(item);
  }

  // Near-duplicate guard: two or more unseen batch items resembling an item
  // injected within the last few assistant turns means the recall is
  // re-surfacing the same knowledge under slightly different wording.
  let nearDuplicateCount = 0;
  for (const item of unseen) {
    const tokens = recallContentTokens(item.content);
    const nearDup = recent.some(
      (entry) =>
        turn - entry.turn <= RECALL_NEAR_DUP_TURNS &&
        jaccard(tokens, entry.tokens) >= RECALL_NEAR_DUP_JACCARD,
    );
    if (nearDup) nearDuplicateCount += 1;
  }
  if (nearDuplicateCount >= 2) {
    return {
      items: [],
      skipped: true,
      reason: "near-duplicate",
      overlapCount,
      unseenCount: 0,
    };
  }

  if (unseen.length === 0) {
    return {
      items: [],
      skipped: true,
      reason: "all-injected",
      overlapCount,
      unseenCount: 0,
    };
  }

  const overlapRatio = overlapCount / items.length;
  if (overlapRatio >= RECALL_BATCH_OVERLAP_SKIP_RATIO) {
    if (unseen.length >= RECALL_MIN_NEW_ITEMS_ON_OVERLAP) {
      return {
        items: unseen,
        skipped: false,
        overlapCount,
        unseenCount: unseen.length,
      };
    }
    return {
      items: [],
      skipped: true,
      reason: "overlap",
      overlapCount,
      unseenCount: unseen.length,
    };
  }

  return {
    items: unseen,
    skipped: false,
    overlapCount,
    unseenCount: unseen.length,
  };
}
