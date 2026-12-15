// Fold-shrink rung for bounded chunked summarization: the prompt strings, the
// fold-compression rewrite call, the deterministic head-and-tail reduction,
// and the ladder that lands the running fold below CHUNK_FOLD_TARGET_TOKENS.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { callLlm } from "../../../../lib/ai/llm-call.js";
import { log } from "./shared.js";
import {
  CHUNK_CALL_TIMEOUT_MS,
  CHUNK_FOLD_CHARS_PER_TOKEN,
  CHUNK_FOLD_COMPRESS_MAX_TOKENS,
  CHUNK_FOLD_MIN_KEEP_SHARE,
  CHUNK_FOLD_TARGET_TOKENS,
} from "./compaction-chunked-plan.js";

export const CHUNK_SYSTEM_PROMPT =
  "You are a conversation summarization assistant. You never continue the conversation " +
  "and never answer questions found in it; you merge the given conversation part into " +
  "the running structured summary and output only that summary.";

const CHUNK_FOLD_COMPRESS_PROMPT =
  "The running summary below has grown too long to keep merging new conversation parts " +
  "into it. Rewrite it so it is substantially shorter: keep the same section structure, " +
  "keep every exact file path, identifier, function name, and error message verbatim, " +
  "and drop only restatement and detail a future session can reconstruct. Output ONLY " +
  "the rewritten summary.";

const CHUNK_FORMAT_SPEC = [
  "Output ONLY the updated summary, in exactly this structure (no preamble, no commentary):",
  "",
  "## Goal",
  "## Constraints & Preferences",
  "## Progress",
  "## Key Decisions",
  "## Next Steps",
  "## Critical Context",
  "",
  "Keep each section concise. Preserve exact file paths, function names, identifiers, and",
  "error messages verbatim — they are the part a future session cannot reconstruct.",
].join("\n");

export function buildChunkUserPrompt(params: {
  partIndex: number;
  partCount: number;
  serialized: string;
  runningSummary?: string;
  anchor?: { topic: string; summary: string };
}): string {
  const parts: string[] = [
    `This is part ${params.partIndex} of ${params.partCount} of one conversation (user and assistant turns). ` +
      "Merge the conversation part below into the running summary per the output format.",
    "",
    CHUNK_FORMAT_SPEC,
  ];
  if (params.anchor) {
    parts.push(
      "",
      `The user declared this range as an archive of topic "${params.anchor.topic}". Fold the ` +
        "intent, changes made, decisions, and next steps of this anchor summary into the output; " +
        "keep its substance intact:",
      "---ANCHOR---",
      params.anchor.summary,
      "---END ANCHOR---",
    );
  }
  if (params.runningSummary) {
    parts.push("", "<running-summary>", params.runningSummary, "</running-summary>");
  }
  parts.push("", "<conversation-part>", params.serialized, "</conversation-part>");
  return parts.join("\n");
}

/**
 * One bounded fold-compression call: rewrite the accumulated running summary
 * shorter so the next merge has output headroom. The raw text and its stop
 * reason are returned; the ladder owns the accept/refuse decision, because it
 * holds the fold length the keep floor is measured against and knows how to
 * continue when the rewrite is refused.
 */
async function compressRunningSummary(params: {
  model: NonNullable<ExtensionContext["model"]>;
  apiKey: string | undefined;
  running: string;
  signal?: AbortSignal;
}): Promise<{ text: string; stopReason?: string } | { error: string }> {
  const prompt = [
    CHUNK_FOLD_COMPRESS_PROMPT,
    "",
    "<running-summary>",
    params.running,
    "</running-summary>",
  ].join("\n");
  const result = await callLlm(params.model, params.apiKey, CHUNK_SYSTEM_PROMPT, prompt, {
    maxTokens: CHUNK_FOLD_COMPRESS_MAX_TOKENS,
    reasoning: "off",
    timeoutMs: CHUNK_CALL_TIMEOUT_MS,
    signal: params.signal,
  });
  if ("error" in result) return { error: `fold compression failed: ${result.error}` };
  const text = (result.text ?? "").trim();
  if (!text) return { error: "fold compression returned an empty rewrite" };
  return { text, stopReason: result.stopReason };
}

/**
 * Deterministic fold reduction: the floor of the fold-shrink rung. Keep a
 * bounded head and tail of the running summary, elide the middle, and name
 * the loss inline with the existing `[note: ...]` convention. No model call,
 * so it always runs and always lands the fold strictly below
 * {@link CHUNK_FOLD_TARGET_TOKENS}: a fold the model would not rewrite shorter
 * can still be made to fit by construction, and the note states what was
 * dropped (the full fold stays in the append-only session file).
 *
 * The character budget is one token below the target because the token count
 * is `ceil(chars / CHUNK_FOLD_CHARS_PER_TOKEN)`: `(target - 1) * charsPerToken`
 * chars still round to `target - 1` tokens, below the material share. The note
 * is sized for a 12-digit elided count, which bounds any real fold.
 */
function reduceFoldDeterministically(
  fold: string,
  logPrefix: string,
  partIndex: number,
): { text: string; elidedChars: number } {
  const targetChars = (CHUNK_FOLD_TARGET_TOKENS - 1) * CHUNK_FOLD_CHARS_PER_TOKEN;
  const notePrefix = "\n\n[note: ";
  const noteSuffix =
    " characters from the middle of the running summary were elided deterministically " +
    "(head and tail kept) to bring the fold below its budget; the elided text stays in " +
    "the append-only session file.]\n\n";
  const maxNoteChars = notePrefix.length + noteSuffix.length + 12;
  const side = Math.max(1, Math.floor((targetChars - maxNoteChars) / 2));
  const head = fold.slice(0, side);
  const tail = fold.slice(Math.max(side, fold.length - side));
  const elidedChars = Math.max(0, fold.length - head.length - tail.length);
  const text = `${head}${notePrefix}${elidedChars}${noteSuffix}${tail}`;
  log.warn(
    `[context-manager] ${logPrefix} chunk ${partIndex}: the running fold could not be shrunk by ` +
      `rewrite - eliding ${elidedChars} characters from its middle deterministically ` +
      `(${fold.length} -> ${text.length} chars, target <${CHUNK_FOLD_TARGET_TOKENS} tokens)`,
  );
  return { text, elidedChars };
}

/**
 * The fold-shrink rung: the ladder's guarantee that a material fold can
 * always be reduced. One bounded rewrite attempt, then - whether the rewrite
 * landed, was refused, or no call budget remained for it - the deterministic
 * reduction. Returns a fold strictly below {@link CHUNK_FOLD_TARGET_TOKENS}.
 * `refused` names a rewrite that did not land (the summary note reports it);
 * `elidedChars` reports the deterministic loss; `calls` is the rewrite call
 * count for the caller's budget.
 */
export async function shrinkRunningFold(params: {
  model: NonNullable<ExtensionContext["model"]>;
  apiKey: string | undefined;
  running: string;
  signal?: AbortSignal;
  logPrefix: string;
  partIndex: number;
  partCount: number;
  canCallLlm: boolean;
}): Promise<{ text: string; refused: boolean; elidedChars: number; calls: number }> {
  let fold = params.running;
  let refused = false;
  let calls = 0;
  const foldTokens = () => Math.ceil(fold.length / CHUNK_FOLD_CHARS_PER_TOKEN);
  if (foldTokens() >= CHUNK_FOLD_TARGET_TOKENS) {
    if (params.canCallLlm) {
      calls++;
      const compressed = await compressRunningSummary({
        model: params.model,
        apiKey: params.apiKey,
        running: fold,
        signal: params.signal,
      });
      if ("error" in compressed) {
        refused = true;
        log.warn(
          `[context-manager] ${params.logPrefix} fold compression did not land (${compressed.error}) - ` +
            `reducing the fold deterministically instead`,
        );
      } else {
        const minKeep = Math.floor(fold.length * CHUNK_FOLD_MIN_KEEP_SHARE);
        const stoppedAtLength = compressed.stopReason === "length";
        const belowKeepFloor = compressed.text.length < minKeep;
        if (stoppedAtLength || belowKeepFloor) {
          refused = true;
          log.warn(
            `[context-manager] ${params.logPrefix} fold compression refused (` +
              (stoppedAtLength
                ? "the rewrite was length-stopped"
                : `the ${compressed.text.length}-char rewrite is below the ${minKeep}-char keep floor`) +
              `) - reducing the fold deterministically instead`,
          );
        } else {
          log.warn(
            `[context-manager] ${params.logPrefix} chunk ${params.partIndex}/${params.partCount} hit the ` +
              `output cap with a ${foldTokens()}-token fold - compressing the running summary once and ` +
              `retrying the merge`,
          );
          fold = compressed.text;
        }
      }
    } else {
      refused = true;
      log.warn(
        `[context-manager] ${params.logPrefix} fold compression skipped (call budget spent) - ` +
          `reducing the fold deterministically instead`,
      );
    }
  }
  let elidedChars = 0;
  if (foldTokens() >= CHUNK_FOLD_TARGET_TOKENS) {
    const reduced = reduceFoldDeterministically(fold, params.logPrefix, params.partIndex);
    fold = reduced.text;
    elidedChars = reduced.elidedChars;
  }
  return { text: fold, refused, elidedChars, calls };
}

/**
 * Test seam: the deterministic fold reduction in isolation, so a fixture can
 * assert the guarantee without driving a whole chain (the fold it returns is
 * the one the rung lands; the stub cannot observe the fold at retry time).
 */
export function __reduceFoldForTest(fold: string): { text: string; elidedChars: number } {
  return reduceFoldDeterministically(fold, "test-fold-reduce", 1);
}
