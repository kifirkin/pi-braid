/**
 * Session Recall - shared search types, cost bounds, and query-term splitting.
 */

export type SearchBackend = "rg" | "grep" | "node";

export interface FileMatchCount {
  path: string;
  /**
   * Occurrences: matches of the query (single term), or of the file's densest
   * single term (multi-term). A term hit twelve times on one long archive line
   * scores twelve here, not one as a line count did — so a dense archive can
   * outrank a session that merely mentions the term on many sparse lines. On
   * the grep backend this degrades to a line count (grep has no per-file match
   * counter); the rg backend and the node fallback count occurrences.
   */
  count: number;
  /** Occurrences of the whole query as one phrase. Multi-term queries only. */
  phrase?: number;
  /** Distinct query terms this file matches. Multi-term queries only. */
  terms?: number;
  /** Rarity-weighted coverage: Σ 1/(1+df) over the matched terms. */
  score?: number;
  /**
   * Matching lines whose entry carries a user role. Feeds the ranking's role
   * signal: a hit in a user turn outranks the same hit in a tool result.
   * Present only on backends that can test the role (rg, node).
   */
  userHits?: number;
}

/** Distinct terms a multi-term query is split into, in order. */
export function terms(query: string): string[] {
  const seen = new Set<string>();
  for (const term of query.toLowerCase().split(/\s+/)) {
    if (term) seen.add(term);
  }
  return [...seen].slice(0, MAX_QUERY_TERMS);
}

export const MAX_SEARCH_RESULTS = 10;
export const MAX_SNIPPETS_PER_SESSION = 3;

/**
 * Term cap for a multi-term query. Each term costs one pass over the corpus
 * (plus one for the phrase), so an unbounded word count multiplies a ~4 s scan
 * by the number of words. Six words cover the queries the tool is used for;
 * the full query still counts as the phrase, so nothing is widened silently.
 */
export const MAX_QUERY_TERMS = 6;

export function tokenizeQuery(query: string): string[] {
  return terms(query);
}

/**
 * Cost bounds.
 *
 * The measured corpus is ~3,250 session files / 2.3 GB, and every search used
 * to scan all of it once for occurrences and again to tag the role signal.
 * Role only breaks ties, so it is refined on the files that can reach the
 * render window instead of the corpus. The candidate cap is five times the
 * render window: the role boost can only reorder the refined set, so anything
 * outside it can fall but never rise, and five slots per rendered result leaves
 * that reordering room without a corpus pass.
 */
export const ROLE_REFINE_LIMIT = 5 * MAX_SEARCH_RESULTS;

/**
 * A single pathological session file must not dominate a scan or be read whole
 * into memory by the fallback. Set at ~p99.9 of the measured corpus (32.0 MB),
 * so it excludes only the handful of multi-tens-of-MB outliers and leaves the
 * working set untouched.
 */
export const SEARCH_MAX_FILESIZE = "32M";
export const SEARCH_MAX_BYTES = 32 * 1024 * 1024;

/** Phrase candidate files per backend invocation, to stay under ARG_MAX. */
export const PHRASE_PASS_CHUNK = 500;
