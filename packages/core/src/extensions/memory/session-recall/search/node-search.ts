/**
 * Session Recall - the Node.js fallback scanner used when no ripgrep or grep
 * backend is available.
 */

import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { SEARCH_MAX_BYTES, terms, type FileMatchCount } from "./types.js";
import { walkJsonlFiles } from "./paths.js";
import { annotateSingleTerm, mergeTermCounts } from "./scoring.js";

/** The role marker that classifies a line as a user turn. */
const USER_ROLE_MARKER = '"role":"user"';

export async function nodeSearchFiles(
  query: string,
  sessionsDir: string,
): Promise<FileMatchCount[]> {
  const files = await walkJsonlFiles(sessionsDir);
  const queryTerms = terms(query);
  if (queryTerms.length <= 1) {
    return annotateSingleTerm(await nodeCountFiles(query, files));
  }

  // One read per file carries per-term occurrence counts, phrase occurrences
  // and the role signal, so the fallback does in a single pass what the rg path
  // splits across one backend invocation per term plus the bounded refinements.
  const perTerm = new Map<string, Map<string, number>>(queryTerms.map((t) => [t, new Map()]));
  const phrase = new Map<string, number>();
  const userHits = new Map<string, number>();
  const lowerQuery = query.toLowerCase();
  for (const filePath of files) {
    if (isOversized(filePath)) continue;
    let content: string;
    try {
      content = await readFile(filePath, "utf-8");
    } catch {
      continue;
    }
    let userLines = 0;
    for (const line of content.split("\n")) {
      const lower = line.toLowerCase();
      let hit = false;
      for (const term of queryTerms) {
        const occurrences = countOccurrences(lower, term);
        if (occurrences > 0) {
          const counts = perTerm.get(term)!;
          counts.set(filePath, (counts.get(filePath) ?? 0) + occurrences);
          hit = true;
        }
      }
      if (lowerQuery) {
        const occurrences = countOccurrences(lower, lowerQuery);
        if (occurrences > 0) {
          phrase.set(filePath, (phrase.get(filePath) ?? 0) + occurrences);
          hit = true;
        }
      }
      if (hit && lower.includes(USER_ROLE_MARKER)) userLines++;
    }
    if (userLines > 0) userHits.set(filePath, userLines);
  }
  return mergeTermCounts([...perTerm.values()], phrase).map((m) =>
    userHits.has(m.path) ? { ...m, userHits: userHits.get(m.path) } : m,
  );
}

/** Non-overlapping occurrences of `needle`, matching `rg --count-matches`. */
function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) return count;
    count++;
    from = idx + needle.length;
  }
}

/**
 * Whether a file exceeds the backend cap. The node fallback reads a whole file
 * into memory, so it applies the same bound as rg's `--max-filesize` rather
 * than letting one runaway session define the fallback's memory.
 */
function isOversized(filePath: string): boolean {
  try {
    return statSync(filePath).size > SEARCH_MAX_BYTES;
  } catch {
    return false;
  }
}

/** Occurrence-only scan, used for single-term queries on the node backend. */
async function nodeCountFiles(query: string, files: string[]): Promise<FileMatchCount[]> {
  const results: FileMatchCount[] = [];
  const needle = query.toLowerCase();
  for (const filePath of files) {
    if (isOversized(filePath)) continue;
    try {
      const content = await readFile(filePath, "utf-8");
      let occurrences = 0;
      let userLines = 0;
      for (const line of content.split("\n")) {
        const lower = line.toLowerCase();
        const hits = countOccurrences(lower, needle);
        if (hits > 0) {
          occurrences += hits;
          if (lower.includes(USER_ROLE_MARKER)) userLines++;
        }
      }
      if (occurrences > 0)
        results.push({ path: filePath, count: occurrences, userHits: userLines });
    } catch {
      /* skip bad files */
    }
  }
  return results;
}
