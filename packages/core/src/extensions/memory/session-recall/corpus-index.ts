/**
 * Session corpus index - the user's own turns, extracted once and stored as a
 * derived population.
 *
 * The transcript corpus is measured in gigabytes while every user message in it
 * is measured in megabytes: the human's words are a fraction of one percent of
 * the archive, and the rest is the agent's own reasoning and tool output. A
 * grep over the archive therefore drowns that fraction in noise, and no tool
 * reads it as a population. This module is the population: one row per user
 * turn, carrying the session file, the session id, the project label, the entry
 * timestamp, the line number in the session file, and the text as typed.
 *
 * Derived, never authoritative: every shard is rebuildable from the session
 * files alone. One shard per project under `corpusIndexDir()`, so a query can
 * read one project or all of them without walking a transcript tree.
 *
 * Two properties the readers depend on:
 *
 *  - **Fail closed.** A shard is accepted whole or not at all. A manifest that
 *    does not parse, a format this build does not know, a row count that
 *    disagrees with the manifest, or a row that does not parse makes the shard
 *    UNREADABLE - the caller must say it cannot answer rather than answer from
 *    half a store. `loadCorpusIndex` reports which shard and which defect.
 *  - **Excluded by construction.** Only `message` entries with role `user`
 *    contribute text. Assistant turns, tool calls, tool results and
 *    extension-injected `custom_message` entries never enter a row, so no key,
 *    no tool argument and no environment value can be retrieved from the index.
 *    Tool results arrive as user-role messages with no text block, so the text
 *    filter drops them without a role list.
 *
 * What is NOT indexed: the compaction archives under `<session dir>/archives/`.
 * An envelope there is a second copy of messages the session body already
 * carries (writeOriginalsArchive stores the pre-compaction originals), so
 * indexing both would count the same words twice.
 *
 * The module is split into three sibling parts and re-exported here; this path
 * stays the public entry:
 *  - `corpus-index-format.ts` holds the shard format: constants, turn and
 *    manifest types, shard naming (`shardSlug`, `shardPath`) and user-turn
 *    extraction (`extractUserTurns`).
 *  - `corpus-index-read.ts` holds the fail-closed reader (`readShard`,
 *    `loadCorpusIndex`), the drift measure (`corpusIndexFreshness`) and the
 *    drift bound (`ASK_STALE_REFUSAL_FILES`, moved only by
 *    `setAskStaleRefusalFiles`).
 *  - `corpus-index-build.ts` holds the incremental writer (`buildCorpusIndex`).
 */

export {
  CORPUS_INDEX_FORMAT,
  CorpusShardError,
  shardSlug,
  shardPath,
  sessionIdFromPath,
  extractUserTurns,
} from "./corpus-index-format.js";
export type {
  CorpusTurn,
  CorpusShardFile,
  CorpusShardManifest,
  LoadedShard,
  CorpusLoad,
  BuildOptions,
  BuildReport,
  ExtractOptions,
} from "./corpus-index-format.js";

export {
  readShard,
  loadCorpusIndex,
  ASK_STALE_REFUSAL_FILES,
  setAskStaleRefusalFiles,
  corpusIndexFreshness,
} from "./corpus-index-read.js";
export type { CorpusFreshness } from "./corpus-index-read.js";

export { buildCorpusIndex } from "./corpus-index-build.js";
