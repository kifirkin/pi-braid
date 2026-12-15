/**
 * Session Recall - rg/grep backend search passes and the public search entry
 * points (`searchFiles`, `searchFilesWithInfo`).
 */

import { execFileSync } from "node:child_process";
import {
  PHRASE_PASS_CHUNK,
  ROLE_REFINE_LIMIT,
  SEARCH_MAX_FILESIZE,
  terms,
  type FileMatchCount,
  type SearchBackend,
} from "./types.js";
import { getSearchBackend } from "./paths.js";
import { annotateSingleTerm, mergeTermCounts, rankFileMatches } from "./scoring.js";
import { nodeSearchFiles } from "./node-search.js";

export interface SearchOptions {
  /** Backend timeout in ms (default 10000). */
  timeout?: number;
  /**
   * Cheap ordering (occurrences, recency, project - no role) used to pick the
   * files the role signal refines. Defaults to `rankFileMatches`; the tool
   * passes its four-signal ranker so the candidates match the render order.
   */
  rankCandidates?: (matches: FileMatchCount[]) => FileMatchCount[];
  /** Max files the role pass refines. Defaults to `ROLE_REFINE_LIMIT`. */
  roleLimit?: number;
}

/** Matches plus the cost provenance the caller surfaces in `details`. */
export interface SearchInfo {
  matches: FileMatchCount[];
  /** Backend that produced the matches - `node` is the slow fallback. */
  backend: SearchBackend;
  /** Wall-clock for the search, excluding snippet reads. */
  elapsedMs: number;
  /** Files the role signal was computed for (0 when the backend cannot tag). */
  roleRefined: number;
}

/**
 * A query is matched as terms, not as one literal phrase. `rg -F <query>`
 * requires the words to be adjacent and in order, so a natural multi-word
 * query returns nothing while a single term of it returns the sessions.
 * Requiring every term is no better: multi-word terms scatter across lines and
 * files, so an all-terms filter recalls nothing either. Every term is therefore
 * a match candidate and relevance is decided by ranking: lines carrying the
 * whole phrase, then rarity-weighted term coverage, then hit count.
 */
export async function searchFiles(
  query: string,
  sessionsDir: string,
  opts: SearchOptions = {},
): Promise<FileMatchCount[]> {
  return (await searchFilesWithInfo(query, sessionsDir, opts)).matches;
}

/**
 * The search, with the cost provenance the tool surfaces in its `details`.
 *
 * A single-term query issues one full-corpus backend invocation; an N-term
 * query N (one per term). The phrase and role signals are refined on bounded
 * candidate sets rather than the corpus - see `countPhrase` and
 * `attachUserHits`.
 */
export async function searchFilesWithInfo(
  query: string,
  sessionsDir: string,
  opts: SearchOptions = {},
): Promise<SearchInfo> {
  const timeout = opts.timeout ?? 10000;
  const started = Date.now();
  const backend = getSearchBackend();
  const queryTerms = terms(query);
  const needles = queryTerms.length > 1 ? queryTerms : [query];

  if (backend === "rg" || backend === "grep") {
    if (queryTerms.length <= 1) {
      const matches = countFixed(backend, [query], sessionsDir, timeout);
      if (matches) {
        const refined = attachUserHits(
          backend,
          needles,
          annotateSingleTerm(matches),
          timeout,
          opts,
        );
        return {
          matches: refined.matches,
          backend,
          elapsedMs: Date.now() - started,
          roleRefined: refined.refined,
        };
      }
    } else {
      const merged = countTerms(backend, query, queryTerms, sessionsDir, timeout);
      if (merged) {
        const refined = attachUserHits(backend, needles, merged, timeout, opts);
        return {
          matches: refined.matches,
          backend,
          elapsedMs: Date.now() - started,
          roleRefined: refined.refined,
        };
      }
    }
  }

  // The node fallback reads each file once, so the role count comes free with
  // the occurrence count; no separate pass and nothing to bound.
  const matches = await nodeSearchFiles(query, sessionsDir);
  return { matches, backend: "node", elapsedMs: Date.now() - started, roleRefined: matches.length };
}

/**
 * Occurrence count for the file's role signal: lines that carry the marker and
 * at least one of the query's needles. A line is the granularity a grep-style
 * counter can offer (a match count cannot be split by role in one pass), so
 * this is a line count, not an occurrence count — see `rankSearchResults` for
 * how it is normalised. rg-only: grep has no lookahead, so the node fallback
 * (which has the parsed line) is the only other producer. Returns null when the
 * pass itself failed, so callers keep the ranking rather than lose it.
 */
function countUserLinesFixed(
  needles: string[],
  targets: string[],
  timeout: number,
): Map<string, number> | null {
  if (targets.length === 0) return new Map();
  const alternation = needles.map((p) => `\\Q${quoteForPcre(p)}\\E`).join("|");
  const pattern = `^(?=.*"role":"user").*(?:${alternation})`;
  try {
    const output = execFileSync("rg", ["-P", "-i", "-c", "-e", pattern, ...targets], {
      encoding: "utf-8",
      timeout,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return new Map(parseCountOutput(output).map((h) => [h.path, h.count]));
  } catch (err: any) {
    if (err.status === 1) return new Map();
    return null;
  }
}

/** Escape a term for use inside a `\Q...\E` literal in a PCRE2 pattern. */
function quoteForPcre(term: string): string {
  return term.replace(/\\E/g, "\\E\\\\E\\Q");
}

/**
 * The role signal, refined on a bounded candidate set.
 *
 * Role only breaks ties, so it is computed for the files that can reach the
 * render window: the caller's cheap ordering, truncated to `roleLimit`. Every
 * file outside that set keeps `userHits` undefined, which the ranker reads as a
 * neutral signal - a file ranked below the cutoff can fall once the files above
 * it are refined, never rise. A failed pass leaves the ranking intact rather
 * than losing the matches.
 */
function attachUserHits(
  backend: SearchBackend,
  needles: string[],
  matches: FileMatchCount[],
  timeout: number,
  opts: SearchOptions,
): { matches: FileMatchCount[]; refined: number } {
  if (backend !== "rg") return { matches, refined: 0 };
  const limit = Math.max(0, opts.roleLimit ?? ROLE_REFINE_LIMIT);
  const order = (opts.rankCandidates ?? rankFileMatches)(matches);
  const paths = order.slice(0, limit).map((m) => m.path);
  if (paths.length === 0) return { matches, refined: 0 };
  const userHits = countUserLinesFixed(needles, paths, timeout);
  if (!userHits) return { matches, refined: 0 };
  return {
    matches: matches.map((m) => {
      const hits = userHits.get(m.path);
      return hits === undefined ? m : { ...m, userHits: hits };
    }),
    refined: paths.length,
  };
}

/** rg/grep with the tool's flags; null means "backend failed, try the next". */
function countFixed(
  backend: "rg" | "grep",
  patterns: string[],
  target: string | string[],
  timeout: number,
): FileMatchCount[] | null {
  const targets = Array.isArray(target) ? target : [target];
  const args =
    backend === "rg"
      ? [
          "-i",
          "--count-matches",
          "-F",
          "--max-filesize",
          SEARCH_MAX_FILESIZE,
          ...patterns.flatMap((p) => ["-e", p]),
          ...targets,
        ]
      : [
          "-r",
          "-i",
          "-c",
          "-F",
          "--include=*.jsonl",
          ...patterns.flatMap((p) => ["-e", p]),
          ...targets,
        ];
  try {
    const output = execFileSync(backend, args, {
      encoding: "utf-8",
      timeout,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return parseCountOutput(output);
  } catch (err: any) {
    if (err.status === 1) return [];
    return null;
  }
}

/**
 * One backend pass per term, merged. A file's score is the sum of its matched
 * terms' rarity weights 1/(1+df), so a file matching a term that appears in 2
 * of the corpus's files outranks one matching a term in 24 of them. The phrase
 * is counted by `countPhrase` on the only files that can contain it, so an
 * N-term query costs N corpus passes, not N+1.
 */
function countTerms(
  backend: "rg" | "grep",
  query: string,
  queryTerms: string[],
  sessionsDir: string,
  timeout: number,
): FileMatchCount[] | null {
  const perTerm: Array<Map<string, number>> = [];
  for (const term of queryTerms) {
    const hits = countFixed(backend, [term], sessionsDir, timeout);
    if (!hits) return null;
    perTerm.push(new Map(hits.map((h) => [h.path, h.count])));
  }
  const phrase = countPhrase(backend, query, perTerm, timeout);
  if (!phrase) return null;
  return mergeTermCounts(perTerm, phrase);
}

/**
 * Phrase occurrences, counted only where the phrase can exist.
 *
 * A phrase hit implies every one of its terms matched, so only files in the
 * intersection of the per-term match sets can carry the query as one literal.
 * That intersection is the candidate list - usually tiny (slice 2 measured 0 of
 * 26 files matching both terms of a two-word query), so this is bounded work,
 * not another corpus pass. The counts are identical to a corpus-wide pass
 * because every file outside the intersection scores 0 either way. Returns null
 * so a failed pass still falls through to the node backend.
 */
function countPhrase(
  backend: "rg" | "grep",
  query: string,
  perTerm: Array<Map<string, number>>,
  timeout: number,
): Map<string, number> | null {
  const [first, ...rest] = perTerm;
  if (!first) return new Map();
  const candidates = [...first.keys()].filter((path) => rest.every((files) => files.has(path)));
  const phrase = new Map<string, number>();
  for (let i = 0; i < candidates.length; i += PHRASE_PASS_CHUNK) {
    const chunk = candidates.slice(i, i + PHRASE_PASS_CHUNK);
    const hits = countFixed(backend, [query], chunk, timeout);
    if (!hits) return null;
    for (const h of hits) phrase.set(h.path, h.count);
  }
  return phrase;
}

function parseCountOutput(output: string): FileMatchCount[] {
  return output
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const lastColon = line.lastIndexOf(":");
      return { path: line.slice(0, lastColon), count: parseInt(line.slice(lastColon + 1), 10) };
    });
}
