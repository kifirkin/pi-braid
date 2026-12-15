/**
 * Helpers the `search`, `ask` and `batch` actions share: the calling session's
 * file, the corpus-index rebuild command, and batch passage rendering.
 */

import { basename } from "node:path";
import {
  tokenizeQuery,
  searchLineHits,
  dateFromPath,
  messagesMatchingTerms,
  MAX_SNIPPETS_PER_SESSION,
} from "./search.js";
import { extractLineMessages, snippetAround } from "./text-utils.js";

// Helpers the search, ask and batch actions share

/** Passages one `batch` result renders across all its sessions. */
const MAX_BATCH_LINES = 20;

/**
 * The session file this call runs in.
 *
 * A session must never match its own transcript: the current turn's own words
 * are the query, so it would outrank the earlier evidence it is looking for.
 * pi exposes the file on the session manager; the environment carries it for a
 * context without one.
 */
export function callingSessionFile(ctx: unknown): string | null {
  const manager = (
    ctx as
      | {
          sessionManager?: {
            getSessionFile?: () => string | null | undefined;
            sessionFile?: string;
          };
        }
      | undefined
  )?.sessionManager;
  const fromManager = manager?.getSessionFile?.() ?? manager?.sessionFile;
  if (typeof fromManager === "string" && fromManager) return fromManager;
  const fromEnv = process.env.PI_SESSION_FILE;
  return typeof fromEnv === "string" && fromEnv ? fromEnv : null;
}

/**
 * The one command that rebuilds a corpus index, with both paths pinned.
 *
 * Pinned rather than left to the child's environment: a rebuild that reads a
 * different session tree, or writes a different store, answers nothing about
 * the index the caller was refused on. `--sessions` is the directory the drift
 * was measured over, so the two cannot disagree about the population.
 */
export function indexRebuildCommand(sessionsDir: string, indexDir: string): string {
  return (
    `node packages/core/scripts/build-corpus-index.mjs ` +
    `--sessions "${sessionsDir}" --index "${indexDir}"`
  );
}

/**
 * One matched JSONL line as a readable passage, or null when the line carries
 * no message text. A compaction envelope holds many messages in one physical
 * line, so the messages carrying the pattern are preferred over the first.
 */
function linePassage(rawLine: string, query: string): string | null {
  const parsed = extractLineMessages(rawLine);
  const terms = tokenizeQuery(query);
  const shown =
    parsed.isArchive && terms.length > 0
      ? messagesMatchingTerms(parsed.messages, terms)
      : parsed.messages;
  const first = shown[0] ?? parsed.messages[0];
  if (!first) return null;
  const text = snippetAround(first.text, query, 110).replace(/\s+/g, " ").trim();
  return `  [${first.role}] ${text}`;
}

/**
 * Ranked passages across matched sessions: term coverage first, then recency,
 * capped at MAX_BATCH_LINES. One read per session, and only for the sessions
 * the caller's limit already selected.
 */
export async function batchPassages(
  sessions: Array<{ path: string }>,
  pattern: string,
): Promise<string[]> {
  const scored: Array<{ weight: number; when: string; text: string }> = [];
  for (const session of sessions) {
    if (scored.length >= MAX_BATCH_LINES) break;
    const hits = await searchLineHits(pattern, session.path, MAX_SNIPPETS_PER_SESSION);
    for (const hit of hits) {
      const passage = linePassage(hit.text, pattern);
      if (!passage) continue;
      scored.push({
        weight: hit.hits,
        when: dateFromPath(session.path),
        text: `${passage}  \`${basename(session.path)}:${hit.line}\``,
      });
    }
  }
  scored.sort((a, b) => b.weight - a.weight || b.when.localeCompare(a.when));
  return scored.slice(0, MAX_BATCH_LINES).map((entry) => entry.text);
}
