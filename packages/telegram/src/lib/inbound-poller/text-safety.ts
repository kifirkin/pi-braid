/**
 * Untrusted-text hygiene: flatten to one capped line and defuse envelope
 * markers before the text reaches a prompt header.
 */

import { ORIGIN_NAME_MAX_CHARS, REPLY_EXCERPT_MAX_CHARS } from "./types.js";

/**
 * Flatten untrusted text to ONE line and defuse it before it reaches the
 * envelope header: control and format characters (newlines, line separators,
 * zero-width joiners) would let the text forge extra header lines, and a
 * bracketed `[braid-whisper ...]` marker would let it open or close an
 * envelope inside the one it is quoted into.
 */
function flattenOneLine(raw: string): string {
  return raw
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\[\s*braid-whisper([^\]]*)\]/gi, "braid-whisper$1");
}

/** Flatten the replied text, then cut to the cap with a visible ellipsis. */
export function oneLineExcerpt(raw: string): string | undefined {
  const flat = flattenOneLine(raw);
  if (!flat) return undefined;
  if (flat.length <= REPLY_EXCERPT_MAX_CHARS) return flat;
  return flat.slice(0, REPLY_EXCERPT_MAX_CHARS - 1).trimEnd() + "…";
}

/** Flatten a display name to one capped line. No name at all stays absent. */
export function oneLineName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const flat = flattenOneLine(raw);
  if (!flat) return undefined;
  if (flat.length <= ORIGIN_NAME_MAX_CHARS) return flat;
  return flat.slice(0, ORIGIN_NAME_MAX_CHARS - 1).trimEnd() + "…";
}
