/**
 * Result schema: locate and validate the fenced result block a worker leaves
 * in its session file, newest assistant message first.
 */

import { existsSync, readFileSync } from "node:fs";
import { RESULT_SCHEMA_MAX_MESSAGES_BACK, RESULT_SCHEMA_STATUSES } from "./worker-vocabulary.js";

// ── Result schema ──────────────────────────────────────────────────────────

function tryParseObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function isResultSchema(obj: Record<string, unknown>): boolean {
  return (
    typeof obj.worker === "string" &&
    obj.worker.length > 0 &&
    typeof obj.spec === "string" &&
    obj.spec.length > 0 &&
    typeof obj.status === "string" &&
    RESULT_SCHEMA_STATUSES.includes(obj.status) &&
    typeof obj.output_file === "string" &&
    obj.output_file.length > 0
  );
}

/**
 * Pull the newest valid result block out of one assistant message, or null.
 * Fenced ```json blocks are tried newest-first, then a bare JSON body.
 */
function extractResultBlock(content: unknown): Record<string, unknown> | null {
  const texts: string[] = [];
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
        const text = (part as { text?: unknown }).text;
        if (typeof text === "string") texts.push(text);
      }
    }
  } else if (typeof content === "string") {
    texts.push(content);
  }
  const joined = texts.join("\n");

  const blocks = [...joined.matchAll(/```json[ \t]*\r?\n([\s\S]*?)```/gi)].map((m) => m[1]);
  for (let b = blocks.length - 1; b >= 0; b--) {
    const parsed = tryParseObject(blocks[b]);
    if (parsed && isResultSchema(parsed)) return parsed;
  }
  const bare = tryParseObject(joined.trim());
  if (bare && isResultSchema(bare)) return bare;
  return null;
}

/** A located result block plus where it sat in the assistant-message tail. */
export interface ResultSchemaLocation {
  schema: Record<string, unknown>;
  /** Assistant messages back from the newest (0 = the last assistant message). */
  messageOffset: number;
}

/**
 * Locate the worker's result-schema block in the session file.
 *
 * Scans the last assistant message first. A worker that emits its validated
 * block and then one closing prose line still produced a terminal result, so
 * when that message yields no block the scan continues through at most
 * `maxMessagesBack` assistant messages and takes the most recent valid one.
 * The offset is returned so a caller can distinguish a terminal block (0) from
 * a near-terminal one. No valid block within the window is still a failure.
 */
export function locateResultSchema(
  sessionPath: string | null,
  maxMessagesBack = RESULT_SCHEMA_MAX_MESSAGES_BACK,
): ResultSchemaLocation | null {
  if (!sessionPath || !existsSync(sessionPath)) return null;
  try {
    const lines = readFileSync(sessionPath, "utf-8").split("\n");
    let seen = 0;
    for (let i = lines.length - 1; i >= 0 && seen < maxMessagesBack; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const message = record.message as { role?: string; content?: unknown } | undefined;
      if (record.type !== "message" || message?.role !== "assistant") continue;

      const offset = seen;
      seen++;
      const parsed = extractResultBlock(message.content);
      if (parsed) return { schema: parsed, messageOffset: offset };
    }
    return null;
  } catch {
    return null;
  }
}

/** True when the session carries a valid result block within the scan window. */
export function validateResultSchema(sessionPath: string | null): boolean {
  return locateResultSchema(sessionPath) !== null;
}
