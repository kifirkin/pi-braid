// Compaction boundaries and deterministic cuts: clamping a supplied boundary in
// front of the branch's most recent compaction, carrying a superseded summary
// forward, replacing the originals capture with a cut's dropped span, and the
// no-LLM deterministic cut that is the ladder's last rung.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCmState, log } from "./shared.js";
import {
  compactionFloor,
  monotonicBoundaryIndex,
  snapBoundaryOutsideToolBatch,
} from "./tool-batch-boundary.js";
import { findPreviousSummary } from "./compaction-chunked.js";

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
export function withCarriedSummary(summary: string, carried: string | undefined): string {
  let text = carried?.trim();
  if (!text) return summary;
  // A carried summary is itself the output of an earlier clamp, so it may
  // begin with the label already. Unwrap every stacked label and re-wrap once:
  // otherwise each generation adds a line and the summary opens with a column
  // of identical labels.
  while (text.startsWith(CARRIED_SUMMARY_LABEL)) {
    text = text.slice(CARRIED_SUMMARY_LABEL.length).trimStart();
  }
  if (!text || summary.includes(text)) return summary;
  return `${CARRIED_SUMMARY_LABEL}\n${text}\n\n${summary}`;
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
        ? ((sm as { getBranch: () => unknown[] }).getBranch() ?? [])
        : [];
    const cutIndex = branch.findIndex((entry) => (entry as { id?: string })?.id === cutEntryId);
    if (cutIndex < 0) return;
    const droppedMessages: unknown[] = [];
    for (const entry of branch.slice(0, cutIndex)) {
      const message = (entry as { type?: string; message?: unknown }).message;
      if ((entry as { type?: string }).type === "message" && message) droppedMessages.push(message);
    }
    getCmState(ctx).pendingCompactionOriginals = JSON.stringify(droppedMessages);
  } catch {
    /* capture replacement unavailable - telemetry degrades to the default snapshot */
  }
}

/**
 * Deterministic no-LLM cut point: the last rung of the summary-cap ladder.
 * Persists an extension compaction result that drops the oldest entries and
 * keeps the recent tail live - the same cut shape the high-context guard
 * persists, reused here so a bounded summarizer failure can never leave a
 * session unable to compact. Returns null when no cut point resolves (the
 * caller then cancels as before).
 *
 * `reason` and `detail` are the landed summary's own account of why the cut was
 * taken; the defaults describe the bounded-summarizer failure this rung was
 * first built for, and the fail-safe rung passes its own.
 */
export function buildDeterministicCut(
  ctx: ExtensionContext,
  prep: { tokensBefore?: number } | undefined,
  account: {
    reason?: string;
    detail?: string;
  } = {},
): {
  compaction: {
    summary: string;
    firstKeptEntryId: string;
    tokensBefore: number;
    details: { readFiles: string[]; modifiedFiles: string[] };
  };
} | null {
  const reason = account.reason ?? "after a bounded summarizer failure";
  const detail =
    account.detail ?? "(the chunked summarizer exhausted its bounded budget on this span)";
  try {
    const sm = ctx.sessionManager;
    const branch =
      typeof (sm as { getBranch?: () => unknown[] }).getBranch === "function"
        ? ((sm as { getBranch: () => unknown[] }).getBranch() ?? [])
        : [];
    const keepCount = Math.min(50, Math.max(10, Math.floor(branch.length * 0.3)));
    // The deterministic cut is a supplied boundary: snap it out of any tool
    // batch it lands in (HTTP 400: a kept slice that opens with a tool result
    // has no preceding tool_calls), then keep it in front of the branch's most
    // recent compaction.
    const snapIndex = snapBoundaryOutsideToolBatch(branch, Math.max(0, branch.length - keepCount));
    const cut = clampedBoundary(branch, snapIndex, "Deterministic cut");
    const cutIndex = cut.index;
    const cutEntryId = (branch[cutIndex] as { id?: string } | undefined)?.id;
    if (!cutEntryId || cutIndex <= 0) return null;
    const keptCount = branch.length - cutIndex;
    const cmState = getCmState(ctx);
    cmState.slideMode = {
      active: true,
      cutEntryId,
      keepCount: keptCount,
      droppedCount: cutIndex,
      timestamp: Date.now(),
    };
    captureDroppedSpanBefore(ctx, cutEntryId);
    return {
      compaction: {
        summary: withCarriedSummary(
          `Deterministic cut ${reason}: dropped the ${cutIndex} entries ` +
            `before the cut without LLM summarization ${detail}. The last ${keptCount} entries ` +
            `remain live; dropped content stays in the append-only session file and the originals archive.`,
          cut.carriedSummary,
        ),
        firstKeptEntryId: cutEntryId,
        tokensBefore: typeof prep?.tokensBefore === "number" ? prep.tokensBefore : 0,
        details: { readFiles: [], modifiedFiles: [] },
      },
    };
  } catch (err) {
    log.error("[context-manager] deterministic cut failed:", err);
    return null;
  }
}
