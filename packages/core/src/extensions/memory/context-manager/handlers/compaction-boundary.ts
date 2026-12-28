// Compaction boundaries and deterministic cuts: clamping a supplied boundary in
// front of the branch's most recent compaction, carrying a superseded summary
// forward, replacing the originals capture with a cut's dropped span, and the
// no-LLM deterministic cut that is the ladder's last rung.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCmState, log } from "./shared.js";
import { readSettings } from "../../../../lib/config/braid-settings/read-settings.js";
import {
  compactionFloor,
  monotonicBoundaryIndex,
  snapBoundaryOutsideToolBatch,
} from "./tool-batch-boundary.js";
import { findPreviousSummary } from "./compaction-chunked-plan.js";
import { collectCompactionFileDetails } from "./compaction-file-manifest.js";
import { estimateEntryTokens } from "./tools/context-compress/helpers.js";
import { collectPriorLiveMessageEntries } from "./compaction-span.js";

/** The fields the boundary normalizers read off a raw session entry. */
interface BoundaryEntryShape {
  id?: string;
  type?: string;
  summary?: unknown;
}

function boundaryEntryAt(
  entries: readonly unknown[],
  index: number,
): BoundaryEntryShape | undefined {
  const entry = entries[index];
  return entry && typeof entry === "object" ? (entry as BoundaryEntryShape) : undefined;
}

/**
 * A boundary no compaction may write behind: out of any tool batch, and no
 * further back than where the branch's most recent compaction starts keeping
 * context (`compactionFloor`, its own boundary rather than its entry index, so
 * the clamp keeps the messages that compaction still had live). Returns the
 * index to use and, when the new entry supersedes that compaction, the summary
 * it must carry forward: the entry replaces everything the compaction folded,
 * and a superseded compaction entry projects to empty, so its summary is the
 * only record left of that context.
 */
export function clampedBoundary(
  branch: readonly unknown[],
  requestedIndex: number,
  site: string,
): { index: number; clamped: boolean; carriedSummary?: string } {
  const index = monotonicBoundaryIndex(branch, requestedIndex);
  const floor = compactionFloor(branch);
  const clamped = index > requestedIndex;
  if (clamped) {
    log.warn(
      `[context-manager] ${site}: boundary index ${requestedIndex} sits behind the branch's ` +
        `compaction at ${floor?.entryIndex ?? index} (its context starts at ${floor?.anchorIndex ?? index}) ` +
        `- keeping from ${index}`,
    );
  }
  // The supersede test is the compaction's own start, not a move: the armer may
  // already have clamped the id it stored, so "no move at consumption" is not
  // "no supersede".
  if (floor && floor.entryIndex >= index) {
    return {
      index,
      clamped,
      carriedSummary: findPreviousSummary(branch as ReadonlyArray<BoundaryEntryShape>),
    };
  }
  return { index, clamped };
}

/**
 * Resolve a stored boundary entry id against the branch as it stands at
 * consumption: snap it out of any tool batch (HTTP 400: a kept slice that opens
 * with a tool result has no preceding tool_calls) and clamp it to where the
 * branch's most recent compaction starts keeping context. An id that no longer
 * resolves is returned untouched - the consumer's own fallback owns that case.
 */
export function consumeBoundaryId(
  branch: readonly unknown[],
  storedId: string | undefined,
  site: string,
): { id: string | undefined; carriedSummary?: string } {
  if (!storedId) return { id: storedId };
  let storedIndex = -1;
  for (let i = 0; i < branch.length; i++) {
    if (boundaryEntryAt(branch, i)?.id === storedId) {
      storedIndex = i;
      break;
    }
  }
  if (storedIndex < 0) return { id: storedId };
  const cut = clampedBoundary(branch, snapBoundaryOutsideToolBatch(branch, storedIndex), site);
  return {
    id: boundaryEntryAt(branch, cut.index)?.id ?? storedId,
    carriedSummary: cut.carriedSummary,
  };
}

/** Line introducing the superseded summary a clamped compaction entry carries. */
const CARRIED_SUMMARY_LABEL = "Carried from the compaction this entry supersedes:";

/**
 * A clamped entry replaces everything the compaction it supersedes had folded,
 * and that entry projects to empty - so its summary begins with the superseded
 * summary verbatim. A paraphrase of a summary is not the summary: the earlier
 * text is the only copy of context the branch no longer projects.
 */
/** Hard ceiling on the carried prior-summary block (linear-bounded growth). */
export const MAX_CARRIED_SUMMARY_CHARS = 160_000;

export function withCarriedSummary(summary: string, carried: string | undefined): string {
  const base = typeof summary === "string" ? summary : "";
  let text = carried?.trim();
  if (!text) return base;
  // Unwrap leading carry labels so repeated supersede cycles keep ONE label
  // and ONE copy of the prior body rather than nesting stacks of wrappers.
  while (text.startsWith(CARRIED_SUMMARY_LABEL)) {
    text = text.slice(CARRIED_SUMMARY_LABEL.length).trimStart();
  }
  if (!text || base.includes(text)) return base;
  if (text.length > MAX_CARRIED_SUMMARY_CHARS) {
    const headChars = Math.floor(MAX_CARRIED_SUMMARY_CHARS * 0.75);
    const tailChars = MAX_CARRIED_SUMMARY_CHARS - headChars;
    const elided = text.length - headChars - tailChars;
    text = `${text.slice(0, headChars)}\n\n[carried summary elided ${elided} chars]\n\n${text.slice(text.length - tailChars)}`;
  }
  return `${CARRIED_SUMMARY_LABEL}\n${text}\n\n${base}`;
}

/**
 * Capture the messages a deterministic cut drops as this cycle's originals
 * capture, so the trace's span size and the originals archive describe the cut
 * that actually landed rather than pi-core's default token-cut span. Degrades
 * to the existing capture, never to a wrong one.
 */
export function captureDroppedSpanBefore(ctx: ExtensionContext, cutEntryId: string): void {
  try {
    const sm = ctx.sessionManager;
    const branch =
      typeof (sm as { getBranch?: () => unknown[] }).getBranch === "function"
        ? ((sm as { getBranch: () => any[] }).getBranch() ?? [])
        : [];
    const cutIndex = branch.findIndex((entry) => (entry as { id?: string })?.id === cutEntryId);
    if (cutIndex < 0) return;
    // Only messages that were in PRIOR LIVE CONTEXT before cutEntryId: entries
    // already folded behind an earlier compaction were never dropped by this cut.
    const droppedMessages = collectPriorLiveMessageEntries(branch)
      .filter((item) => item.index < cutIndex)
      .map((item) => item.entry.message);
    getCmState(ctx).pendingCompactionOriginals = JSON.stringify(droppedMessages);
  } catch {
    /* capture replacement unavailable - telemetry degrades to the default snapshot */
  }
}

export const DETERMINISTIC_MAX_EXTRACT_CHARS = 96_000;
export const DETERMINISTIC_MIN_PER_ENTRY_CHARS = 120;
export const DETERMINISTIC_MAX_PER_ENTRY_CHARS = 700;
export const DETERMINISTIC_DEFAULT_KEEP_RECENT_TOKENS = 32_768;
export const DETERMINISTIC_MIN_KEPT_ENTRIES = 10;
export const DETERMINISTIC_MAX_KEPT_ENTRIES = 2_000;

/** Resolved keep-recent token budget: prep field -> prep.settings -> settings.json -> default. */
export function resolveKeepRecentTokensBudget(
  prep: { keepRecentTokens?: unknown; settings?: { keepRecentTokens?: unknown } } | undefined,
  override?: number,
): number {
  const candidates: unknown[] = [
    override,
    prep?.keepRecentTokens,
    prep?.settings?.keepRecentTokens,
    (() => {
      try {
        return (readSettings().compaction as { keepRecentTokens?: unknown } | undefined)
          ?.keepRecentTokens;
      } catch {
        return undefined;
      }
    })(),
  ];
  for (const c of candidates) {
    if (typeof c === "number" && Number.isFinite(c) && c > 0) return Math.floor(c);
  }
  return DETERMINISTIC_DEFAULT_KEEP_RECENT_TOKENS;
}

/**
 * Token-budgeted keep count: newest suffix within `keepRecentTokens`, floored at
 * `MIN_KEEP` when budget allows and capped by `MAX_KEPT_ENTRIES` and by the live
 * span length minus 1 so a cut never targets behind the prior live anchor.
 */
export function resolveTokenKeepCount(
  branch: readonly unknown[],
  keepRecentTokens: number,
  liveAnchorIndex = 0,
): number {
  const total = Array.isArray(branch) ? branch.length : 0;
  if (total === 0) return 0;
  const maxUsefulKeep = Math.max(1, total - Math.max(0, liveAnchorIndex) - 1);
  const minKeep = Math.min(DETERMINISTIC_MIN_KEPT_ENTRIES, maxUsefulKeep);
  const maxKeep = Math.min(DETERMINISTIC_MAX_KEPT_ENTRIES, maxUsefulKeep);
  let keep = 0;
  let keptTokens = 0;
  for (let i = total - 1; i >= 0 && keep < maxKeep; i--) {
    const entryTokens = estimateEntryTokens(branch[i]);
    if (keep >= minKeep && keptTokens + entryTokens > keepRecentTokens) break;
    keep += 1;
    keptTokens += entryTokens;
    if (keptTokens >= keepRecentTokens && keep >= minKeep) break;
  }
  return Math.min(maxKeep, Math.max(minKeep, keep));
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function previewToolArgs(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const record = args as Record<string, unknown>;
  for (const key of ["path", "command", "file_path", "query"]) {
    const v = record[key];
    if (typeof v === "string" && v.trim()) return singleLine(v).slice(0, 120);
  }
  try {
    return JSON.stringify(args).slice(0, 120);
  } catch {
    return "";
  }
}

function textBlocksOnly(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as { type?: string; text?: string; name?: string; arguments?: unknown };
    if (b.type === "text" && typeof b.text === "string") {
      parts.push(b.text);
    } else if (b.type === "image") {
      parts.push("[image]");
    } else if (b.type === "toolCall") {
      parts.push(`[tool call: ${b.name ?? "?"} ${previewToolArgs(b.arguments)}]`);
    } else if (b.type && b.type !== "thinking") {
      parts.push(`[${b.type}]`);
    }
  }
  return parts.join("\n");
}

function extractEntryLine(
  roleLabel: string,
  m: any,
  perEntryChars: number,
  isUser: boolean,
): string {
  const text = singleLine(textBlocksOnly(m?.content));
  const budget = isUser
    ? Math.max(
        perEntryChars,
        Math.min(400, Math.max(240, Math.floor(DETERMINISTIC_MAX_EXTRACT_CHARS / 400))),
      )
    : perEntryChars;
  const body = text.length > budget ? `${text.slice(0, Math.max(1, budget - 1))}…` : text;
  return `${roleLabel} ${body || "(no text content)"}`;
}

/**
 * Extractive structured summary of the messages a cut actually removes from
 * prior live context. Every omitted message gets a tagged snippet (role + #k),
 * tool calls show name + path/command preview, toolResults show error or short
 * status, images render as `[image]` (never base64). Zero LLM calls.
 */
export function buildExtractiveSpanSummary(opts: {
  omittedMessages: ReadonlyArray<{ message: any }>;
  omittedEntriesCount: number;
  keptMessagesCount: number;
  causeLabel: string;
}): string {
  const msgCount = opts.omittedMessages.length;
  const perEntryChars = Math.min(
    DETERMINISTIC_MAX_PER_ENTRY_CHARS,
    Math.max(
      DETERMINISTIC_MIN_PER_ENTRY_CHARS,
      Math.floor(DETERMINISTIC_MAX_EXTRACT_CHARS / Math.max(1, msgCount)),
    ),
  );
  const cause = singleLine(opts.causeLabel).slice(0, 240) || "summarizer unavailable";
  const header =
    `Deterministic cut: LLM summary unavailable (${cause}). ` +
    `${msgCount} live-context messages newly omitted (${opts.omittedEntriesCount} live entries before the cut covered by this cut) ` +
    `and ${opts.keptMessagesCount} messages remain live verbatim after it. Originals remain in the append-only session file and the originals archive.`;
  const lines: string[] = [];
  for (let i = 0; i < msgCount; i++) {
    const m = opts.omittedMessages[i]!.message;
    const role = m?.role ?? "unknown";
    const tag =
      role === "user"
        ? `[user #${i + 1}]`
        : role === "assistant"
          ? `[assistant #${i + 1}]`
          : role === "toolResult"
            ? `[tool:${String(m?.toolName ?? "?").slice(0, 40)} #${i + 1}]`
            : `[${String(role).slice(0, 24)} #${i + 1}]`;
    const bodyText =
      role === "toolResult" && m?.isError ? `ERROR: ${textBlocksOnly(m?.content)}` : undefined;
    const entry =
      bodyText !== undefined
        ? `${tag} ${singleLine(bodyText).slice(0, perEntryChars)}`
        : extractEntryLine(tag, m, perEntryChars, role === "user");
    lines.push(entry);
  }
  return lines.length > 0 ? `${header}\n\n${lines.join("\n")}` : header;
}

export interface DeterministicCutResult {
  compaction: {
    summary: string;
    firstKeptEntryId: string;
    tokensBefore: number;
    details: Record<string, unknown> & { readFiles: string[]; modifiedFiles: string[] };
  };
}

/**
 * Non-lossy zero-LLM cut: sizes the kept tail by `keepRecentTokens` tokens
 * (estimateEntryTokens), snaps outside tool batches, clamps in front of the
 * prior compaction's live floor, and summarizes the newly dropped live-context
 * messages with a per-entry extractive log. Returns null when no new entries
 * can be dropped past the prior live boundary (nothing to supersede, so callers
 * must NOT write a redundant compaction).
 */
export function buildDeterministicCut(
  ctx: ExtensionContext,
  prep:
    | {
        tokensBefore?: number;
        keepRecentTokens?: number;
        settings?: { keepRecentTokens?: number };
        fileOps?: unknown;
        turnPrefixMessages?: readonly unknown[];
      }
    | undefined,
  account: {
    reason?: string;
    detail?: string;
  } = {},
  opts?: { cutIndex?: number; keepRecentTokens?: number },
): DeterministicCutResult | null {
  try {
    const sm = ctx.sessionManager;
    const branch =
      typeof (sm as { getBranch?: () => unknown[] }).getBranch === "function"
        ? ((sm as { getBranch: () => unknown[] }).getBranch() ?? [])
        : [];
    if (branch.length < 2) return null;

    const floor = compactionFloor(branch);
    const liveAnchorIndex = floor ? floor.anchorIndex : 0;
    let cutIndex: number;
    let carriedSummary: string | undefined;
    if (opts?.cutIndex !== undefined && Number.isFinite(opts.cutIndex)) {
      const snapIndex = snapBoundaryOutsideToolBatch(branch, Math.floor(opts.cutIndex));
      const cut = clampedBoundary(branch, snapIndex, "Deterministic cut");
      cutIndex = cut.index;
      carriedSummary = cut.carriedSummary;
    } else {
      const keepRecentTokens = resolveKeepRecentTokensBudget(prep, opts?.keepRecentTokens);
      const keepCount = resolveTokenKeepCount(branch, keepRecentTokens, liveAnchorIndex);
      const snapIndex = snapBoundaryOutsideToolBatch(
        branch,
        Math.max(0, branch.length - keepCount),
      );
      const cut = clampedBoundary(branch, snapIndex, "Deterministic cut");
      cutIndex = cut.index;
      carriedSummary = cut.carriedSummary;
    }
    if (!Number.isFinite(cutIndex) || cutIndex <= liveAnchorIndex || cutIndex >= branch.length) {
      // Nothing new can be dropped past the prior live boundary (or branch too
      // small): refuse to write a superseding compaction that drops nothing new.
      return null;
    }
    const cutEntryId = (branch[cutIndex] as { id?: string } | undefined)?.id;
    if (!cutEntryId) return null;

    const liveEntries = collectPriorLiveMessageEntries(
      branch as Array<{ id: string; type?: string; message?: any }>,
    );
    const omittedItems = liveEntries.filter((item) => item.index < cutIndex);
    const keptItems = liveEntries.filter((item) => item.index >= cutIndex);
    const omittedMessages = omittedItems.map((item) => ({ message: item.entry.message }));

    // Previous compaction entry may fall before or after the new cut; either
    // way the new compaction becomes the last compaction on path, so the prior
    // summary must ride forward once (deduplicated by withCarriedSummary).
    const priorSummary = floor
      ? (findPreviousSummary(branch as Array<{ type?: string; summary?: unknown }>) ??
        carriedSummary)
      : carriedSummary;

    const causeParts = [account.reason ?? "bounded summarizer failure", account.detail]
      .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      .map(singleLine);
    const body = buildExtractiveSpanSummary({
      omittedMessages,
      omittedEntriesCount: cutIndex - liveAnchorIndex,
      keptMessagesCount: keptItems.length,
      causeLabel: causeParts.join(": "),
    });
    const summary = withCarriedSummary(body, priorSummary);
    const fileDetails = collectCompactionFileDetails(
      branch,
      omittedMessages.map((item) => item.message),
      {
        fileOps: prep?.fileOps,
        extraMessages: prep?.turnPrefixMessages,
      },
    );

    const cmState = getCmState(ctx);
    cmState.slideMode = {
      active: true,
      cutEntryId,
      keepCount: branch.length - cutIndex,
      droppedCount: cutIndex,
      timestamp: Date.now(),
    };
    getCmState(ctx).pendingCompactionOriginals = JSON.stringify(
      omittedMessages.map((m) => m.message),
    );

    return {
      compaction: {
        summary,
        firstKeptEntryId: cutEntryId,
        tokensBefore: typeof prep?.tokensBefore === "number" ? prep.tokensBefore : 0,
        details: {
          readFiles: fileDetails.readFiles,
          modifiedFiles: fileDetails.modifiedFiles,
          deterministicCut: true,
          partial: false,
          omittedMessages: omittedItems.length,
          keptMessages: keptItems.length,
          tokensBefore: typeof prep?.tokensBefore === "number" ? prep.tokensBefore : 0,
        },
      },
    };
  } catch (err) {
    log.error("[context-manager] deterministic cut failed:", err);
    return null;
  }
}
