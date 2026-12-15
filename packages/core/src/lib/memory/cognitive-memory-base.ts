/**
 * Cognitive Memory - store model and persistence plumbing.
 * `CognitiveMemoryBase` holds the in-memory store fields, the lookup,
 * timestamp, removal and persist helpers, and the cross-project conflict
 * lookup. The write and recall paths extend it in ./cognitive-memory-core.ts
 * and the full class is assembled in ./cognitive-memory.ts.
 */

import type { CognitiveMemoryEntry, CognitiveMemoryStore } from "./types.js";
import { loadMemory, saveMemory } from "./storage.js";
import { consolidate } from "./lifecycle.js";

export class CognitiveMemoryBase {
  protected memoryStore: CognitiveMemoryStore;
  /**
   * Ids this process deliberately removed (delete, consolidation, prune,
   * expiry) since its last persist. saveMemory unions the disk store with
   * the local snapshot, which cannot tell "removed" from "never seen";
   * these ids are how deletion intent survives the merge.
   */
  protected removedIds = new Set<string>();
  /**
   * Timestamp of the last entry this store minted. Consecutive stores can
   * land in the same millisecond, and equal timestamps leave every recency
   * sort with an ambiguous order; minting a strictly increasing value makes
   * recency total at the source. Math.max keeps it monotone when the wall
   * clock steps backwards.
   */
  private lastIssuedTimestamp = 0;

  constructor() {
    this.memoryStore = { version: 1, memories: [], lastConsolidation: 0, turnCount: 0 };
  }

  async init(): Promise<void> {
    this.memoryStore = await loadMemory();
    this.removedIds.clear();
  }

  initialize(_storageDir?: string): void {
    // Synchronous init is a no-op; use init() for async disk loading
  }

  protected findById(id: string): CognitiveMemoryEntry | undefined {
    const exact = this.memoryStore.memories.find((m) => m.id === id);
    if (exact) return exact;
    const matches = this.memoryStore.memories.filter((m) => m.id.startsWith(id));
    return matches.length === 1 ? matches[0] : undefined;
  }

  protected findIndexById(id: string): number {
    const exact = this.memoryStore.memories.findIndex((m) => m.id === id);
    if (exact !== -1) return exact;
    let matchIndex = -1;
    let matchCount = 0;
    for (let i = 0; i < this.memoryStore.memories.length; i++) {
      if (this.memoryStore.memories[i].id.startsWith(id)) {
        matchCount++;
        if (matchCount > 1) return -1;
        matchIndex = i;
      }
    }
    return matchCount === 1 ? matchIndex : -1;
  }

  protected filterExpired(memories: CognitiveMemoryEntry[]): CognitiveMemoryEntry[] {
    const now = Date.now();
    return memories.filter((m) => !m.expiresAt || m.expiresAt > now);
  }

  /**
   * Strictly increasing entry timestamp, never behind the wall clock. Two
   * entries stored by this process can never share a timestamp, so
   * newest-first comparisons are total.
   */
  protected nextTimestamp(): number {
    this.lastIssuedTimestamp = Math.max(Date.now(), this.lastIssuedTimestamp + 1);
    return this.lastIssuedTimestamp;
  }

  /**
   * Track which ids a snapshot-replacing mutation removed, so the next
   * persist drops them on disk instead of resurrecting them from the union.
   */
  protected trackRemovals(mutate: () => void): void {
    const before = new Set(this.memoryStore.memories.map((m) => m.id));
    mutate();
    for (const m of this.memoryStore.memories) before.delete(m.id);
    for (const id of before) this.removedIds.add(id);
  }

  /**
   * Merge-on-write persist: re-reads the disk store, unions this process's
   * records with whatever other processes wrote since this snapshot was
   * loaded, and adopts the merged result. A concurrent writer's entry
   * therefore survives this process's persist — a stale-snapshot rewrite
   * (as recall()'s access-counter bumps would do without the merge) erases
   * newer entries.
   */
  protected async persist(): Promise<void> {
    const merged = await saveMemory(this.memoryStore, { removeIds: this.removedIds });
    this.removedIds.clear();
    this.memoryStore = merged;
  }

  /**
   * Run a consolidation (or any store-replacing transform) with removal
   * tracking, then persist durably.
   */
  protected async consolidateAndPersist(): Promise<void> {
    this.trackRemovals(() => {
      this.memoryStore = consolidate(this.memoryStore);
    });
    await this.persist();
  }

  /**
   * Find existing entries from a different project whose content overlaps
   * significantly with the given content. Used by memory_store to surface
   * cross-project conflicts.
   * Returns at most one entry per conflicting project.
   */
  findCrossProjectConflicts(
    content: string,
    projectId: string | undefined,
  ): Array<{ conflict: CognitiveMemoryEntry; overlap: number }> {
    if (!projectId) return [];
    const words = content
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 3);
    if (words.length === 0) return [];

    const seenProjects = new Set<string>();
    const results: Array<{ conflict: CognitiveMemoryEntry; overlap: number }> = [];

    for (const m of this.memoryStore.memories) {
      if (!m.projectId || m.projectId === projectId) continue;
      if (seenProjects.has(m.projectId)) continue;

      const mWords = m.content
        .toLowerCase()
        .split(/\s+/)
        .filter((w) => w.length > 3);
      if (mWords.length === 0) continue;

      const wordSet = new Set(words);
      let overlap = 0;
      for (const w of mWords) {
        if (wordSet.has(w)) overlap++;
      }
      const overlapRatio = overlap / Math.max(words.length, 1);
      if (overlapRatio > 0.3) {
        seenProjects.add(m.projectId);
        results.push({ conflict: m, overlap: overlapRatio });
      }
    }
    return results;
  }
}
