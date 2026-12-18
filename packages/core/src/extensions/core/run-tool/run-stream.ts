/**
 * The output cap: reading a captured stream from its file, cutting a head and a
 * tail at line boundaries, and reporting what was shown against what was
 * dropped.
 */

import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { RunStream } from "./run-types.js";

/** How far past a byte budget a read looks for a line boundary. */
const LINE_WINDOW_SLACK = 8 * 1024;

/** Share of the cap kept from the head; the tail keeps the rest. */
const HEAD_SHARE = 1 / 3;

export function statSize(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    // The capture file is created by this call and read after the child exits;
    // a vanished file reads as empty output rather than failing the result.
    return 0;
  }
}

/** Read into `buffer` from `fd`, closing the descriptor whatever happens. */
function readFrom(fd: number, buffer: Buffer, length: number, position: number): number {
  try {
    return readSync(fd, buffer, 0, length, position);
  } finally {
    closeSync(fd);
  }
}

/** Read the first `budget` bytes of a file, cut at a line boundary. */
function readHead(file: string, budget: number): string {
  const window = Math.min(Math.max(budget, 1) + LINE_WINDOW_SLACK, Math.max(statSize(file), 1));
  const buffer = Buffer.allocUnsafe(window);
  const read = readFrom(openSync(file, "r"), buffer, window, 0);
  const slice = buffer.subarray(0, read);
  const newline = slice.lastIndexOf(0x0a);
  const end = newline >= 0 && newline <= budget ? newline + 1 : Math.min(budget, read);
  return stripSplitCharacter(slice.subarray(0, end).toString("utf8"), "end");
}

/** Read the last `budget` bytes of a file, cut at a line boundary. */
function readTail(file: string, budget: number): string {
  const size = statSize(file);
  const start = Math.max(0, size - budget - LINE_WINDOW_SLACK);
  const length = size - start;
  const buffer = Buffer.allocUnsafe(length);
  const read = readFrom(openSync(file, "r"), buffer, length, start);
  const slice = buffer.subarray(0, read);
  const newline = slice.indexOf(0x0a);
  const offset = newline >= 0 && newline < slice.length ? newline + 1 : 0;
  const kept = slice.subarray(offset);
  const fromEnd = kept.subarray(Math.max(0, kept.length - budget));
  return stripSplitCharacter(fromEnd.toString("utf8"), "start");
}

/**
 * A byte window can cut a multi-byte character in half; a lone replacement
 * character at that edge is the cut, not the program's output.
 */
function stripSplitCharacter(text: string, edge: "start" | "end"): string {
  return edge === "end" ? text.replace(/\uFFFD$/, "") : text.replace(/^\uFFFD/, "");
}

/**
 * Keep what a terminal would show from a line a carriage return rewrote in
 * place: the last non-empty segment, so a progress bar ends on its final
 * state. A CRLF line ending is a newline, not an overwrite.
 */
function collapseCarriageReturns(text: string): string {
  if (!text.includes("\r")) return text;
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const parts = line.split("\r");
      for (let i = parts.length - 1; i >= 0; i--) {
        if (parts[i] !== "") return parts[i];
      }
      return "";
    })
    .join("\n");
}

/**
 * The marker that replaces the dropped middle. When the full stream was saved,
 * it names the file and how to search or page through it.
 */
function omissionMarker(droppedBytes: number, fullTextPath?: string): string {
  if (fullTextPath === undefined) {
    return `\n[... ${droppedBytes} bytes omitted ...]\n`;
  }
  return (
    `\n[... ${droppedBytes} bytes omitted; full text: ${fullTextPath}. ` +
    `Search it with grep -n PATTERN ${fullTextPath}, or print a range with ` +
    `sed -n 'START,ENDp' ${fullTextPath}. ...]\n`
  );
}

/** Apply the byte cap to one captured stream, keeping a head and a tail. */
export function boundStream(file: string, cap: number, fullTextPath?: string): RunStream {
  const bytes = statSize(file);
  if (bytes <= cap) {
    const buffer = Buffer.allocUnsafe(bytes);
    const read = bytes === 0 ? 0 : readFrom(openSync(file, "r"), buffer, bytes, 0);
    return {
      text: collapseCarriageReturns(buffer.subarray(0, read).toString("utf8")),
      bytes,
      shownBytes: read,
      droppedBytes: 0,
      truncated: false,
    };
  }

  const headBudget = Math.floor(cap * HEAD_SHARE);
  const tailBudget = cap - headBudget;
  const head = readHead(file, headBudget);
  const tail = readTail(file, tailBudget);
  const kept = Buffer.byteLength(head) + Buffer.byteLength(tail);
  const droppedBytes = Math.max(0, bytes - kept);
  const marker = omissionMarker(droppedBytes, fullTextPath);
  return {
    text: `${collapseCarriageReturns(head)}${marker}${collapseCarriageReturns(tail)}`,
    bytes,
    shownBytes: kept,
    droppedBytes,
    truncated: true,
    ...(fullTextPath ? { fullTextPath } : {}),
  };
}

/** The structured shape one captured stream is reported in. */
export interface StreamDetails {
  bytes: number;
  shown_bytes: number;
  dropped_bytes: number;
  truncated: boolean;
  full_text_path?: string;
}

/** Report one bounded stream: what it held, what is shown, and where the rest is. */
export function describeStream(stream: RunStream): StreamDetails {
  return {
    bytes: stream.bytes,
    shown_bytes: stream.shownBytes,
    dropped_bytes: stream.droppedBytes,
    truncated: stream.truncated,
    ...(stream.fullTextPath ? { full_text_path: stream.fullTextPath } : {}),
  };
}
