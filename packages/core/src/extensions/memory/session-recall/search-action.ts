/**
 * The `search` action of the `session` tool: ranked full-text matches across
 * session files.
 */

import { asyncExists } from "../../../lib/utils/async-fs.js";
import {
  getSessionsDir,
  projectFromPath,
  dateFromPath,
  searchFilesWithInfo,
  searchLineHits,
  excludeSessionPath,
  tokenizeQuery,
  labelFromCwd,
  messagesMatchingTerms,
  MAX_SEARCH_RESULTS,
  MAX_SNIPPETS_PER_SESSION,
} from "./search.js";
import { rankSearchResults } from "./rank.js";
import { extractLineMessages, snippetAround, MAX_ARCHIVE_MESSAGES } from "./text-utils.js";
import { callingSessionFile } from "./action-helpers.js";

export async function runSearchAction(params: any, _ctx: any): Promise<any> {
  if (!params.query) {
    return {
      content: [{ type: "text" as const, text: "action=search requires 'query' parameter" }],
      details: { error: true, action: "search" },
    };
  }
  const sessionsDir = getSessionsDir(_ctx);
  if (!(await asyncExists(sessionsDir))) {
    return {
      content: [{ type: "text" as const, text: "No sessions directory found." }],
      details: { error: true, matchCount: 0 },
    };
  }
  const currentProject = _ctx?.cwd ? labelFromCwd(_ctx.cwd) : undefined;
  const ownSession = callingSessionFile(_ctx);
  // The four-signal ranker also picks the bounded candidate set the
  // role signal is refined on; see search.ts ROLE_REFINE_LIMIT. The
  // caller's own session is dropped before either read, so a session
  // can never match itself (search.ts excludeSessionPath).
  const info = await searchFilesWithInfo(params.query, sessionsDir, {
    rankCandidates: (matches) =>
      rankSearchResults(excludeSessionPath(matches, ownSession), { currentProject }),
  });
  const allMatches = excludeSessionPath(info.matches, ownSession);
  if (allMatches.length === 0) {
    return {
      content: [
        {
          type: "text" as const,
          text: `No sessions found matching "${params.query}". Try fewer, shorter terms -- terms are matched literally, meaning is not.`,
        },
      ],
      details: {
        matchCount: 0,
        query: params.query,
        backend: info.backend,
        elapsedMs: info.elapsedMs,
      },
    };
  }
  // Rank by occurrences, recency, project and role; the top slice is
  // what gets read and rendered. See rank.ts for the blend.
  const fileMatches = rankSearchResults(allMatches, { currentProject }).slice(
    0,
    MAX_SEARCH_RESULTS,
  );
  const results: string[] = [];
  const queryTerms = tokenizeQuery(params.query);
  for (const { path: filePath } of fileMatches) {
    const project = projectFromPath(filePath);
    const date = dateFromPath(filePath);
    const matchLines = await searchLineHits(params.query, filePath, MAX_SNIPPETS_PER_SESSION);
    const snippets: string[] = [];
    let archiveNote = "";
    for (const hit of matchLines) {
      const parsed = extractLineMessages(hit.text);
      // A live line carries one message. A compaction envelope carries
      // the whole archived batch inside its `originals` string, and the
      // one physical line matches if the query is anywhere in that
      // batch — so select the archived messages that contain the query
      // instead of snippetting the first N and dropping the match. Live
      // lines keep line-level semantics: the line matched, so
      // render it without re-testing the extracted text.
      const shown = parsed.isArchive
        ? messagesMatchingTerms(parsed.messages, queryTerms)
        : parsed.messages;
      for (const msg of shown) {
        if (snippets.length >= MAX_SNIPPETS_PER_SESSION) break;
        snippets.push(`  [${msg.role}] L${hit.line}: ${snippetAround(msg.text, params.query)}`);
      }
      if (parsed.isArchive) {
        const parts = [
          `${parsed.totalMessages} archived message${parsed.totalMessages === 1 ? "" : "s"}`,
        ];
        if (typeof parsed.compactedMessages === "number") {
          parts.push(`compacted=${parsed.compactedMessages}`);
        }
        if (typeof parsed.keptMessages === "number") {
          parts.push(`kept=${parsed.keptMessages}`);
        }
        if (parsed.truncated) {
          parts.push(`scanned first ${MAX_ARCHIVE_MESSAGES} (later messages not searched)`);
        }
        archiveNote = `  _(compaction archive: ${parts.join(", ")})_`;
      }
      if (snippets.length >= MAX_SNIPPETS_PER_SESSION) break;
    }
    // An archive whose match sits past the scan cap (or outside the
    // text content) renders the provenance line alone, so the session
    // is never dropped silently. A live file drops when no line
    // matches.
    if (snippets.length === 0 && !archiveNote) continue;
    results.push(
      `**${date}** - \`${project}\`\n` +
        `Session: \`${filePath}\`\n` +
        [...snippets, archiveNote].filter(Boolean).join("\n"),
    );
  }
  if (results.length === 0) {
    return {
      content: [
        {
          type: "text" as const,
          text: `No readable matches found for "${params.query}". Try shorter, more specific terms -- terms are matched literally, not as meaning.`,
        },
      ],
      details: { matchCount: 0 },
    };
  }
  const output =
    `**Search:** "${params.query}" - matched lines from ${results.length} session${results.length > 1 ? "s" : ""}, ranked:\n\n` +
    results.join("\n\n---\n\n");
  return {
    content: [{ type: "text" as const, text: output }],
    details: {
      matchCount: results.length,
      query: params.query,
      backend: info.backend,
      elapsedMs: info.elapsedMs,
      roleRefined: info.roleRefined,
      selfSessionExcluded: Boolean(ownSession),
    },
  };
}
