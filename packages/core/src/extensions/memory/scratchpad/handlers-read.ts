/**
 * Scratchpad handlers - state inspection and goal management.
 *
 * Owns `read` (the formatted pad, optionally filtered), `continue` (the
 * resumption digest) and `set_goal` (which keeps the goal it replaced as
 * `prior_goal`).
 */

import type { TaskScratchpad } from "./types.js";
import { formatScratchpad, formatContinueDigest } from "./format.js";
import { mutateAndSave } from "./utils.js";
import type { HandlerResult } from "./handlers-types.js";

// 1. Read / Continue / Set Goal

export function handleRead(
  pad: TaskScratchpad,
  filter?: {
    ids?: string[];
    sinceTurn?: number;
    untilTurn?: number;
    category?: string;
    limit?: number;
  },
): HandlerResult {
  return { resultText: formatScratchpad(pad, filter) };
}

export function handleContinue(pad: TaskScratchpad): HandlerResult {
  return { resultText: formatContinueDigest(pad) };
}

export async function handleSetGoal(
  pad: TaskScratchpad,
  text: string,
  priorGoal: string,
): Promise<HandlerResult> {
  if (!text.trim()) {
    return {
      resultText: "set_goal requires non-empty 'text' describing the objective.",
    };
  }
  if (pad.goal && pad.goal !== "Untitled" && pad.goal !== text) {
    pad.prior_goal = pad.goal;
  }
  pad.goal = text;
  pad.prior_goal = pad.prior_goal || priorGoal;
  const saveError = await mutateAndSave(pad);
  return {
    resultText: `Goal set: ${text}`,
    saveError: saveError ?? undefined,
  };
}
