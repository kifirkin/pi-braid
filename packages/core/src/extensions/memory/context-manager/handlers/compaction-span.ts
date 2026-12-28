// Span measurement and verification for a compaction cycle: extracting the
// declared range's messages, counting the compacted and kept message counts,
// fingerprinting the compaction input, and the light verify stage that rejects
// a "successful" compaction which destroyed context.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { analyzeSession } from "../analysis.js";
import { compactionFloor } from "./tool-batch-boundary.js";

/**
 * Extract the messages in a declared archive span [startIndex..endIndex] from
 * the session branch, mirroring pi-core's compaction message extraction.
 */
export function collectRangeMessages(
  branch: Array<{ id: string; type?: string; message?: any }>,
  startIndex: number,
  endIndex: number,
): any[] {
  const messages: any[] = [];
  const lo = Math.max(0, startIndex);
  const hi = Math.min(branch.length - 1, endIndex);
  for (let i = lo; i <= hi; i++) {
    const entry = branch[i];
    if (entry?.type === "message" && entry.message) {
      messages.push(entry.message);
    }
  }
  return messages;
}

/**
 * Count of messages in this cycle's RAW summarization input —
 * the captured originals JSON (what the compaction summary replaced). Returns
 * undefined when the capture is absent/unparseable — telemetry degrades to
 * absent, never wrong.
 */
export function countSummarizedMessages(originals: string | undefined): number | undefined {
  if (!originals) return undefined;
  try {
    const parsed = JSON.parse(originals);
    return Array.isArray(parsed) ? parsed.length : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Prior live-context message entries on a root-to-leaf branch, mirroring
 * pi-core's `buildContextEntries` rules (session-manager.js:201-230) and
 * context_edit omissions: with a prior compaction at `entryIndex`, live context
 * is the compaction summary plus message entries in `[anchorIndex, entryIndex)`
 * (non-system) and `(entryIndex, end]`; without a compaction it is all non-system
 * messages. Compaction nodes, system messages, and `context_edit` omitted targets
 * are excluded, so counts and extracts never double-count already-folded history.
 */
export function collectPriorLiveMessageEntries(
  branch: ReadonlyArray<{ id: string; type?: string; message?: any }>,
): Array<{ entry: { id: string; type?: string; message?: any }; index: number }> {
  if (!Array.isArray(branch)) return [];
  const floor = compactionFloor(branch);
  const startIndex = floor ? floor.anchorIndex : 0;
  const compactionIndex = floor ? floor.entryIndex : -1;

  const omitted = new Set<string>();
  for (const entry of branch) {
    if (entry?.type !== "context_edit" || !(entry as { targetId?: string }).targetId) continue;
    const targetId = (entry as { targetId: string }).targetId;
    if ((entry as { replacement?: unknown }).replacement === null) omitted.add(targetId);
    else omitted.delete(targetId);
  }

  const out: Array<{ entry: { id: string; type?: string; message?: any }; index: number }> = [];
  for (let i = startIndex; i < branch.length; i++) {
    if (i === compactionIndex) continue;
    const entry = branch[i];
    if (entry?.type !== "message" || !entry.message) continue;
    if (entry.message.role === "system") continue;
    if (omitted.has(entry.id)) continue;
    out.push({ entry, index: i });
  }
  return out;
}

/**
 * Branch index of the first entry AFTER the last covered message of a
 * summarized prefix, or -1 when the last covered message is not found by
 * identity on `branch`. `messages` order matches chronological span order.
 */
export function branchIndexAfterCoveredMessages(
  branch: ReadonlyArray<{ id?: string; type?: string; message?: unknown }>,
  coveredMessages: readonly unknown[],
): number {
  if (!Array.isArray(branch) || coveredMessages.length === 0) return -1;
  const indexByMessage = new Map<unknown, number>();
  for (let i = 0; i < branch.length; i++) {
    const e = branch[i];
    if (e?.type === "message" && e.message) indexByMessage.set(e.message, i);
  }
  for (let m = coveredMessages.length - 1; m >= 0; m--) {
    const idx = indexByMessage.get(coveredMessages[m]);
    if (idx !== undefined) return idx + 1;
  }
  return -1;
}

/**
 * Count the messages that remain LIVE in context after a compaction with the
 * given firstKeptEntryId anchor: message entries from the anchor (inclusive)
 * to the branch end, minus any the recovery path omitted. A `context_edit`
 * with `replacement === null` removes the TARGET from model context without
 * removing it from the branch, so counting branch messages alone overcounts by
 * the omitted attempts (exactly the entries overflow recovery appends after
 * the anchor). Returns undefined when the anchor is missing from the branch
 * (degrade - telemetry is never wrong, at worst absent).
 */
export function countKeptMessages(
  branch: Array<{
    id: string;
    type?: string;
    message?: any;
    targetId?: string;
    replacement?: unknown;
  }>,
  firstKeptEntryId: string | undefined,
): number | undefined {
  if (!firstKeptEntryId) return undefined;
  const anchorIndex = branch.findIndex((entry) => entry.id === firstKeptEntryId);
  if (anchorIndex < 0) return undefined;
  // Effective omissions, last edit per target wins (pi keeps a Map keyed by
  // targetId): a later non-null replacement re-includes the target.
  const omitted = new Set<string>();
  for (const entry of branch) {
    if (entry?.type !== "context_edit" || !entry.targetId) continue;
    if (entry.replacement === null) omitted.add(entry.targetId);
    else omitted.delete(entry.targetId);
  }
  let kept = 0;
  for (let i = anchorIndex; i < branch.length; i++) {
    const entry = branch[i];
    if (entry?.type === "message" && entry.message && !omitted.has(entry.id)) kept++;
  }
  return kept;
}

/**
 * Stable fingerprint over the compaction INPUT (Pattern 8 delta-only borrow):
 * sha256(branchLength + "|" + entryIds(messagesToSummarize).join(",") + "|" +
 * firstKeptEntryId). Entry ids are stable across turns; timestamps and token
 * counts are excluded because they drift and would defeat the skip.
 *
 * Messages in messagesToSummarize are the same object references as
 * branch[i].message (pi-core's prepareCompaction pushes entry.message), so
 * entry ids are recovered by identity, in branch order.
 */
export function computeCompactionFingerprint(
  branch: Array<{ id: string; type?: string; message?: any }>,
  messagesToSummarize: unknown[],
  firstKeptEntryId: string | undefined,
): string {
  const summarizeSet = new Set(messagesToSummarize);
  const ids: string[] = [];
  for (const entry of branch) {
    if (entry?.type === "message" && entry.message && summarizeSet.has(entry.message)) {
      ids.push(entry.id);
    }
  }
  return createHash("sha256")
    .update(`${branch.length}|${ids.join(",")}|${firstKeptEntryId ?? ""}`)
    .digest("hex");
}

// Verify / rollback stage (light path).
// A compaction that "succeeds" can still destroy context silently: an
// empty/boilerplate summary (the STEP 0.75 defect class), a summary larger than
// the dropped span (budget not recovered), or a branch left incoherent (missing
// first-kept anchor). Recording "success" on any truthy result with no
// coherence or budget validation is exactly that silent destruction.
//
// Light path: validation + honest failure feedback. NO destructive rollback —
// pi-core 0.84.2 has no snapshot mechanism; the branch file is append-only and
// originals are recoverable via context_navigate/archive (the append-only
// archive preserves every compaction's originals batch).

/**
 * Verify a completed compaction BEFORE recording success.
 *
 * - Coherence: compactionEntry must exist with a non-empty summary (trim
 *   length > 0) and firstKeptEntryId must be present. An empty summary is the
 *   STEP 0.75 defect class — caught here even though prevents it at the
 *   source.
 * - Budget: post-compaction usage (recomputed via analyzeSession) must be
 *   strictly below the pre-compaction usage captured at session_before_compact
 *   (<= 1pp slack: a drop of 1pp or less is a no-op treadmill). Only enforced
 *   when a pre-compaction value was captured; analysis failure degrades to
 *   coherence-only and never fails a compaction on missing telemetry.
 *
 * Returns { ok: true } when verification passes, or { ok: false, reason } with a
 * specific reason ("coherence..." vs "budget...").
 */
export function verifyCompactionResult(
  event: {
    compactionEntry?: { id?: string; summary?: string };
    firstKeptEntryId?: string;
  },
  ctx: ExtensionContext,
  preCompactionUsagePercent: number | undefined,
): { ok: boolean; reason?: string } {
  // Coherence: non-empty summary + first-kept anchor present.
  const summary = event.compactionEntry?.summary?.trim() ?? "";
  if (summary.length === 0) {
    return {
      ok: false,
      reason: "coherence: compaction summary is empty (STEP 0.75 defect class)",
    };
  }
  if (!event.firstKeptEntryId) {
    return {
      ok: false,
      reason: "coherence: firstKeptEntryId missing — branch anchor lost",
    };
  }
  // Budget: post-compaction usage must be strictly below the pre-compaction
  // usage captured at session_before_compact (<= 1pp slack).
  if (preCompactionUsagePercent !== undefined) {
    let postUsagePercent = 0;
    try {
      postUsagePercent = analyzeSession(ctx).usage.percent;
    } catch {
      /* analysis unavailable - cannot verify budget; do not fail the compaction */
    }
    if (postUsagePercent >= preCompactionUsagePercent - 1) {
      return {
        ok: false,
        reason:
          `budget: post-compaction usage ${postUsagePercent.toFixed(1)}% did not drop ` +
          `below pre-compaction ${preCompactionUsagePercent.toFixed(1)}% (<=1pp slack)`,
      };
    }
  }
  return { ok: true };
}
