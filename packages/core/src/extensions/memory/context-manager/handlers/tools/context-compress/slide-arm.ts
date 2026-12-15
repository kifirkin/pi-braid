/**
 * Deterministic slide compaction arming shared by the slide tool action and
 * the usage-driven auto-arm.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as timerMod from "../../../../../scheduling/timer/index.js";
import { getCmState, log } from "../../shared.js";
import { compactionFloor, snapBoundaryOutsideToolBatch } from "../../tool-batch-boundary.js";
import { clampedBoundary } from "../../compaction.js";
import { scheduleCompactionAtBatchSettle } from "./batch-settle.js";
import { estimateKeptTokens } from "./helpers.js";

/** A slide arm that actually cuts the live slice. */
export interface SlideArmed {
  armed: true;
  cutEntryId: string;
  /** Branch index of the cut entry (the first kept entry). */
  cutIndex: number;
  /** Branch index the naive `branch.length - keepCount` request named. */
  requestedCutIndex: number;
  keptCount: number;
  droppedCount: number;
  /** The cut was clamped forward past the last compaction boundary. */
  clamped: boolean;
  /** The tool-batch snap moved the cut off the requested index. */
  snapped: boolean;
  /** Where the live slice started before this cut (0 when no compaction). */
  previousBoundaryIndex: number;
  /** Entry id at previousBoundaryIndex when the branch carried a compaction. */
  boundaryEntryId?: string;
  /** Estimated tokens the kept slice carries, from the auto-arm's estimator. */
  keptTokens: number;
}

/** Why a slide arm refused instead of queueing a no-op compaction. */
export type SlideArmRefusalReason = "no-session-manager" | "branch-too-short" | "nothing-to-drop";

export interface SlideArmRefusal {
  armed: false;
  reason: SlideArmRefusalReason;
  /** One sentence saying what pinned the cut (names the keep or boundary entry). */
  message: string;
  /** The concrete next step the caller can take. */
  nextStep: string;
  keepCount: number;
  branchLength: number;
  requestedCutIndex?: number;
  effectiveCutIndex?: number;
  previousBoundaryIndex?: number;
  boundaryEntryId?: string;
}

export type SlideArmResult = SlideArmed | SlideArmRefusal;

/**
 * Arm a deterministic slide compaction (no LLM call): cut the oldest entries
 * so the most recent `keepCount` stay live. Shared by the slide tool action
 * and the usage-driven auto-arm, so both produce the same cut shape: the
 * boundary is snapped out of any tool batch, the slide state is persisted for
 * the SLIDE_MODE compaction branch, an audit entry is appended, and the
 * trigger is queued for the settle drain.
 *
 * A cut that does not move the live boundary forward (the effective cut index
 * sits at or behind the branch's last compaction anchor, or at the branch
 * start with no compaction) drops nothing: the kept slice is the current live
 * slice. Such a slide is refused before any state write, so no `slideMode`,
 * audit entry, timer cancellation or queued compaction is produced for it.
 */
export function armSlideCompaction(pi: ExtensionAPI, ctx: any, keepCount: number): SlideArmResult {
  const sm = ctx.sessionManager;
  if (!sm || typeof sm.getBranch !== "function") {
    return {
      armed: false,
      reason: "no-session-manager",
      message: "session manager not available; no branch to slide",
      nextStep: "retry once the session manager is attached",
      keepCount,
      branchLength: 0,
    };
  }
  const branch = sm.getBranch() ?? [];
  if (branch.length <= keepCount) {
    return {
      armed: false,
      reason: "branch-too-short",
      message: `branch has ${branch.length} entries, which is <= keep (${keepCount}); nothing to slide`,
      nextStep: `pass a keep value below the branch length (<= ${Math.max(0, branch.length - 1)})`,
      keepCount,
      branchLength: branch.length,
    };
  }

  // The slide cut is a supplied boundary: snap it out of any tool batch it
  // lands in (HTTP 400: a kept slice that opens with a tool result has no
  // preceding tool_calls), and keep it in front of the branch's most recent
  // compaction (a cut behind one resurrects every message it folded).
  const requestedCutIndex = branch.length - keepCount;
  const snappedIndex = snapBoundaryOutsideToolBatch(branch, requestedCutIndex);
  const clamped = clampedBoundary(branch, snappedIndex, "Slide window");
  const cutIndex = clamped.index;

  // The live set starts at the last compaction's anchor (where pi's projection
  // begins) or at index 0 when the branch carries no compaction. A cut at or
  // behind that index keeps the current live slice unchanged: the compaction
  // would land, post its own summary and consume a cycle, and drop no live
  // entry (the measured five-fire session: every slide wrote the same anchor).
  const floor = compactionFloor(branch);
  const previousBoundaryIndex = floor ? floor.anchorIndex : 0;
  const boundaryEntryId = floor
    ? (branch[previousBoundaryIndex] as { id?: string } | undefined)?.id
    : undefined;
  if (cutIndex <= previousBoundaryIndex) {
    const anchorPhrase = floor
      ? `the last compaction boundary (entry ${boundaryEntryId ?? `#${previousBoundaryIndex}`})`
      : "the start of the branch";
    const where = requestedCutIndex < previousBoundaryIndex ? "before" : "at";
    const maxUsefulKeep = branch.length - previousBoundaryIndex - 1;
    const nextStep =
      maxUsefulKeep >= 1
        ? `pass a smaller keep (<= ${maxUsefulKeep}) to cut into the live slice`
        : "nothing left to slide: the live slice is already a single entry";
    return {
      armed: false,
      reason: "nothing-to-drop",
      message: `slide would keep every entry: cut for keep=${keepCount} landed ${where} ${anchorPhrase}; nothing would drop. Next: ${nextStep}`,
      nextStep,
      keepCount,
      branchLength: branch.length,
      requestedCutIndex,
      effectiveCutIndex: cutIndex,
      previousBoundaryIndex,
      boundaryEntryId,
    };
  }

  const cutEntryId = branch[cutIndex].id;
  const keptCount = branch.length - cutIndex;
  const droppedCount = cutIndex;
  const keptTokens = estimateKeptTokens(branch.slice(cutIndex));

  // Persist slide-mode state for session_before_compact to consume.
  try {
    getCmState(ctx).slideMode = {
      active: true,
      cutEntryId,
      keepCount: keptCount,
      droppedCount,
      timestamp: Date.now(),
    };
  } catch {
    log.warn("[context-compress] Failed to persist slideMode");
  }

  // Record the slide operation as a custom entry for audit trail.
  try {
    pi.appendEntry("context_compress_slide", {
      keep: keepCount,
      dropped: droppedCount,
      branchLength: branch.length,
      timestamp: Date.now(),
    });
  } catch {
    // Non-fatal - audit trail is best-effort
  }

  // Cancel stale resume timers from previous compaction cycles.
  try {
    const sessionId =
      (
        ctx as { sessionManager?: { getSessionId?: () => string } }
      )?.sessionManager?.getSessionId?.() ?? "anonymous";
    timerMod.cancelTimersByTag(sessionId, "compaction-resume");
    timerMod.cancelTimersByTag(sessionId, "auto-compaction-resume");
  } catch {
    // Non-fatal
  }

  scheduleCompactionAtBatchSettle(
    pi,
    ctx,
    { customInstructions: "SLIDE_MODE:true" },
    { kind: "slide", cutEntryId },
  );
  return {
    armed: true,
    cutEntryId,
    cutIndex,
    requestedCutIndex,
    keptCount,
    droppedCount,
    clamped: clamped.clamped,
    snapped: snappedIndex !== requestedCutIndex,
    previousBoundaryIndex,
    boundaryEntryId,
    keptTokens,
  };
}
