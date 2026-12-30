/**
 * Pure protocol helpers for the `subagent` tool: incremental NDJSON parsing,
 * assistant text/usage extraction, bounded output shaping, and the compact
 * completion wake message.
 */

import type { SubagentStatus } from "./types.js";

export const DEFAULT_MODEL = "commandcode/deepseek/deepseek-v4.1-flash";
export const DEFAULT_TOOLS = "read,bash,edit,write,grep,find,ls";
export const DEFAULT_THINKING = "low";
export const DEFAULT_TIMEOUT_MS = 900_000;
export const MAX_TIMEOUT_MS = 3_600_000;
export const MAX_OUTPUT_CHARS = 6000;
export const WAKE_SUMMARY_MAX_CHARS = 2000;
export const STDERR_TAIL_MAX_CHARS = 8192;
export const MAX_LINE_CHARS = 2_000_000;

export interface AssistantUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  seen: boolean;
}

export interface NdjsonParser {
  push(chunk: string): void;
  flush(): void;
}

/**
 * Parse newline-delimited JSON across arbitrary chunk boundaries. Oversize
 * lines are dropped whole (the buffer never grows past MAX_LINE_CHARS), and a
 * malformed line is ignored rather than failing the run.
 */
export function createNdjsonParser(
  onEvent: (event: Record<string, unknown>) => void,
): NdjsonParser {
  let buffer = "";
  let skipping = false;

  const emit = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        onEvent(parsed as Record<string, unknown>);
      }
    } catch {
      // A partial or non-JSON line is not an event; ignore it.
    }
  };

  return {
    push(chunk: string): void {
      let start = 0;
      for (;;) {
        const newline = chunk.indexOf("\n", start);
        const part = newline === -1 ? chunk.slice(start) : chunk.slice(start, newline);
        if (skipping) {
          if (newline === -1) return;
          skipping = false;
          start = newline + 1;
          continue;
        }
        if (buffer.length + part.length > MAX_LINE_CHARS) {
          buffer = "";
          if (newline === -1) {
            skipping = true;
            return;
          }
          start = newline + 1;
          continue;
        }
        buffer += part;
        if (newline === -1) return;
        const line = buffer;
        buffer = "";
        emit(line);
        start = newline + 1;
      }
    },
    flush(): void {
      if (buffer) emit(buffer);
      buffer = "";
      skipping = false;
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Extract readable text from a pi message's content. */
export function extractMessageText(message: unknown): string {
  if (!isRecord(message)) return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
    else if (typeof block.text === "string" && block.type === undefined) parts.push(block.text);
  }
  return parts.join("");
}

/** Extract token and cost usage from a pi assistant message. */
export function extractMessageUsage(message: unknown): {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  seen: boolean;
} {
  if (!isRecord(message) || !isRecord(message.usage)) {
    return { inputTokens: 0, outputTokens: 0, costUsd: 0, seen: false };
  }
  const usage = message.usage;
  const input = typeof usage.input === "number" ? usage.input : 0;
  const output = typeof usage.output === "number" ? usage.output : 0;
  let cost = 0;
  if (typeof usage.cost === "number") cost = usage.cost;
  else if (isRecord(usage.cost) && typeof usage.cost.total === "number") cost = usage.cost.total;
  return { inputTokens: input, outputTokens: output, costUsd: cost, seen: true };
}

export interface EventAccumulator {
  push(event: Record<string, unknown>): void;
  snapshot(): {
    text: string;
    usage: AssistantUsage;
    assistantMessages: number;
  };
}

/**
 * Accumulate the last assistant message's text and summed usage from
 * `message_end` events. Non-message events and non-assistant roles are
 * ignored.
 */
export function createEventAccumulator(): EventAccumulator {
  let text = "";
  const usage: AssistantUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0, seen: false };
  let assistantMessages = 0;

  return {
    push(event: Record<string, unknown>): void {
      if (event.type !== "message_end") return;
      const message = event.message;
      if (!isRecord(message) || message.role !== "assistant") return;
      assistantMessages += 1;
      const extracted = extractMessageText(message);
      if (extracted.trim()) text = extracted;
      const messageUsage = extractMessageUsage(message);
      if (messageUsage.seen) {
        usage.inputTokens += messageUsage.inputTokens;
        usage.outputTokens += messageUsage.outputTokens;
        usage.costUsd += messageUsage.costUsd;
        usage.seen = true;
      }
    },
    snapshot() {
      return { text, usage: { ...usage }, assistantMessages };
    },
  };
}

/** Truncate with a marker: first ~4000 and last ~1500 chars inside the 6000 budget. */
export function truncateAssistantText(text: string, maxChars = MAX_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  const headLen = Math.min(4000, Math.max(0, Math.floor(maxChars * 0.65)));
  const tailLen = Math.min(1500, Math.max(0, maxChars - headLen - 80));
  const omitted = text.length - headLen - tailLen;
  const marker = `\n\n[... ${omitted} chars omitted ...]\n\n`;
  return `${text.slice(0, headLen)}${marker}${text.slice(text.length - tailLen)}`;
}

/** Bound any summary body to a fixed character budget with a trailing marker. */
export function boundSummary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 3)}...`;
}

/** Compact background-completion wake message (summary bounded to ~2000 chars). */
export function formatWakeMessage(input: {
  taskId: string;
  status: Exclude<SubagentStatus, "running">;
  model: string;
  durationMs: number;
  summary: string;
}): string {
  const seconds = (input.durationMs / 1000).toFixed(1);
  const prefix = `[subagent ${input.taskId} ${input.status}] ${input.model} (${seconds}s):\n`;
  const body = input.summary.trim() || "(no output)";
  return prefix + boundSummary(body, WAKE_SUMMARY_MAX_CHARS);
}
