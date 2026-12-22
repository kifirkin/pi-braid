/**
 * File-tool shape: pi's read, edit and write with the tool's own result the
 * model can act on.
 *
 * The three tools are pi's own definitions, spread unchanged (name, label,
 * description, parameters, prompt snippet and guidelines, constrained sampling,
 * renderers), with only `prepareArguments` and `execute` overridden:
 *
 *   - `prepareArguments` runs the alias maps and the argument report from the
 *     shared library, so a spelling a model emits reaches the canonical key and
 *     a missing or unknown argument answers with every parameter the tool takes;
 *   - a read of an image names the path (`Image <path> [<mime>]`), while a text
 *     file's result is pi's bytes untouched;
 *   - an edit replaces the success line with the replacement count and the
 *     changed lines from pi's own diff, cut at 3000 characters with the
 *     remainder named;
 *   - a write replaces the success line with the line and byte counts.
 *
 * The result's `details`, `isError` and non-text content parts remain pi's.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  EDIT_ALIASES,
  READ_ALIASES,
  WRITE_ALIASES,
  withAliases,
} from "../../../lib/utils/argument-aliases.js";

const DEFAULT_CWD = process.cwd();
const READ_IMAGE_PREFIX = "Read image file ";
const DIFF_CUT_LIMIT = 3000;

export interface FileToolShapeOptions {
  /** Directory the wrapped definition falls back to when the context names none. */
  fallbackCwd?: string;
}

type ResultWithContent = { content: readonly unknown[]; details?: unknown; isError?: boolean };

/**
 * Replace the first text block of a result with `text`, leaving every other
 * content part, `details` and `isError` as pi produced them.
 */
function replaceFirstText<TResult extends ResultWithContent>(
  result: TResult,
  text: string,
): TResult {
  let replaced = false;
  const content = result.content.map((block) => {
    const item = block as { type?: unknown };
    if (!replaced && item && typeof item === "object" && item.type === "text") {
      replaced = true;
      return { ...(block as Record<string, unknown>), text };
    }
    return block;
  });
  if (!replaced) content.push({ type: "text", text });
  return { ...result, content: content as TResult["content"] };
}

/**
 * Name the path in pi's image-read text. pi 1.9 wrote `Read image file
 * [<mime>]`; pi 1.11 names the file itself (`Read image file <path> [<mime>]`).
 * Both keep the hint or resize tail after the first line; only the prefix or the
 * repeated path changes, so the result always reads `Image <path> [<mime>]`.
 * A text result is returned as pi produced it.
 */
function shapeReadResult<TResult extends ResultWithContent>(
  result: TResult,
  path: string,
): TResult {
  let changed = false;
  const content = result.content.map((block) => {
    const item = block as { type?: unknown; text?: unknown };
    if (
      item &&
      item.type === "text" &&
      typeof item.text === "string" &&
      item.text.startsWith(READ_IMAGE_PREFIX)
    ) {
      const rest = item.text.slice(READ_IMAGE_PREFIX.length);
      const bracket = rest.startsWith("[") ? 0 : rest.indexOf(" [");
      if (bracket >= 0) {
        const tail = bracket === 0 ? rest : rest.slice(bracket + 1);
        changed = true;
        return {
          ...(block as Record<string, unknown>),
          text: `Image ${path} ${tail}`,
        };
      }
    }
    return block;
  });
  return changed ? { ...result, content: content as TResult["content"] } : result;
}

/** pi's diff from the result's details when it carries one as a string. */
function editDiffFromDetails(details: unknown): string | undefined {
  if (typeof details === "string") return details;
  if (details && typeof details === "object") {
    const diff = (details as { diff?: unknown }).diff;
    if (typeof diff === "string") return diff;
  }
  return undefined;
}

/** A line diff built from the edits themselves, for a result without a diff. */
function fallbackEditDiff(edits: readonly { oldText?: unknown; newText?: unknown }[]): string {
  const lines: string[] = [];
  for (const edit of edits) {
    const oldText = typeof edit.oldText === "string" ? edit.oldText.replace(/\r\n/g, "\n") : "";
    const newText = typeof edit.newText === "string" ? edit.newText.replace(/\r\n/g, "\n") : "";
    for (const line of oldText === "" ? [] : oldText.split("\n")) lines.push(`- ${line}`);
    for (const line of newText === "" ? [] : newText.split("\n")) lines.push(`+ ${line}`);
  }
  return lines.join("\n");
}

function formatEditText(
  result: ResultWithContent,
  params: { path: string; edits?: readonly { oldText?: unknown; newText?: unknown }[] },
): string {
  const edits = Array.isArray(params.edits) ? params.edits : [];
  const diff = editDiffFromDetails(result.details) ?? fallbackEditDiff(edits);
  const cut = diff.length > DIFF_CUT_LIMIT;
  const shown = cut ? diff.slice(0, DIFF_CUT_LIMIT) : diff;
  const remainder = cut
    ? `\n[diff cut after ${DIFF_CUT_LIMIT} characters; ${diff.length - DIFF_CUT_LIMIT} more]`
    : "";
  return `Edited ${params.path} (${edits.length} replacements). Changed lines (- old, + new):\n${shown}${remainder}`;
}

/** Lines a written content has: empty is 0, a trailing newline starts none. */
function countContentLines(content: string): number {
  if (content === "") return 0;
  const lines = content.split("\n").length;
  return content.endsWith("\n") ? lines - 1 : lines;
}

type ReadDefinition = ReturnType<typeof createReadToolDefinition>;
type EditDefinition = ReturnType<typeof createEditToolDefinition>;
type WriteDefinition = ReturnType<typeof createWriteToolDefinition>;

export function createShapedReadTool(options: FileToolShapeOptions = {}): ReadDefinition {
  const definition = createReadToolDefinition(options.fallbackCwd ?? DEFAULT_CWD);
  return {
    ...definition,
    prepareArguments: withAliases(
      "read",
      READ_ALIASES,
      definition.parameters,
    ) as ReadDefinition["prepareArguments"],
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      const result = await definition.execute(toolCallId, params, signal, onUpdate, ctx);
      return shapeReadResult(result, params.path);
    },
  };
}

export function createShapedEditTool(options: FileToolShapeOptions = {}): EditDefinition {
  const definition = createEditToolDefinition(options.fallbackCwd ?? DEFAULT_CWD);
  return {
    ...definition,
    prepareArguments: withAliases(
      "edit",
      EDIT_ALIASES,
      definition.parameters,
      definition.prepareArguments,
    ) as EditDefinition["prepareArguments"],
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      const result = await definition.execute(toolCallId, params, signal, onUpdate, ctx);
      if (result.isError === true) return result;
      return replaceFirstText(result, formatEditText(result, params));
    },
  };
}

export function createShapedWriteTool(options: FileToolShapeOptions = {}): WriteDefinition {
  const definition = createWriteToolDefinition(options.fallbackCwd ?? DEFAULT_CWD);
  return {
    ...definition,
    prepareArguments: withAliases(
      "write",
      WRITE_ALIASES,
      definition.parameters,
    ) as WriteDefinition["prepareArguments"],
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      const result = await definition.execute(toolCallId, params, signal, onUpdate, ctx);
      if (result.isError === true) return result;
      const bytes = Buffer.byteLength(params.content, "utf-8");
      const lines = countContentLines(params.content);
      return replaceFirstText(result, `Wrote ${params.path} (${lines} lines, ${bytes} bytes)`);
    },
  };
}

export default function fileToolShapeExtension(pi: ExtensionAPI): void {
  pi.registerTool(createShapedReadTool());
  pi.registerTool(createShapedEditTool());
  pi.registerTool(createShapedWriteTool());
}
