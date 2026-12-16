/**
 * Session Recall - analyze functions
 *
 * Multi-session LLM analysis. For each session file:
 *   1. Parse JSONL → extract structured events
 *   2. Compress to 1-2K token summary
 *   3. Feed all summaries + question to the LLM
 *   4. Return analysis as structured text + details
 *
 * Supports progressive batching for large sample sizes.
 *
 * The module is split into two sibling parts and re-exported here; this path
 * stays the public entry:
 *  - `analyze-events.ts` holds the event types (`SessionEvent`,
 *    `SessionSummary`) and the JSONL line extractor (`extractEvent`) with its
 *    whisper and text helpers (`truncate`).
 *  - `analyze-digest.ts` holds `summarizeSession` and the bounded compressed
 *    digest (`buildCompressedSummary`, the caps and the per-section renderers).
 */

import type { SessionSummary } from "./analyze-events.js";
import * as import_textUtils from "./text-utils.js";

const estimateTokens = import_textUtils.estimateTokens;

export type { SessionEvent, SessionSummary } from "./analyze-events.js";
export { summarizeSession } from "./analyze-digest.js";

// Analysis prompt

export const ANALYZE_SYSTEM_PROMPT = `You are analyzing pi coding assistant sessions. You will receive compressed summaries of multiple sessions and a question about them.

For each session, provide:
1. What the session accomplished
2. Key patterns in tool usage or behavior
3. Any notable failures or errors
4. How the session outcome relates to the question

Then synthesize across sessions to answer the question. Be specific and reference session dates and paths.`;

// Batch analysis

/**
 * Build a single text block from multiple session summaries, sized to fit
 * within a token budget. Returns the combined text and whether it was windowed.
 */
export function buildAnalysisInput(
  summaries: SessionSummary[],
  question: string,
  tokenBudget: number,
): { text: string; windowed: boolean } {
  const parts: string[] = [];

  parts.push("# Session Analysis\n");
  parts.push(`## Question\n\n${question}\n`);
  parts.push(`## Sessions (${summaries.length})\n`);

  for (const s of summaries) {
    parts.push(s.compressed);
    parts.push("---\n");
  }

  const fullText = parts.join("\n");
  const fullTokens = estimateTokens(fullText);

  if (fullTokens <= tokenBudget) {
    return { text: fullText, windowed: false };
  }

  // Need to window: include as many full summaries as fit, then note the rest
  const windowedParts: string[] = [];
  windowedParts.push("# Session Analysis (windowed)\n");
  windowedParts.push(`## Question\n\n${question}\n`);
  windowedParts.push(`## Sessions (${summaries.length} total, showing partial)\n`);

  let currentTokens = estimateTokens(windowedParts.join("\n"));
  let includedCount = 0;

  for (const s of summaries) {
    const summaryTokens = estimateTokens(s.compressed + "\n---\n");
    if (currentTokens + summaryTokens > tokenBudget) break;
    windowedParts.push(s.compressed);
    windowedParts.push("---\n");
    currentTokens += summaryTokens;
    includedCount++;
  }

  if (includedCount < summaries.length) {
    windowedParts.push(
      `\n[... ${summaries.length - includedCount} session(s) omitted due to length ...]\n`,
    );
  }

  return { text: windowedParts.join("\n"), windowed: true };
}
