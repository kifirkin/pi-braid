/**
 * Session Recall - public search API, re-exported from its parts.
 */

export type { SearchBackend, FileMatchCount } from "./types.js";
export {
  MAX_SEARCH_RESULTS,
  MAX_SNIPPETS_PER_SESSION,
  MAX_QUERY_TERMS,
  tokenizeQuery,
  ROLE_REFINE_LIMIT,
  SEARCH_MAX_FILESIZE,
} from "./types.js";
export type { SessionsDirContext } from "./paths.js";
export {
  getSessionsDir,
  projectFromPath,
  labelFromCwd,
  pathMatchesProject,
  dateFromPath,
  getSearchBackend,
  walkJsonlFiles,
} from "./paths.js";
export { rankFileMatches } from "./scoring.js";
export type { SearchOptions, SearchInfo } from "./backends.js";
export { searchFiles, searchFilesWithInfo } from "./backends.js";
export {
  countTermsInText,
  messagesMatchingTerms,
  searchLines,
  searchLineHits,
  excludeSessionPath,
} from "./lines.js";
export type { LineHit } from "./lines.js";
