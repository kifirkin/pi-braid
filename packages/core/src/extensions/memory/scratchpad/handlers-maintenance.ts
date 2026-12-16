/**
 * Scratchpad handlers - maintenance and elevation.
 *
 * Owns `note_compact` (FIFO recycling through `scratchpadClean`),
 * `update_session` (turn, phase, mode) and `elevate_to_goal`.
 */

import type { SessionPhase, TaskScratchpad } from "./types.js";
import { mutateAndSave, scratchpadClean } from "./utils.js";
import type { HandlerResult } from "./handlers-types.js";

// 5. Maintenance

export async function handleNoteCompact(pad: TaskScratchpad): Promise<HandlerResult> {
  const stats = scratchpadClean(pad);
  // Skip the disk write when nothing was pruned.
  if (stats.total_pruned > 0) {
    const saveError = await mutateAndSave(pad);
    return {
      resultText: `Scratchpad compacted: plan(-${stats.pruned_plan}), done(-${stats.pruned_done}), decisions(-${stats.pruned_decisions}), hypotheses(-${stats.pruned_hypotheses}), notes(-${stats.pruned_notes})`,
      saveError: saveError ?? undefined,
    };
  }
  return { resultText: "Scratchpad already compact (nothing to prune)." };
}

export async function handleUpdateSession(
  pad: TaskScratchpad,
  params: Record<string, unknown>,
): Promise<HandlerResult> {
  if (params.turn !== undefined) pad.session.turn = params.turn as number;
  if (params.phase !== undefined) pad.session.phase = params.phase as SessionPhase;
  if (params.mode !== undefined)
    pad.session.mode = params.mode as "normal" | "deep_think" | "recovery";
  pad.session.updated_at = Date.now();
  const saveError = await mutateAndSave(pad);
  return {
    resultText: `Session: turn=${pad.session.turn}, phase=${pad.session.phase}, mode=${pad.session.mode}`,
    saveError: saveError ?? undefined,
  };
}

export async function handleElevateToGoal(
  pad: TaskScratchpad,
  text: string,
): Promise<HandlerResult> {
  if (text) {
    if (pad.goal && pad.goal !== "Untitled") pad.prior_goal = pad.goal;
    pad.goal = text;
  }
  const saveError = await mutateAndSave(pad);
  return {
    resultText: `Elevated to goal: ${text || "current goal"}`,
    saveError: saveError ?? undefined,
  };
}
