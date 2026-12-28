// Bounded chunked summarization: packs whole tool-batch units into chunks by
// serialized size (<=CHUNK_COUNT_MAX chunks per pass; larger spans take a bounded
// prefix and the caller keeps the unsummarized remainder live), merges with the
// previous summary fold, recovers length-stops via fold-shrink or unit split,
// and covers failed chunks with a bounded deterministic extract. Call budget:
// CHUNK_SPLIT_CALL_BUDGET. Parts: compaction-chunked-plan.ts,
// compaction-chunked-fold.ts, compaction-chunked-recovery.ts.

export {
  CHUNK_FOLD_MATERIAL_SHARE,
  CHUNK_MAX_MESSAGES,
  CHUNK_INPUT_TOKEN_FRACTION,
  CHUNK_MIN_INPUT_TOKENS,
  CHUNK_SUMMARY_MAX_TOKENS,
  CHUNK_FOLD_COMPRESS_MAX_TOKENS,
  CHUNK_FOLD_MIN_KEEP_SHARE,
  CHUNK_FOLD_TARGET_TOKENS,
  CHUNK_FOLD_CHARS_PER_TOKEN,
  CHUNK_COUNT_MAX,
  CHUNK_CALL_TIMEOUT_MS,
  CHUNK_SPLIT_CALL_BUDGET,
  groupIntoUnits,
  planChunkBudget,
  planChunks,
  serializeSpanForChunk,
  estimateSerializedSpanTokens,
  findPreviousSummary,
} from "./compaction-chunked-plan.js";
export { __reduceFoldForTest } from "./compaction-chunked-fold.js";
export {
  CHUNK_RETRY_DEFAULT_ATTEMPTS,
  CHUNK_RETRY_ENV_NAME,
  CHUNK_RETRY_BACKOFF_MS,
  CHUNK_DETERMINISTIC_MIN_MESSAGES,
  CHUNK_SPLIT_EMPTY_MAX_DEPTH,
  CHUNK_DETERMINISTIC_CHARS_PER_MESSAGE,
  CHUNK_DETERMINISTIC_MIN_CHARS,
  CHUNK_DETERMINISTIC_MAX_CHARS,
  resolveArchiveChunkRetryAttempts,
  __setChunkRetrySleepForTest,
  createChunkSummaryRunCache,
  buildDeterministicChunkExtract,
  type ChunkSummaryRunCacheEntry,
  type ChunkSummaryRunCache,
} from "./compaction-chunked-recovery.js";

export { summarizeSpanInChunks } from "./compaction-chunked-model.js";
export {
  __setChunkedSummaryFailureForTest,
  type ChunkedSummaryResult,
  type ChunkedSummaryError,
} from "./compaction-chunked-route.js";
