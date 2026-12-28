// Chunk planning for bounded chunked summarization: the sizing constants, the
// unit grouping that keeps an assistant tool call glued to its tool results,
// the chunk packer under the input and message caps, and the previous-summary
// lookup a new compaction entry must carry forward.

/**
 * Fixed token estimate per image block when sizing chunks. Serialized chunk
 * text renders an image as `[image]` (never raw base64), and this allowance
 * keeps the input budget honest for vision tokens alongside that text.
 */
export const CHUNK_IMAGE_TOKEN_ESTIMATE = 1_200;

/** Max chars of one serialized message line before truncation (matches pi-core). */
export const CHUNK_MESSAGE_MAX_CHARS = 2_000;

/** Serialize one message exactly as it appears in an LLM chunk request line. */
export function serializeMessageForChunk(message: unknown): string {
  const m = message as {
    role?: string;
    content?: unknown;
    toolName?: string;
  };
  const role = m?.role ?? "unknown";
  let text = "";
  if (typeof m?.content === "string") {
    text = m.content;
  } else if (Array.isArray(m?.content)) {
    text = (
      m.content as Array<{
        type?: string;
        text?: string;
        name?: string;
        arguments?: unknown;
      }>
    )
      .map((c) => {
        if (c?.type === "text" && typeof c.text === "string") return c.text;
        if (c?.type === "toolCall")
          return `[tool call: ${c.name ?? "?"} ${JSON.stringify(c.arguments ?? {}).slice(0, 400)}]`;
        if (c?.type === "image") return "[image]";
        return `[${c?.type ?? "block"}]`;
      })
      .join("\n");
  }
  if (role === "toolResult") {
    text = `[tool result: ${m.toolName ?? "?"}] ${text}`;
  }
  if (text.length > CHUNK_MESSAGE_MAX_CHARS) {
    text = `${text.slice(0, CHUNK_MESSAGE_MAX_CHARS)}…[truncated]`;
  }
  return `${role}: ${text}`;
}

/**
 * Serialize a chunk's messages for the summarizer (the exact function used
 * when building chunk prompts). Shared with the planner so size estimates and
 * request text cannot drift apart.
 */
export function serializeSpanForChunk(messages: readonly unknown[]): string {
  return messages.map(serializeMessageForChunk).join("\n");
}

function countImageBlocks(message: unknown): number {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return 0;
  let count = 0;
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: string }).type === "image")
      count++;
  }
  return count;
}

/** Serialized-size token estimate for one message (never raw base64/tool output). */
export function estimateSerializedMessageTokens(message: unknown): number {
  const lineTokens = Math.ceil(serializeMessageForChunk(message).length / 4);
  return lineTokens + countImageBlocks(message) * CHUNK_IMAGE_TOKEN_ESTIMATE;
}

/** Estimated tokens of the serialized chunk request lines for `messages`. */
export function estimateSerializedSpanTokens(messages: readonly unknown[]): number {
  let tokens = 0;
  for (let i = 0; i < messages.length; i++) {
    tokens += estimateSerializedMessageTokens(messages[i]) + (i > 0 ? 1 : 0);
  }
  return tokens;
}

/**
 * A fold this large (as a share of the merge budget) is a plausible cause of a
 * length-stop on its own: at a quarter of the budget the accumulated summary
 * can consume the whole generation before the new part is merged in. Below
 * the share the fold cannot be the reason, so the ladder goes straight to the
 * unit split.
 */
export const CHUNK_FOLD_MATERIAL_SHARE = 0.25;

/** Max messages in one summarization call's chunk. */
export const CHUNK_MAX_MESSAGES = 60;

/**
 * Per-call input cap as a share of the context window. The call must coexist
 * with its own output budget and the rest of the request pipeline inside the
 * window; a quarter of the window keeps the serialized chunk an order below
 * the request clamp for every realistic window.
 */
export const CHUNK_INPUT_TOKEN_FRACTION = 0.25;

/** Floor for the per-call input cap so tiny windows still get usable chunks. */
export const CHUNK_MIN_INPUT_TOKENS = 8192;

/** Fixed output budget per chunk call (a chunk summary is a bounded artifact).
 *
 * Raised from 4096: a dense 60-message chunk is ~23.6K input tokens of
 * preserved paths, identifiers, and error text to fold into a running
 * summary; 4096 output tokens is smaller than that demand for exactly the
 * spans this path serves, so the cap fired deterministically on the live
 * 750-message range archive. 8192 keeps the per-call total (input <= a
 * quarter-window + this output + pipeline overhead) far under the request
 * clamp for every realistic window while roughly doubling the summary
 * headroom. A raised constant moves the threshold; the mechanism that
 * removes the failure class is the length-stop ladder in summarizeSpanInChunks
 * (fold compression, then unit split, then partial acceptance).
 */
export const CHUNK_SUMMARY_MAX_TOKENS = 8192;

/**
 * Output budget for one fold-compression rewrite. A rewrite is not a merge: it
 * must only shrink the running summary while preserving structure and verbatim
 * identifiers, so its budget stays far below the merge budget - a 2048-token
 * fold leaves the 8192-token merge ample output headroom.
 */
export const CHUNK_FOLD_COMPRESS_MAX_TOKENS = 2048;

/**
 * A fold-compression rewrite is accepted only when it is not itself
 * length-stopped AND keeps at least this share of the running fold. A shorter
 * rewrite either dropped most of the fold or was cut by its own output budget
 * (a length stop consumed as success is exactly the silent loss the acceptance
 * rung's length rule closes one rung later). A refused rewrite keeps the fold
 * and falls through to the unit split.
 */
export const CHUNK_FOLD_MIN_KEEP_SHARE = 0.5;

/**
 * Token count at which the running fold is treated as the cause of a
 * length-stop: at or above it the accumulated summary can consume the whole
 * merge generation on its own. The fold-shrink rung must leave the fold
 * STRICTLY below this count before the merge is retried, or the same
 * length-stop repeats and the cycle burns its call budget without shrinking
 * the fold. Named once here; both the discriminator and the deterministic
 * reduction read it.
 */
export const CHUNK_FOLD_TARGET_TOKENS = Math.floor(
  CHUNK_SUMMARY_MAX_TOKENS * CHUNK_FOLD_MATERIAL_SHARE,
);

/** Chars per token used to compare a fold's length against the token target. */
export const CHUNK_FOLD_CHARS_PER_TOKEN = 4;

/** Hard ceiling on chunk count; beyond it the caller falls back to pi-core. */
export const CHUNK_COUNT_MAX = 16;

/** Per-call timeout: bounded input + fixed output must settle far below it. */
export const CHUNK_CALL_TIMEOUT_MS = 180_000;

/**
 * Hard bound on total callLlm invocations across one summarizeSpanInChunks
 * run, split retries included. The base chain is <=
 * CHUNK_COUNT_MAX calls; every capped chunk adds its halves to the worklist,
 * so without a stated bound a pathological all-cap span recurses
 * unbounded. Exceeding the budget returns the honest summary-cap failure
 * (no fall-through); the compaction retry ladder owns the next move.
 */
export const CHUNK_SPLIT_CALL_BUDGET = 64;

export interface SpanChunk {
  messages: unknown[];
  estimatedTokens: number;
}

/**
 * Group a span's messages into units that must not be split across chunks: an
 * assistant message carrying toolCall blocks is glued to every immediately
 * following toolResult message, so a call and its results stay in one chunk
 * (a chunk boundary between them would produce summaries that reference
 * results they never saw).
 */
export function groupIntoUnits(messages: readonly unknown[]): unknown[][] {
  const units: unknown[][] = [];
  let i = 0;
  while (i < messages.length) {
    const message = messages[i] as { role?: string; content?: unknown } | undefined;
    const hasToolCalls =
      message?.role === "assistant" &&
      Array.isArray(message.content) &&
      message.content.some(
        (c: { type?: string }) => c && typeof c === "object" && c.type === "toolCall",
      );
    if (!hasToolCalls) {
      units.push([messages[i]]);
      i++;
      continue;
    }
    const unit: unknown[] = [messages[i]];
    i++;
    while (i < messages.length) {
      const next = messages[i] as { role?: string } | undefined;
      if (next?.role !== "toolResult") break;
      unit.push(next);
      i++;
    }
    units.push(unit);
  }
  return units;
}

export interface ChunkBudgetPlan {
  /** At most CHUNK_COUNT_MAX chunks from the front of the span. */
  chunks: SpanChunk[];
  /** How many chunks the whole span would need before prefix truncation. */
  totalChunks: number;
  /** Number of leading span messages covered by `chunks`. */
  coveredMessages: number;
  /** Estimated serialized tokens of the covered prefix. */
  coveredEstimatedTokens: number;
  /** True when the span needs more than CHUNK_COUNT_MAX chunks (prefix taken). */
  partial: boolean;
}

/**
 * Pack whole tool-batch units by SERIALIZED request sizes under the per-call
 * token cap and per-chunk message cap, then take at most CHUNK_COUNT_MAX
 * chunks for this bounded pass. Never returns null for a large span: when a
 * span exceeds CHUNK_COUNT_MAX chunks, `partial` is true and `chunks` covers
 * the first `coveredMessages` messages, leaving the unsummarized remainder to
 * stay verbatim in live context via the caller's `firstKeptEntryId`.
 */
export function planChunkBudget(
  messages: readonly unknown[],
  contextWindow: number,
): ChunkBudgetPlan {
  if (!Array.isArray(messages) || messages.length === 0) {
    return {
      chunks: [],
      totalChunks: 0,
      coveredMessages: 0,
      coveredEstimatedTokens: 0,
      partial: false,
    };
  }
  const cap = Math.max(
    CHUNK_MIN_INPUT_TOKENS,
    Math.floor(contextWindow * CHUNK_INPUT_TOKEN_FRACTION),
  );
  const units = groupIntoUnits(messages);
  const unitTokens = units.map((u) => estimateSerializedSpanTokens(u));
  const allChunks: SpanChunk[] = [];
  let current: unknown[] = [];
  let currentTokens = 0;
  for (let i = 0; i < units.length; i++) {
    const unit = units[i]!;
    const tokens = unitTokens[i]!;
    const tooManyMessages = current.length > 0 && current.length + unit.length > CHUNK_MAX_MESSAGES;
    const tooManyTokens = current.length > 0 && currentTokens + tokens > cap;
    if (tooManyMessages || tooManyTokens) {
      allChunks.push({ messages: current, estimatedTokens: currentTokens });
      current = [];
      currentTokens = 0;
    }
    current = current.concat(unit);
    currentTokens += tokens;
    if (currentTokens > cap) {
      // Oversized single unit alone in its chunk: keep whole (never split a tool batch).
      allChunks.push({ messages: current, estimatedTokens: currentTokens });
      current = [];
      currentTokens = 0;
    }
  }
  if (current.length > 0) allChunks.push({ messages: current, estimatedTokens: currentTokens });

  const chunks = allChunks.slice(0, CHUNK_COUNT_MAX);
  const coveredMessages = chunks.reduce((sum, c) => sum + c.messages.length, 0);
  const coveredEstimatedTokens = chunks.reduce((sum, c) => sum + c.estimatedTokens, 0);
  return {
    chunks,
    totalChunks: allChunks.length,
    coveredMessages,
    coveredEstimatedTokens,
    partial: allChunks.length > CHUNK_COUNT_MAX,
  };
}

/**
 * Pack chunks for one bounded pass (at most CHUNK_COUNT_MAX, non-null for any
 * non-empty input). Use `planChunkBudget` when the partial boundary or total
 * chunk count is needed alongside the chunks.
 */
export function planChunks(messages: readonly unknown[], contextWindow: number): SpanChunk[] {
  return planChunkBudget(messages, contextWindow).chunks;
}

/**
 * The previous compaction summary on the current branch — the substance a new
 * compaction entry supersedes and therefore must carry forward (older
 * compaction entries project to empty in the canonical context, so a summary
 * that drops it erases everything the branch compacted before). Returns
 * undefined when the branch has no non-empty compaction summary.
 */
export function findPreviousSummary(
  branch: ReadonlyArray<{ type?: string; summary?: unknown }>,
): string | undefined {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry?.type === "compaction" && typeof entry.summary === "string" && entry.summary.trim()) {
      return entry.summary;
    }
  }
  return undefined;
}
