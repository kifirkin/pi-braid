/**
 * The `ask` action of the `session` tool: BM25 over the corpus index with cited
 * turns, fail-closed on a missing or stale index.
 */

import { getSessionsDir, labelFromCwd } from "./search.js";
import { ASK_STALE_REFUSAL_FILES, corpusIndexFreshness, loadCorpusIndex } from "./corpus-index.js";
import {
  askCorpusIndex,
  builtRange,
  formatAskResult,
  formatStaleRefusal,
  MAX_ASK_HITS,
} from "./ask.js";
import { callingSessionFile, indexRebuildCommand } from "./action-helpers.js";
import { positiveLimit } from "./schema.js";

export async function runAskAction(params: any, _ctx: any): Promise<any> {
  if (!params.query) {
    return {
      content: [{ type: "text" as const, text: "action=ask requires 'query' parameter" }],
      details: { error: true, action: "ask" },
    };
  }
  const projectFilter =
    params.project === "all"
      ? null
      : (params.project ?? (_ctx?.cwd ? labelFromCwd(_ctx.cwd) : null));
  const loaded = await loadCorpusIndex(projectFilter ? { project: projectFilter } : {});
  const sessionsDir = getSessionsDir(_ctx);
  if (!loaded.ok) {
    const hint = projectFilter ? ` Pass project=all to query every project's shard.` : "";
    return {
      content: [
        {
          type: "text" as const,
          text:
            `The corpus index cannot answer: ${loaded.reason}.${hint} ` +
            `Index directory: \`${loaded.dir}\`. Build it with ` +
            `\`${indexRebuildCommand(sessionsDir, loaded.dir)}\` (one pass over the ` +
            `session files), then ask again.`,
        },
      ],
      details: {
        error: true,
        action: "ask",
        indexDir: loaded.dir,
        reason: loaded.reason,
        shards: loaded.shards,
      },
    };
  }
  // The answer states its own freshness: a shard is derived data, so
  // the drift is measured rather than assumed away, and past the bound
  // it is a refusal rather than a footnote under the hits.
  const freshness = await corpusIndexFreshness(loaded.shards, sessionsDir, {
    project: projectFilter,
  });
  if (freshness.drift > ASK_STALE_REFUSAL_FILES) {
    const rebuildCommand = indexRebuildCommand(sessionsDir, loaded.dir);
    return {
      content: [
        {
          type: "text" as const,
          text: formatStaleRefusal({
            query: params.query,
            freshness,
            built: builtRange(loaded.shards),
            staleRefusalFiles: ASK_STALE_REFUSAL_FILES,
            rebuildCommand,
          }),
        },
      ],
      details: {
        error: true,
        action: "ask",
        query: params.query,
        indexDir: loaded.dir,
        freshness,
        staleRefusalFiles: ASK_STALE_REFUSAL_FILES,
        rebuildCommand,
      },
    };
  }
  const result = askCorpusIndex(loaded.shards, params.query, {
    project: projectFilter,
    since: params.since ?? null,
    limit: positiveLimit(params.limit) ?? MAX_ASK_HITS,
    excludeSession: callingSessionFile(_ctx),
    freshness,
  });
  return {
    content: [{ type: "text" as const, text: formatAskResult(result) }],
    details: {
      action: "ask",
      answered: result.answered,
      query: params.query,
      terms: result.terms,
      matchedTerms: result.matched_terms,
      unmatchedTerms: result.unmatched_terms,
      hits: result.hits.map((hit) => ({
        project: hit.turn.project,
        session: hit.turn.session,
        sessionId: hit.turn.session_id,
        line: hit.turn.line,
        ts: hit.turn.ts,
        score: Number(hit.score.toFixed(3)),
      })),
      population: result.population,
      freshness,
      indexDir: loaded.dir,
      selfSessionExcluded: result.self_excluded,
    },
  };
}
