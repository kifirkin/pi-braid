/**
 * Shared types of the session corpus ask: the hit, result and option shapes
 * passed between retrieval (`ask.ts`) and rendering (`ask-format.ts`).
 */

import type { CorpusFreshness, CorpusTurn } from "./corpus-index.js";

export interface AskHit {
  turn: CorpusTurn;
  score: number;
  /** Query terms this turn carries. */
  matched: string[];
}

export interface AskResult {
  query: string;
  /** Query terms after the function-word filter. */
  terms: string[];
  /** Terms that occur in the searched population. */
  matched_terms: string[];
  /** Terms that occur nowhere in the searched population. */
  unmatched_terms: string[];
  hits: AskHit[];
  /** Whether the index could answer at all (at least one hit). */
  answered: boolean;
  population: {
    turns: number;
    sessions: number;
    projects: string[];
    /** Oldest and newest shard build time in the population. */
    built_oldest: string;
    built_newest: string;
    shards: number;
  };
  freshness: CorpusFreshness;
  filters: { project: string | null; since: string | null };
  /** True when the caller's own session was withheld from the results. */
  self_excluded: boolean;
}

export interface AskOptions {
  /** Project label filter; null reads every shard the store loaded. */
  project?: string | null;
  /** Inclusive lower bound on the turn's date (YYYY-MM-DD). */
  since?: string | null;
  limit?: number;
  /** Session file never returned to itself. */
  excludeSession?: string | null;
  freshness: CorpusFreshness;
}
