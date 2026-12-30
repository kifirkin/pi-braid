/**
 * Memory lifecycle functions.
 *
 * These functions decide what to do with
 * memories: whether to store a new one, what utility to assign, and
 * how to prune/merge existing memories.
 *
 * Pure functions - all dependencies are passed in or imported. No
 * coupling to the CognitiveMemory class or to module-level state.
 *
 * The `consolidate` function is the only one that mutates: it merges
 * duplicate memories and decays utility over time. Callers receive
 * a new CognitiveMemoryStore with the consolidated state.
 */

import type { CognitiveMemoryEntry, CognitiveMemoryType, CognitiveMemoryStore } from "./types.js";
import { jaccardSimilarity } from "./utils.js";
import { getMemoryReservedProvenance } from "../config/braid-settings.js";
import {
  classifySemanticMemory,
  hasExplicitDurability,
  type SemanticMemoryGateOptions,
} from "./semantic-gate.js";

// ── Constants ────────────────────────────────────────────────────────────────

const GENERIC_CONTENT_PATTERNS = [/auto-captured memory from enforcement/i, /auto-captured/i];

// Re-exported for the CognitiveMemory class which also gates on these.
export { MAX_ENTRIES, MIN_UTILITY_THRESHOLD, CATEGORY_BASE_UTILITY } from "./constants.js";
import { MAX_ENTRIES, MIN_UTILITY_THRESHOLD, CATEGORY_BASE_UTILITY } from "./constants.js";

/**
 * Normalize content for exact-duplicate comparison: surrounding whitespace and
 * runs of whitespace do not make two identical memories distinct.
 */
export function normalizeContent(content: string): string {
  return content.trim().replace(/\s+/g, " ");
}

/**
 * Find an entry whose content is exactly this content (after normalization),
 * whatever its type or id. The store refuses such a write by naming the entry
 * it would duplicate: a second copy under another type is the same fact with a
 * second identity, and recall would return both.
 */
export function findExactDuplicate(
  content: string,
  existingMemories: CognitiveMemoryEntry[],
): CognitiveMemoryEntry | undefined {
  const normalized = normalizeContent(content);
  return existingMemories.find((m) => normalizeContent(m.content) === normalized);
}

/**
 * Decide whether a new memory should be stored, given existing memories.
 *
 * Rules:
 *   - the semantic gate decides ephemeral content: session-local status/goal
 *     logs, transient provider errors and unscoped goals are rejected unless
 *     the caller supplied explicit durability (ttl or a standing/owner-directive
 *     tag); durable error memories with a reusable mechanism still store;
 *   - auto-captured enforcement memories are rejected (generic noise)
 *   - memories shorter than 20 chars are rejected
 *   - duplicate detection via jaccard similarity (60% for same type,
 *     80% for different type)
 */
export function shouldStore(
  content: string,
  type: CognitiveMemoryType,
  existingMemories: CognitiveMemoryEntry[],
  options?: SemanticMemoryGateOptions,
): boolean {
  const gate = classifySemanticMemory(content, type, {
    ...options,
    existingMemories,
  });
  if (!gate.allowed) return false;
  const explicitDurable = hasExplicitDurability(options);
  if (!explicitDurable && GENERIC_CONTENT_PATTERNS.some((p) => p.test(content))) return false;
  if (!explicitDurable && content.trim().length < 20) return false;

  const SIMILARITY_THRESHOLD = 0.6;
  const duplicate = existingMemories.find((m) => {
    if (m.type === type) return jaccardSimilarity(m.content, content) > SIMILARITY_THRESHOLD;
    return jaccardSimilarity(m.content, content) > 0.8;
  });
  return !duplicate;
}

/**
 * Calculate utility score for a memory (0-1).
 *
 * Combines the type's base utility with content-based boosts (fix,
 * solution, pattern, important, critical, remember, key) and the
 * caller's importance rating. Final = base * 0.7 + importance * 0.3.
 */
export function calculateUtility(
  type: CognitiveMemoryType,
  content: string,
  importance: number,
): number {
  let base = CATEGORY_BASE_UTILITY[type] ?? 0.5;
  const boostKeywords = ["fix", "solution", "pattern", "important", "critical", "remember", "key"];
  if (boostKeywords.some((k) => content.toLowerCase().includes(k))) {
    base = Math.min(1.0, base + 0.2);
  }
  return base * 0.7 + importance * 0.3;
}

/**
 * The order the prune applies, rank 1 first: a higher utility bucket, then a
 * newer timestamp, then the smaller id.
 *
 * Utility is compared as a bucket, not as a pair-wise tolerance. A tolerance
 * cannot sit inside a comparator: with `|a-b| <= 0.1` deciding whether utility
 * or recency speaks, 0.84 vs 0.75 lets recency speak and 0.75 vs 0.66 lets it
 * speak again, while 0.84 vs 0.66 is decided by utility - so `a<b` and `b<c`
 * coexist with `c<a`, and `Array.prototype.sort` returns whatever order the
 * input array was in. A bucket is a key instead of a comparison: a tenth is a
 * tenth wide, so any two entries at least 0.1 apart fall in different buckets
 * and are ordered by utility, and entries sharing a bucket are ordered by
 * recency.
 *
 * The id is the last tiebreak so the order is strict for distinct entries:
 * two entries that tie on bucket and timestamp still sort the same way
 * whatever order the input array arrived in. Exported because the order is a
 * property of the store, not of the prune: the tests sort a population through
 * it directly instead of re-deriving the comparator they are judging.
 */
export function byUtilityThenRecency(a: CognitiveMemoryEntry, b: CognitiveMemoryEntry): number {
  const bucketA = Math.floor(a.utility * 10);
  const bucketB = Math.floor(b.utility * 10);
  if (bucketA !== bucketB) return bucketB - bucketA;
  if (a.timestamp !== b.timestamp) return b.timestamp - a.timestamp;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Keep the top `cap` entries: everything touched in the last five minutes is
 * kept outside the competition for slots, and the rest is ranked by
 * byUtilityThenRecency.
 */
function pruneToCap(memories: CognitiveMemoryEntry[], cap: number): CognitiveMemoryEntry[] {
  const now = Date.now();
  const RECENT_ACCESS_MS = 5 * 60 * 1000;

  const recent = memories.filter((m) => now - m.lastAccessed < RECENT_ACCESS_MS);
  const others = memories.filter((m) => now - m.lastAccessed >= RECENT_ACCESS_MS);

  const sorted = [...others].sort(byUtilityThenRecency);

  const remainingSlots = Math.max(0, cap - recent.length);
  const pruned = sorted
    .filter((m, i) => i < remainingSlots || m.utility >= MIN_UTILITY_THRESHOLD)
    .slice(0, remainingSlots);

  return [...recent, ...pruned].sort(byUtilityThenRecency).slice(0, cap);
}

/**
 * Prune memories down to MAX_ENTRIES, keeping recent-access and
 * high-utility entries. Entries touched in the last five minutes are kept
 * outside the competition for slots, so they stay unless more than the cap
 * itself was touched inside that window. Other entries are ranked by
 * byUtilityThenRecency and trimmed.
 *
 * A configured partition (`braid.memory.reservedProvenance`) takes its slots
 * first: entries whose `source` starts with the configured prefix may occupy
 * up to `slots` of the cap, and everything else, including class entries that
 * did not win a slot, competes for what remains. The class arrives as
 * configuration because which entries carry provenance is a property of the
 * writer that filed them; the store only reads the prefix as an opaque
 * string. Absent or zero, this function is the prune it always was.
 */
export function pruneMemories(memories: CognitiveMemoryEntry[]): CognitiveMemoryEntry[] {
  const { prefix, slots } = getMemoryReservedProvenance();
  const classEntries =
    prefix && slots > 0
      ? memories.filter(
          (memory) => typeof memory.source === "string" && memory.source.startsWith(prefix),
        )
      : [];
  if (classEntries.length === 0) return pruneToCap(memories, MAX_ENTRIES);

  const reserved = [...classEntries].sort(byUtilityThenRecency).slice(0, slots);
  const reservedIds = new Set(reserved.map((memory) => memory.id));
  const general = pruneToCap(
    memories.filter((memory) => !reservedIds.has(memory.id)),
    Math.max(0, MAX_ENTRIES - reserved.length),
  );
  return [...reserved, ...general];
}

/**
 * Consolidate a memory store: merge near-duplicates, decay old utility.
 *
 * Returns a NEW store (does not mutate the input). Decay: utility
 * scales linearly from 1.0 at access to 0.1 at 168 hours (1 week)
 * since last access or creation.
 */
export function consolidate(store: CognitiveMemoryStore): CognitiveMemoryStore {
  const now = Date.now();
  const DEAD_UTILITY_THRESHOLD = 0.05;

  const alive = store.memories.filter(
    (m) => m.utility >= DEAD_UTILITY_THRESHOLD || m.type === "goal" || m.type === "error",
  );

  const MERGE_THRESHOLD = 0.7;
  const merged: CognitiveMemoryEntry[] = [];
  const mergedIds = new Set<string>();

  for (const memory of alive) {
    if (mergedIds.has(memory.id)) continue;

    const duplicates: CognitiveMemoryEntry[] = [memory];
    for (const other of alive) {
      if (other.id === memory.id || mergedIds.has(other.id)) continue;
      if (other.type !== memory.type) continue;
      if (jaccardSimilarity(memory.content, other.content) > MERGE_THRESHOLD) {
        duplicates.push(other);
        mergedIds.add(other.id);
      }
    }

    if (duplicates.length > 1) {
      // A live entry outranks a superseded one regardless of utility: the
      // merged survivor must not inherit a retirement marker from a row that
      // was already contradicted.
      duplicates.sort((a, b) => {
        const liveA = a.supersededBy ? 0 : 1;
        const liveB = b.supersededBy ? 0 : 1;
        if (liveA !== liveB) return liveB - liveA;
        return b.utility - a.utility;
      });
      const best = { ...duplicates[0] };
      best.utility = Math.min(1.0, best.utility + 0.1 * (duplicates.length - 1));
      best.tags = [...new Set(duplicates.flatMap((d) => d.tags))];
      best.accessCount = duplicates.reduce((sum, d) => sum + d.accessCount, 0);
      best.supersedes = [...new Set(duplicates.flatMap((d) => d.supersedes ?? []))];
      if (best.supersedes.length === 0) delete best.supersedes;
      merged.push(best);
      mergedIds.add(memory.id);
    } else if (!mergedIds.has(memory.id)) {
      merged.push(memory);
    }
  }

  const decayed = merged.map((m) => {
    const effectiveTime = Math.max(m.timestamp, m.lastAccessed || m.timestamp);
    const ageHours = (now - effectiveTime) / (1000 * 60 * 60);
    const decayFactor = Math.max(0.1, 1 - ageHours / 168);
    return { ...m, utility: m.utility * decayFactor };
  });

  const pruned = pruneMemories(decayed);
  return { ...store, memories: pruned, lastConsolidation: store.turnCount };
}
