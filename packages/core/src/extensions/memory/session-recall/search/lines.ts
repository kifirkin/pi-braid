/**
 * Session Recall - line- and message-level matching for snippets, citations,
 * and archive message hits.
 */

import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { terms } from "./types.js";

/** Distinct query terms present in a message, for ranking message hits. */
export function countTermsInText(text: string, queryTerms: string[]): number {
  const lower = text.toLowerCase();
  let hits = 0;
  for (const term of queryTerms) {
    if (lower.includes(term)) hits++;
  }
  return hits;
}

/**
 * Messages a query matched, all-term hits first (stable, so archive order is
 * kept inside a bucket). A single-term query keeps the plain filter behaviour:
 * the matched messages in their original order.
 */
export function messagesMatchingTerms<T extends { text: string }>(
  messages: T[],
  queryTerms: string[],
): T[] {
  return messages
    .map((msg) => ({ msg, hits: countTermsInText(msg.text, queryTerms) }))
    .filter((candidate) => candidate.hits > 0)
    .sort((a, b) => b.hits - a.hits)
    .map((candidate) => candidate.msg);
}

export async function searchLines(
  query: string,
  filePath: string,
  limit: number,
): Promise<string[]> {
  return (await searchLineHits(query, filePath, limit)).map((hit) => hit.text);
}

/** A matching line with the line number a citation needs. */
export interface LineHit {
  /** 1-based line number in the session file. */
  line: number;
  /** The raw JSONL line, as read. */
  text: string;
  /** Distinct query terms the line carries. */
  hits: number;
}

/**
 * Matching lines with their line numbers, ranked.
 *
 * Ranked the same way as file order: lines carrying more query terms first, and
 * the stable sort keeps the earliest occurrence first inside a tie. The line
 * number is what makes a rendered snippet citable - a passage an agent cannot
 * point back to is a claim, not evidence.
 */
export async function searchLineHits(
  query: string,
  filePath: string,
  limit: number,
): Promise<LineHit[]> {
  const results: LineHit[] = [];
  const queryTerms = terms(query);
  const needles = queryTerms.length > 1 ? queryTerms : [query.toLowerCase()];

  try {
    const content = await readFile(filePath, "utf-8");
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] as string;
      const hits = hitsFor(line, needles);
      if (hits > 0) results.push({ line: i + 1, text: line, hits });
    }
  } catch {
    // Unreadable session file - partial results are still useful for recall.
  }

  // A file can be in the result set on one term alone, so snippet order is
  // ranked the same way as file order: lines matching more terms first, and
  // the stable sort keeps the earliest occurrence first inside a tie.
  if (needles.length <= 1) return results.slice(0, limit);
  return results.sort((a, b) => b.hits - a.hits).slice(0, limit);
}

/**
 * Drop the calling session's own file from a match list.
 *
 * A session that matches its own transcript first is the shape that made the
 * archive unreadable: the agent's current words crowd out the human's earlier
 * ones. The comparison resolves symlinked spellings of the same file, so a
 * match reached through another path cannot slip past it.
 */
export function excludeSessionPath<T extends { path: string }>(
  matches: T[],
  sessionFile: string | null | undefined,
): T[] {
  if (!sessionFile) return matches;
  const target = resolveReal(sessionFile);
  return matches.filter((match) => resolveReal(match.path) !== target);
}

/** A path with its symlinks resolved where it exists, else its lexical form. */
function resolveReal(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

function hitsFor(line: string, needles: string[]): number {
  const lower = line.toLowerCase();
  let hits = 0;
  for (const needle of needles) {
    if (needle && lower.includes(needle)) hits++;
  }
  return hits;
}
