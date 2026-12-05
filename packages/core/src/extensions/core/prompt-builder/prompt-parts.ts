/**
 * prompt-parts.ts — the attribution ledger for the assembled system prompt.
 *
 * Why this exists: pi records the head prompt as one named part, `preamble`,
 * and braid's stable group is exactly that one part — 98% of the prefix in the
 * measured corpus. A cost that cannot be attributed to a rule, a catalog or a
 * section cannot be cut, only guessed at, so every assembly reports the chars
 * each named section contributed.
 *
 * The ledger is written only when the part vector changes. A prompt built on
 * every turn would otherwise add one session entry per turn (thousands per
 * session) to say the same thing; the vector changes when a tool set changes,
 * when the memory section grows, or when a rule starts rendering, which is
 * exactly when a reader wants a row.
 *
 * Where the row goes: `pi.appendEntry`, the documented custom-entry seam, so
 * the session file carries it and any reader over the corpus (seat-census)
 * can count it without a second instrument or a log file.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type PromptPartGroup = "stable" | "volatile";

export interface PromptPart {
  readonly name: string;
  readonly chars: number;
  readonly group: PromptPartGroup;
}

export interface PromptPartsPayload {
  readonly parts: PromptPart[];
  /** Chars in the joined stable group, i.e. what pi renders as `preamble`. */
  readonly stableChars: number;
  /** Chars across the named volatile sections, summed. */
  readonly volatileChars: number;
  readonly sectionCount: number;
}

/** Canonical custom-entry type. Readers match this string, so it is fixed. */
export const PROMPT_PARTS_ENTRY = "braid_prompt_parts";

/**
 * The signature a rebuilt prompt is compared by. Section order is part of the
 * prompt (a section renders in a fixed place), so the signature keeps order:
 * two prompts that merely reorder their parts are a different prompt.
 */
export function partsSignature(parts: readonly PromptPart[]): string {
  return parts.map((p) => `${p.group}:${p.name}:${p.chars}`).join("|");
}

/** Build the payload. Kept pure so a test can assert the arithmetic. */
export function promptPartsPayload(
  parts: readonly PromptPart[],
  stableChars: number,
): PromptPartsPayload {
  const volatileChars = parts
    .filter((p) => p.group === "volatile")
    .reduce((sum, p) => sum + p.chars, 0);
  return {
    parts: parts.map((p) => ({ ...p })),
    stableChars,
    volatileChars,
    sectionCount: parts.length,
  };
}

/**
 * Record the part vector when it changed since the last record.
 *
 * Returns true when a row was written. Per-process state is deliberate: the
 * builder composes one prompt per process, and the comparison is against the
 * previous build in that process, which is the only comparison that answers
 * "did this turn's prompt differ from last turn's".
 */
let lastSignature: string | null = null;

export function recordPromptParts(
  pi: Pick<ExtensionAPI, "appendEntry">,
  parts: readonly PromptPart[],
  stableChars: number,
): boolean {
  const signature = partsSignature(parts);
  if (signature === lastSignature) return false;
  try {
    pi.appendEntry(PROMPT_PARTS_ENTRY, promptPartsPayload(parts, stableChars));
  } catch {
    // A prompt build must never fail because a ledger write did. The signature
    // is NOT claimed here: a failed write must be retried by the next build,
    // otherwise the one row that would have described this prompt is lost for
    // the rest of the process's life.
    return false;
  }
  lastSignature = signature;
  return true;
}

/** Test seam: forget the last signature so two identical builds both record. */
export function resetPromptPartsLedger(): void {
  lastSignature = null;
}
