/**
 * Session Recall - file-match scoring and ordering shared by the search
 * backends and the node fallback.
 */

import type { FileMatchCount } from "./types.js";

export function mergeTermCounts(
  perTerm: Array<Map<string, number>>,
  phrase: Map<string, number>,
): FileMatchCount[] {
  const weights = perTerm.map((files) => 1 / (1 + files.size));
  const merged = new Map<string, FileMatchCount>();
  perTerm.forEach((files, i) => {
    for (const [path, count] of files) {
      const entry = merged.get(path) ?? { path, count, terms: 0, score: 0, phrase: 0 };
      entry.count = Math.max(entry.count, count);
      entry.terms = (entry.terms ?? 0) + 1;
      entry.score = (entry.score ?? 0) + weights[i]!;
      merged.set(path, entry);
    }
  });
  const fullCoverage = weights.reduce((sum, w) => sum + w, 0);
  for (const [path, count] of phrase) {
    // A phrase hit implies every term matched, so the entry normally exists.
    const entry = merged.get(path) ?? {
      path,
      count,
      terms: perTerm.length,
      score: fullCoverage,
      phrase: 0,
    };
    entry.phrase = count;
    merged.set(path, entry);
  }
  return [...merged.values()];
}

/** Single-term matches: the phrase is the term, so every hit is a phrase hit. */
export function annotateSingleTerm(matches: FileMatchCount[]): FileMatchCount[] {
  const weight = 1 / (1 + matches.length);
  return matches.map((m) => ({ ...m, phrase: m.count, terms: 1, score: weight }));
}

/**
 * Slice-2 ordering, kept for the term-matching contract and its test: files
 * carrying the whole query as a phrase first, then rarity-weighted term
 * coverage, then occurrences, then path (descending). The production search
 * path routes through `rankSearchResults` (rank.ts), which keeps these two
 * query-shape tiers and places its four-signal blend underneath.
 */
export function rankFileMatches(matches: FileMatchCount[]): FileMatchCount[] {
  return [...matches].sort(
    (a, b) =>
      (b.phrase ?? 0) - (a.phrase ?? 0) ||
      (b.score ?? 0) - (a.score ?? 0) ||
      b.count - a.count ||
      b.path.localeCompare(a.path),
  );
}
