/**
 * The shape a model reads: the `Script completed` / `Script failed` header, the
 * script's output laid out so items stay apart, the error tail, the token
 * bound, and the `details` rows a renderer shows.
 *
 * The layout mirrors pi's codemode result so a reader recognises it: the first
 * content item is the header, `==> text N/M <==` marks each item when the
 * script produced more than one, `console.*` lines sit in one
 * `<console_output>` block, and a failed script ends with `Script error:`.
 * What bounds the text here is the call's `max_output_tokens`: past it the
 * head and tail of the text are kept and the marker between them names how
 * many characters were dropped.
 */

import { CHARS_PER_TOKEN } from "./limits.js";
import type { CodemodeError, CodemodeOutputItem } from "@earendil-works/pi-codemode";

/** One host call the script made: what the `details` rows are built from. */
export interface RlmCallRow {
  kind: "pages" | "search" | "sub";
  /** pages: the file; search: the requested paths joined; sub: the first item naming a file. */
  path?: string;
  /** pages: the bytes returned; search: the bytes scanned. */
  bytes?: number;
  durationMs: number;
  status: "ok" | "error";
  error?: string;
  /** sub only: the model that answered. */
  model?: string;
  /** sub only: the usage the provider reported. */
  usage?: { input?: number; output?: number; totalTokens?: number };
}

/** The counts a script spent, as the result reports them. */
export interface RlmSpentBudget {
  pages_left: number;
  leaf_calls_left: number;
  leaf_input_tokens_left: number;
  ms_left: number;
}

/** What `details` carries for one call. */
export interface RlmToolDetails {
  /** Set when the call was refused before the script ran; the content says why. */
  refused?: string;
  ok?: boolean;
  wall_time_seconds?: number;
  /** The script error's message when the script failed. */
  error?: string;
  calls: RlmCallRow[];
  budget?: RlmSpentBudget;
  sources?: {
    count: number;
    bytes: number;
    skipped: { path: string; reason: string }[];
    sources_truncated: boolean;
  };
  /** Characters the output bound dropped from the model-facing text. */
  dropped_characters?: number;
}

/** `Script completed\nWall time <n> seconds\nOutput:\n` or its failed twin. */
export function headerLine(ok: boolean, wallSeconds: string): string {
  return `${ok ? "Script completed" : "Script failed"}\nWall time ${wallSeconds} seconds\nOutput:\n`;
}

/** A returned value as text: strings as is, other values as JSON. */
export function valueText(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export interface FormattedOutput {
  texts: string[];
  /** Image items the script produced; this tool carries text only. */
  images: number;
}

/**
 * Lay out the script's output the way pi's codemode does: each text item gets
 * an `==> text N/M <==` line when there is more than one, console lines follow
 * in one `<console_output>` block, and images are counted for a note rather
 * than forwarded.
 */
export function formatOutput(items: readonly CodemodeOutputItem[]): FormattedOutput {
  const total = items.filter((item) => item.type === "text" && !item.console).length;
  const texts: string[] = [];
  const consoleLines: string[] = [];
  let images = 0;
  let index = 0;
  for (const item of items) {
    if (item.type === "image") {
      images += 1;
      continue;
    }
    if (item.console) {
      consoleLines.push(item.text);
      continue;
    }
    index += 1;
    texts.push(total > 1 ? `==> text ${index}/${total} <==\n${item.text}` : item.text);
  }
  if (consoleLines.length > 0) {
    texts.push(`<console_output>\n${consoleLines.join("\n")}\n</console_output>`);
  }
  return { texts, images };
}

/**
 * The error text for a failed execution. A script error's stack already opens
 * with `Name: message` followed by its frames, and a host refusal's stack is
 * that one line, so the stack is the message whenever there is one.
 */
export function errorText(error: CodemodeError): string {
  if (typeof error.stack === "string" && error.stack.trim() !== "") return error.stack;
  const name = error.name && error.name !== "Error" ? `${error.name}: ` : "";
  return `${name}${error.message}`;
}

/** The dropped-characters marker; its length may be shorter than the reserve below. */
function droppedMarker(dropped: number, maxOutputTokens: number): string {
  return `\n[... ${dropped} characters dropped to stay within the ${maxOutputTokens}-token output budget ...]\n`;
}

/**
 * Shrink `text` to `maxOutputTokens` tokens (estimated at four characters per
 * token), keeping its head and tail with a marker between them that names how
 * many characters were dropped. Returns the text unchanged when it fits.
 *
 * The marker's room is reserved from the longest marker this text can produce
 * (its dropped count has at most as many digits as the text has characters),
 * so the real marker always fits and the result never exceeds the budget.
 */
export function boundOutput(
  text: string,
  maxOutputTokens: number,
): { text: string; dropped: number } {
  const budget = maxOutputTokens * CHARS_PER_TOKEN;
  if (text.length <= budget) return { text, dropped: 0 };
  const reserve = droppedMarker(text.length, maxOutputTokens).length;
  const room = Math.max(0, budget - reserve);
  const head = Math.floor(room / 2);
  const tail = room - head;
  // Never split a surrogate pair at either cut.
  let headEnd = head;
  if (headEnd > 0) {
    const last = text.charCodeAt(headEnd - 1);
    if (last >= 0xd800 && last <= 0xdbff) headEnd -= 1;
  }
  let tailStart = text.length - tail;
  if (tailStart < text.length) {
    const first = text.charCodeAt(tailStart);
    if (first >= 0xdc00 && first <= 0xdfff) tailStart += 1;
  }
  const dropped = text.length - headEnd - (text.length - tailStart);
  return {
    text: text.slice(0, headEnd) + droppedMarker(dropped, maxOutputTokens) + text.slice(tailStart),
    dropped,
  };
}
