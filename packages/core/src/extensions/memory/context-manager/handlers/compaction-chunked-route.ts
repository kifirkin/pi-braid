// Shapes and model routing for bounded chunked summarization: the result and
// error types, the test seam for forced summary-cap failures, and the
// utilityModel-then-session summarizer candidate list.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import { resolveUtilityModel } from "../../../../lib/ai/model-resolver.js";

export interface ChunkedSummaryResult {
  summary: string;
  chunkCount: number;
  /** Total messages passed in `span`. */
  spanMessages: number;
  /** Serialized estimated tokens of the covered span messages. */
  spanTokens: number;
  /** Number of leading `span` messages this pass's summary covers. */
  coveredMessages: number;
  /** True when `span` needed more than CHUNK_COUNT_MAX chunks and only a prefix was summarized. */
  partial: boolean;
  /** Total chunks the whole `span` would have required. */
  totalPlannedChunks: number;
  usage: Usage | undefined;
  /** Parts the model could not summarize that the bounded deterministic
   * extract covered instead of failing the cycle. */
  deterministicFallbackParts?: number[];
  /** Chunks whose text came from a model call (0 when every chunk fell back
   * to the deterministic extract). */
  modelSummarizedChunks?: number;
  /** True when the configured utilityModel failed and the session model ran
   * the chain instead. */
  usedFallbackModel?: boolean;
}

/** Error variant of the chunked summary. failureClass marks the cycle's
 * failure class where the chunked path itself knows it (summary-cap, or a
 * chunk the bounded path could not cover at all); callers route on it instead
 * of re-parsing the text. */
export interface ChunkedSummaryError {
  error: string;
  failureClass?: "summary-cap" | "chunk-unrecoverable";
}

/**
 * Test seam: force the chunked summary to report a class without running the
 * chain. Mirrors the codebase's other __set*ForTest seams. The controller's
 * never-block rung (the deterministic cut after a bounded summarizer failure)
 * is otherwise unreachable from a test: the length-stop ladder completes a
 * chain in-process instead of failing the cycle.
 */
let forcedFailureForTest: "summary-cap" | null = null;
export function __setChunkedSummaryFailureForTest(failure: "summary-cap" | null): void {
  forcedFailureForTest = failure;
}

export function getForcedFailureForTest(): "summary-cap" | null {
  return forcedFailureForTest;
}

/**
 * Summarizer candidates in priority order: the configured utilityModel role
 * first, then the session model. Deduplicated by provider/id so an unset role
 * or one pointing at the session model leaves the single-candidate default
 * behavior unchanged.
 */
export function summarizerCandidates(
  ctx: ExtensionContext,
): Array<NonNullable<ExtensionContext["model"]>> {
  let utility: ExtensionContext["model"] | undefined;
  try {
    utility = resolveUtilityModel(ctx);
  } catch {
    utility = undefined;
  }
  const list: Array<NonNullable<ExtensionContext["model"]>> = [];
  const seen = new Set<string>();
  for (const model of [utility, ctx.model]) {
    if (!model) continue;
    const key = `${model.provider ?? ""}/${model.id ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(model);
  }
  return list;
}
