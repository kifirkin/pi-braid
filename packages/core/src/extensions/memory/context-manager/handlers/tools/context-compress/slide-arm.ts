/**
 * Deterministic slide compaction arming shared by the slide tool action and
 * the usage-driven auto-arm.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as timerMod from "../../../../../scheduling/timer/index.js";
import { getCmState, log } from "../../shared.js";
import { snapBoundaryOutsideToolBatch } from "../../tool-batch-boundary.js";
import { clampedBoundary } from "../../compaction.js";
import { scheduleCompactionAtBatchSettle } from "./batch-settle.js";

/**
 * Arm a deterministic slide compaction (no LLM call): cut the oldest entries
 * so the most recent `keepCount` stay live. Shared by the slide tool action
 * and the usage-driven auto-arm, so both produce the same cut shape: the
 * boundary is snapped out of any tool batch, the slide state is persisted for
 * the SLIDE_MODE compaction branch, an audit entry is appended, and the
 * trigger is queued for the settle drain. Returns null when the branch is not
 * longer than the keep window (nothing to slide).
 */
export function armSlideCompaction(
  pi: ExtensionAPI,
  ctx: any,
  keepCount: number,
): { cutEntryId: string; keptCount: number; droppedCount: number } | null {
  const sm = ctx.sessionManager;
  if (!sm || typeof sm.getBranch !== "function") return null;
  const branch = sm.getBranch() ?? [];
  if (branch.length <= keepCount) return null;

  // The slide cut is a supplied boundary: snap it out of any tool batch it
  // lands in (HTTP 400: a kept slice that opens with a tool result has no
  // preceding tool_calls), and keep it in front of the branch's most recent
  // compaction (a cut behind one resurrects every message it folded).
  const cutIndex = clampedBoundary(
    branch,
    snapBoundaryOutsideToolBatch(branch, branch.length - keepCount),
    "Slide window",
  ).index;
  const cutEntryId = branch[cutIndex].id;
  const keptCount = branch.length - cutIndex;
  const droppedCount = cutIndex;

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
  return { cutEntryId, keptCount, droppedCount };
}
