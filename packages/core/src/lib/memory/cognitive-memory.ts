/**
 * Cognitive Memory - graph, expiration, lifecycle and reporting methods.
 * `CognitiveMemory` extends `CognitiveMemoryCore` with the read accessors
 * (by tags, type, recency and id), link and related-entry management,
 * deletion, expiration, consolidation entry points, turn tracking and
 * statistics.
 */

import { createLogger } from "../core/logger.js";
import type {
  CognitiveMemoryType,
  CognitiveMemoryEntry,
  CognitiveMemoryStore,
  MemoryLink,
} from "./types.js";
import { CONSOLIDATION_INTERVAL } from "./constants.js";
import { saveMemory } from "./storage.js";
import { consolidate, findExactDuplicate } from "./lifecycle.js";
import { CognitiveMemoryCore } from "./cognitive-memory-core.js";

const _log = createLogger("semantic-memory");

export class CognitiveMemory extends CognitiveMemoryCore {
  searchByTags(tags: string[]): CognitiveMemoryEntry[] {
    return this.memoryStore.memories
      .filter((m) => tags.some((t) => m.tags.includes(t)))
      .sort((a, b) => b.timestamp - a.timestamp);
  }

  getByType(type: CognitiveMemoryType): CognitiveMemoryEntry[] {
    return this.memoryStore.memories
      .filter((m) => m.type === type)
      .sort((a, b) => b.timestamp - a.timestamp);
  }

  getRecent(limit = 10): CognitiveMemoryEntry[] {
    return [...this.memoryStore.memories].sort((a, b) => b.timestamp - a.timestamp).slice(0, limit);
  }

  async getById(id: string): Promise<CognitiveMemoryEntry | undefined> {
    const memory = this.findById(id);
    if (memory) {
      memory.accessCount++;
      memory.lastAccessed = Date.now();
      await this.persist();
    }
    return memory;
  }

  /** Synchronous getById for consolidation operations (no side-effects). */
  getByIdSync(id: string): CognitiveMemoryEntry | undefined {
    return this.findById(id);
  }

  /**
   * The entry whose content exactly duplicates this one, whatever its type or
   * id. The write path refuses such a store by naming it: two identities for
   * one fact are returned twice by recall and disagree only by type.
   */
  findExactDuplicate(content: string): CognitiveMemoryEntry | undefined {
    return findExactDuplicate(content, this.memoryStore.memories);
  }

  /** Delete a memory by ID. Used during consolidation to remove merged entries. */
  deleteById(id: string): boolean {
    const idx = this.findIndexById(id);
    if (idx === -1) return false;
    this.memoryStore.memories.splice(idx, 1);
    return true;
  }

  getAll(limit = 20): CognitiveMemoryEntry[] {
    return [...this.memoryStore.memories]
      .sort((a, b) => b.utility - a.utility)
      .slice(0, limit)
      .filter((m) => !m.expiresAt || m.expiresAt > Date.now());
  }

  async delete(id: string): Promise<boolean> {
    const index = this.findIndexById(id);
    if (index === -1) return false;
    const memory = this.memoryStore.memories[index];
    this.removedIds.add(id);
    this.memoryStore.memories.splice(index, 1);
    for (const m of this.memoryStore.memories) {
      if (m.related) {
        m.related = m.related.filter((r) => r.id !== memory.id);
      }
    }
    await this.persist();
    return true;
  }

  remove(id: string): boolean {
    // Synchronous remove (legacy API)
    const idx = this.findIndexById(id);
    if (idx === -1) return false;
    const removed = this.memoryStore.memories[idx];
    this.removedIds.add(id);
    for (const m of this.memoryStore.memories) {
      if (m.related) {
        m.related = m.related.filter((l) => l.id !== removed.id);
      }
    }
    this.memoryStore.memories.splice(idx, 1);
    saveMemory(this.memoryStore, { removeIds: this.removedIds }).catch((e) =>
      _log.error("save failed:", e),
    );
    return true;
  }

  async updateTags(id: string, tags: string[]): Promise<boolean> {
    const idx = this.findIndexById(id);
    if (idx === -1) return false;
    this.memoryStore.memories[idx].tags = [...new Set(tags)];
    await this.persist();
    return true;
  }

  async boost(id: string, amount = 0.2): Promise<boolean> {
    const memory = this.findById(id);
    if (!memory) return false;
    memory.utility = Math.min(1.0, memory.utility + amount);
    await this.persist();
    return true;
  }

  evict(id: string): boolean {
    return this.remove(id);
  }

  clear(): void {
    // Explicit wipe: empty the local store, then write it as-is instead of
    // union-merging with the disk contents, which would resurrect entries.
    this.trackRemovals(() => {
      this.memoryStore.memories = [];
    });
    saveMemory(this.memoryStore, { replaceAll: true }).catch((err) =>
      _log.error("save failed:", err),
    );
  }

  async link(fromId: string, toId: string, type: MemoryLink["type"] = "related"): Promise<boolean> {
    const from = this.findById(fromId);
    const to = this.findById(toId);
    if (!from || !to || from.id === to.id) return false;

    if (!from.related) from.related = [];
    if (!to.related) to.related = [];

    if (!from.related.find((r) => r.id === to.id)) {
      from.related.push({ id: to.id, type, auto: false });
    }
    if (!to.related.find((r) => r.id === from.id)) {
      to.related.push({
        id: from.id,
        type: type === "fixes" ? "supersedes" : "related",
        auto: true,
      });
    }

    await this.persist();
    return true;
  }

  async unlink(fromId: string, toId: string): Promise<boolean> {
    const from = this.findById(fromId);
    const to = this.findById(toId);
    let changed = false;

    if (from?.related) {
      const before = from.related.length;
      from.related = from.related.filter((r) => r.id !== (to?.id || toId));
      changed = changed || from.related.length !== before;
    }
    if (to?.related) {
      const before = to.related.length;
      to.related = to.related.filter((r) => r.id !== (from?.id || fromId));
      changed = changed || to.related.length !== before;
    }

    if (changed) await this.persist();
    return changed;
  }

  getRelated(id: string, type?: MemoryLink["type"]): CognitiveMemoryEntry[] {
    const memory = this.findById(id);
    if (!memory?.related) return [];
    return this.filterExpired(
      memory.related
        .filter((r) => !type || r.type === type)
        .map((r) => this.memoryStore.memories.find((m) => m.id === r.id))
        .filter((m): m is CognitiveMemoryEntry => m !== undefined),
    );
  }

  addRelatedMemory(
    memoryId: string,
    relatedId: string,
    relationship: MemoryLink["type"] = "related",
  ): boolean {
    const memory = this.findById(memoryId);
    const related = this.findById(relatedId);
    if (!memory || !related) return false;

    if (!memory.related) memory.related = [];
    if (!memory.related.some((l) => l.id === related.id)) {
      memory.related.push({ id: related.id, type: relationship, auto: false });
    }
    if (!related.related) related.related = [];
    if (!related.related.some((l) => l.id === memory.id)) {
      related.related.push({ id: memory.id, type: relationship, auto: false });
    }

    saveMemory(this.memoryStore, { removeIds: this.removedIds }).catch((e) =>
      _log.error("save failed:", e),
    );
    return true;
  }

  async setExpiration(id: string, ttlMs: number): Promise<boolean> {
    const memory = this.findById(id);
    if (!memory) return false;
    memory.expiresAt = ttlMs > 0 ? Date.now() + ttlMs : undefined;
    await this.persist();
    return true;
  }

  removeExpiration(id: string): Promise<boolean> {
    return this.setExpiration(id, 0);
  }

  async cleanupExpired(): Promise<number> {
    const before = this.memoryStore.memories.length;
    this.trackRemovals(() => {
      this.memoryStore.memories = this.filterExpired(this.memoryStore.memories);
    });
    const removed = before - this.memoryStore.memories.length;
    if (removed > 0) await this.persist();
    return removed;
  }

  async consolidate(): Promise<{ removed: number }> {
    const before = this.memoryStore.memories.length;
    await this.consolidateAndPersist();
    const removed = before - this.memoryStore.memories.length;
    return { removed };
  }

  forceConsolidation(): CognitiveMemoryStore {
    this.trackRemovals(() => {
      this.memoryStore = consolidate(this.memoryStore);
    });
    saveMemory(this.memoryStore, { removeIds: this.removedIds }).catch((e) =>
      _log.error("save failed:", e),
    );
    return { ...this.memoryStore };
  }

  trackTurn(): void {
    this.memoryStore.turnCount++;
    if (
      this.memoryStore.turnCount > 0 &&
      this.memoryStore.turnCount % CONSOLIDATION_INTERVAL === 0
    ) {
      this.trackRemovals(() => {
        this.memoryStore = consolidate(this.memoryStore);
      });
      saveMemory(this.memoryStore, { removeIds: this.removedIds }).catch((e) =>
        _log.error("save failed:", e),
      );
    }
  }

  getStats(): {
    total: number;
    byType: Record<string, number>;
    avgUtility: number;
    lastConsolidation: number;
  } {
    const byType: Record<string, number> = {};
    let totalUtility = 0;
    for (const m of this.memoryStore.memories) {
      byType[m.type] = (byType[m.type] || 0) + 1;
      totalUtility += m.utility;
    }
    return {
      total: this.memoryStore.memories.length,
      byType,
      avgUtility:
        this.memoryStore.memories.length > 0 ? totalUtility / this.memoryStore.memories.length : 0,
      lastConsolidation: this.memoryStore.lastConsolidation,
    };
  }

  getMemoryForPrompt(limit = 5): CognitiveMemoryEntry[] {
    return this.memoryStore.memories
      .filter(
        (m) =>
          !m.supersededBy &&
          (m.type === "error" || m.type === "pattern" || m.type === "goal") &&
          !(m.expiresAt && Date.now() > m.expiresAt),
      )
      .sort((a, b) => b.utility - a.utility)
      .slice(0, limit);
  }

  findErrorFixPairs(): Array<{ error: CognitiveMemoryEntry; fix: CognitiveMemoryEntry }> {
    const errors = this.filterExpired(this.getByType("error"));
    const pairs: Array<{ error: CognitiveMemoryEntry; fix: CognitiveMemoryEntry }> = [];
    for (const error of errors) {
      const relatedFixes = this.getRelated(error.id, "fixes");
      for (const fix of relatedFixes) {
        pairs.push({ error, fix });
      }
    }
    return pairs;
  }

  protected updateTurnCount(turn: number): void {
    this.memoryStore.turnCount = turn;
  }

  getMemoryStore(): CognitiveMemoryStore {
    return this.memoryStore;
  }
}
