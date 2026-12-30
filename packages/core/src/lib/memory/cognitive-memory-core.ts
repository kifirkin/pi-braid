/**
 * Cognitive Memory - write and recall paths.
 * `CognitiveMemoryCore` extends `CognitiveMemoryBase` with the query
 * tokenizer, `store` (duplicate and supersession guards, utility, pruning,
 * consolidation) and `recall` (token rarity weights, freshness decay, project
 * scope and coverage).
 */

import type {
  CognitiveMemoryType,
  CognitiveMemoryEntry,
  MemoryContext,
  MemoryLink,
} from "./types.js";
import {
  MAX_ENTRIES,
  CONSOLIDATION_INTERVAL,
  QUERY_MIN_TOKEN_LENGTH,
  QUERY_STOP_WORDS,
  MEMORY_TAG_BONUS_WORDS,
  MEMORY_REFERENCE_DF_FRACTION,
} from "./constants.js";
import { generateAutoTags, generateId } from "./utils.js";
import { isStopWord, tokenize } from "../utils/tokenize.js";

// shouldStore, calculateUtility, pruneMemories, consolidate, and the
// constants (MAX_ENTRIES, MIN_UTILITY_THRESHOLD, CATEGORY_BASE_UTILITY)
// are now in ./lifecycle.ts. The class below uses them.
import {
  shouldStore,
  calculateUtility,
  pruneMemories,
  consolidate,
  findExactDuplicate,
} from "./lifecycle.js";
import { CognitiveMemoryBase } from "./cognitive-memory-base.js";

/**
 * The tokens a matcher can see: lowercase, split on everything except letters,
 * digits and inner hyphens, and long enough to name something. Splitting the
 * query this way is what lets a question ending in "APIs?" reach the stored
 * token "apis" instead of carrying "apis?" to a substring test that can never
 * match it. The same split runs over content, so a phrase test compares tokens
 * with tokens instead of punctuation with punctuation.
 *
 * The split is the shared tokenizer's, so a query written in Cyrillic, Greek or
 * Hebrew yields words here instead of nothing. It used to be `[a-z0-9-]`, and
 * on such a query the store had no words to compare with any entry: recall
 * returned an empty list and read as "nothing stored is relevant".
 */
function matchTokens(text: string): string[] {
  return tokenize(text, { innerHyphen: true }).filter(
    (token) => token.length >= QUERY_MIN_TOKEN_LENGTH,
  );
}

export class CognitiveMemoryCore extends CognitiveMemoryBase {
  async store(
    content: string,
    type: CognitiveMemoryType,
    options?: {
      tags?: string[];
      source?: string;
      importance?: number;
      context?: MemoryContext;
      related?: MemoryLink[];
      ttl?: number;
      /** Project identifier for session isolation. Derived from ctx.cwd by the caller. */
      projectId?: string;
      /**
       * Ids of memories this entry retires (contradicts or replaces). Each
       * named entry gets `supersededBy` set to the new entry's id, so recall
       * stops returning the stale fact. Every id must resolve: a correction
       * that silently fails to retire the old row is worse than no write.
       */
      supersedes?: string[];
    },
  ): Promise<CognitiveMemoryEntry> {
    const importance = options?.importance ?? 0.5;

    const duplicate = findExactDuplicate(content, this.memoryStore.memories);
    if (duplicate) {
      throw new Error(
        `Duplicate content: an identical memory already exists as ${duplicate.id} (${duplicate.type}). Nothing was stored.`,
      );
    }

    // Resolve every supersession target BEFORE any mutation: an unknown id
    // must refuse the write, not leave the caller believing the old fact was
    // retired.
    const supersededEntries: CognitiveMemoryEntry[] = [];
    for (const id of options?.supersedes ?? []) {
      const target = this.findById(id);
      if (!target) throw new Error(`Unknown supersedes id: ${id}. Nothing was stored.`);
      if (!supersededEntries.includes(target)) supersededEntries.push(target);
    }

    if (
      !shouldStore(content, type, this.memoryStore.memories, {
        tags: options?.tags,
        ttl: options?.ttl,
        supersedes: options?.supersedes,
      })
    ) {
      throw new Error("Duplicate or low-utility content");
    }

    const utility = calculateUtility(type, content, importance);
    const autoTags = generateAutoTags(content, options?.context);
    const providedTags = options?.tags || [];
    const allTags = [...new Set([...providedTags, ...autoTags])];
    const timestamp = this.nextTimestamp();

    const memory: CognitiveMemoryEntry = {
      id: generateId(),
      content: content.slice(0, 10000),
      type,
      tags: allTags,
      timestamp,
      accessCount: 0,
      lastAccessed: timestamp,
      source: options?.source,
      importance,
      utility,
      context: options?.context,
      related: options?.related,
      expiresAt: options?.ttl ? timestamp + options.ttl : undefined,
      projectId: options?.projectId,
    };

    this.memoryStore.memories.push(memory);

    // Supersession: the new entry names the old ones, the old ones point back
    // at it. Both sides are persisted in the same write as the new entry.
    for (const old of supersededEntries) {
      old.supersededBy = memory.id;
      memory.supersedes = [...(memory.supersedes ?? []), old.id];
    }

    if (options?.related?.length) {
      for (const link of options.related) {
        const relatedMemory = this.memoryStore.memories.find((m) => m.id === link.id);
        if (relatedMemory && relatedMemory.id !== memory.id) {
          if (!relatedMemory.related) relatedMemory.related = [];
          if (!relatedMemory.related.find((r) => r.id === memory.id)) {
            relatedMemory.related.push({
              id: memory.id,
              type: link.type === "fixes" ? "related" : "supersedes",
              auto: true,
            });
          }
        }
      }
    }

    this.memoryStore.turnCount++;

    if (this.memoryStore.memories.length > MAX_ENTRIES) {
      this.trackRemovals(() => {
        this.memoryStore.memories = pruneMemories(this.memoryStore.memories);
      });
    }

    if (this.memoryStore.turnCount - this.memoryStore.lastConsolidation >= CONSOLIDATION_INTERVAL) {
      this.trackRemovals(() => {
        this.memoryStore = consolidate(this.memoryStore);
      });
    }

    await this.persist();
    return memory;
  }

  async recall(
    query: string,
    options?: {
      type?: CognitiveMemoryType;
      limit?: number;
      tags?: string[];
      /**
       * Project path for provenance-aware filtering.
       * When set, recall filters to entries with matching projectId;
       * entries without a projectId are unscoped and stay included.
       * Use deriveProjectIdFromCwd(cwd) to produce the normalized form.
       */
      currentProject?: string;
      /**
       * Project scope for recall.
       * - "current" (default when currentProject is set): only include entries
       *   from the current project (entries without a projectId are
       *   unscoped and stay included).
       * - "all": include all entries regardless of project.
       */
      projectScope?: "current" | "all";
      /** Penalize memories from a different session (cross-session contamination guard). */
      currentSessionId?: string;
      /** Number of times a memory was accessed before - higher = more useful. */
      accessBoost?: number;
      /**
       * Minimum share of the query's own weight an entry must match, for a
       * caller whose read has to be justified rather than exhaustive. The
       * injection path passes MEMORY_RECALL_MIN_COVERAGE; a tool caller asking
       * for ranked results leaves it unset, because "the store has nothing on
       * this" and "the best entry is weak" are different answers and only the
       * caller knows which question it asked.
       */
      minCoverage?: number;
      /**
       * Include entries a later memory retired (`supersededBy` set). Default
       * false: a retired fact must not be injected as if it were still live.
       * The flag exists so a caller can show what was retired instead of
       * silently hiding it.
       */
      includeSuperseded?: boolean;
    },
  ): Promise<Array<{ memory: CognitiveMemoryEntry; relevance: number }>> {
    const lowerQuery = query.toLowerCase();
    const queryWords = matchTokens(lowerQuery).filter(
      (word) => !isStopWord(word, QUERY_STOP_WORDS),
    );
    const phrase = queryWords.join(" ");
    const limit = options?.limit ?? 5;

    // Rarity is measured over the live store, once per call: df(w) is the
    // number of entries carrying w, and a matched word weighs ln(1 + N/df). A
    // word no entry carries (df 0) earns the maximum weight, which is what a
    // word the store has never seen should earn. What this buys: a store's
    // common words stop deciding by count, so four of them no longer outweigh
    // the one rare word a question is about.
    const live = this.filterExpired(this.memoryStore.memories);
    const contentTokens = new Map<string, string[]>();
    const documentFrequency = new Map<string, number>();
    for (const memory of live) {
      const tokens = matchTokens(memory.content);
      contentTokens.set(memory.id, tokens);
      for (const token of new Set(tokens)) {
        documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
      }
    }
    const idf = (word: string): number =>
      Math.log(1 + live.length / Math.max(1, documentFrequency.get(word) ?? 1));
    // Only terms the store has ever written can be answered. A query term no
    // entry carries - a brief's filename, a session id, a hyphenated compound
    // the corpus writes as two words - is not part of the question this store
    // can answer, and counting it in the coverage denominator would filter out
    // every entry for a turn whose prompt names its own brief.
    const answerableWords = queryWords.filter((word) => (documentFrequency.get(word) ?? 0) > 0);
    const phraseWeight = answerableWords.reduce((sum, word) => sum + idf(word), 0);
    // A tag stays worth MEMORY_TAG_BONUS_WORDS ordinary terms, measured at the
    // reference document frequency, so the bonus keeps its shipped meaning on
    // the rarity scale.
    const tagBonus = MEMORY_TAG_BONUS_WORDS * Math.log(1 + 1 / MEMORY_REFERENCE_DF_FRACTION);

    const results: Array<{ memory: CognitiveMemoryEntry; relevance: number }> = [];

    for (const memory of live) {
      if (memory.supersededBy && !options?.includeSuperseded) continue;
      if (options?.type && memory.type !== options.type) continue;
      if (options?.tags?.length && !options.tags.some((t) => memory.tags.includes(t))) continue;

      // Project-scoped isolation: skip entries from other projects unless
      // projectScope is "all" or the entry has no projectId (unscoped).
      if (
        options?.currentProject &&
        options?.projectScope !== "all" &&
        memory.projectId &&
        memory.projectId !== options.currentProject
      ) {
        continue;
      }

      const haystack = (contentTokens.get(memory.id) ?? []).join(" ");
      let termMatches = 0;
      if (phrase && haystack.includes(phrase)) {
        // The whole normalized query, in order: the strongest lexical signal
        // the store can offer, so it is scored as every term matched.
        termMatches = phraseWeight;
      } else {
        for (const word of queryWords) {
          if (haystack.includes(word)) termMatches += idf(word);
        }
      }
      // Tags rank, they do not admit: a tag fires whenever the query happens to
      // contain its text, so counting it as evidence would let an entry whose
      // tag is "read" answer every turn that mentions reading.
      let tagMatches = 0;
      for (const tag of memory.tags) {
        if (lowerQuery.includes(tag.toLowerCase())) tagMatches += tagBonus;
      }

      // Whether the entry answered the question, as opposed to sharing one of
      // its words. See MEMORY_RECALL_MIN_COVERAGE: the weights are rarity
      // weights, so a threshold on their sum is met by the store's commonest
      // vocabulary; the share of the query's own weight is not.
      const coverage = phraseWeight > 0 ? Math.min(1, termMatches / phraseWeight) : 0;
      if (options?.minCoverage !== undefined && coverage < options.minCoverage) continue;

      const matches = termMatches + tagMatches;
      const relevance = matches * (0.5 + memory.utility * 0.5);
      if (relevance > 0) {
        // Freshness scoring: penalize stale memories.
        // Half-life of 7 days (604800000ms) - after 7 days, relevance decays by 50%.
        // This ensures recent insights surface above old ones with equal utility.
        const ageMs = Date.now() - memory.timestamp;
        const HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000;
        const freshnessFactor = Math.pow(0.5, ageMs / HALF_LIFE_MS);
        let adjustedRelevance = relevance * (0.4 + 0.6 * freshnessFactor);

        // Context-aware boost for same-project entries (tag-based match)
        if (options?.currentProject && memory.projectId === options.currentProject) {
          adjustedRelevance *= 1.3; // +30% for same-project memories (provenance match)
        }
        // Fallback boost for entries tagged with project path (no projectId)
        if (
          options?.currentProject &&
          !memory.projectId &&
          memory.tags.some((t) => t.includes(options.currentProject!))
        ) {
          adjustedRelevance *= 1.3; // +30% for same-project tag match
        }
        if (options?.currentSessionId && memory.context?.error) {
          // Memories with error context from the current session are highly relevant
          adjustedRelevance *= 1.2;
        }
        if (memory.accessCount > (options?.accessBoost ?? 5)) {
          adjustedRelevance *= 1.15; // +15% for frequently accessed (high utility)
        }
        if (memory.type === "error" || memory.type === "goal") {
          adjustedRelevance *= 1.1; // +10% for error/goal memories (operationally important)
        }

        results.push({ memory, relevance: adjustedRelevance });
      }
    }

    results.sort((a, b) => b.relevance - a.relevance);

    for (const r of results.slice(0, limit)) {
      r.memory.accessCount++;
      r.memory.lastAccessed = Date.now();
    }

    await this.persist();
    return results.slice(0, limit);
  }
}
