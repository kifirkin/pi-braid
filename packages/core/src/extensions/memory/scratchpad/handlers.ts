/**
 * Scratchpad action handlers - entry point and action dispatch table.
 *
 * Each handler group is a function that takes the action-specific params
 * plus the loaded pad, mutates the pad, returns the result text and
 * (optionally) a save error. The per-action logic is split into sibling
 * parts; this module re-exports every handler so the original path stays
 * the public surface, and maps action names to handlers in ACTION_DISPATCH.
 * Pure (no I/O) - all persistence is handled by mutateAndSave in utils.ts.
 *
 * Parts:
 *   - handlers-types.ts - HandlerResult, the shape every handler returns
 *   - handlers-read.ts - read, continue, set_goal
 *   - handlers-plan.ts - add_plan, mark_done, remove_plan, elevate_to_plan
 *   - handlers-items.ts - notes/decisions/hypotheses, clear_done, archive_done
 *   - handlers-learning.ts - add_learning, add_constraint, remove_constraint, persist_learnings
 *   - handlers-maintenance.ts - note_compact, update_session, elevate_to_goal
 */

import type { TaskScratchpad } from "./types.js";
import type { HandlerResult } from "./handlers-types.js";
import { handleContinue, handleRead, handleSetGoal } from "./handlers-read.js";
import {
  handleAddPlan,
  handleElevateToPlan,
  handleMarkDone,
  handleRemovePlan,
} from "./handlers-plan.js";
import {
  handleAddDecision,
  handleAddHypothesis,
  handleAddNote,
  handleArchiveDone,
  handleClearDone,
  handleRemoveDecision,
  handleRemoveHypothesis,
  handleRemoveNote,
} from "./handlers-items.js";
import {
  handleAddConstraint,
  handleAddLearning,
  handlePersistLearnings,
  handleRemoveConstraint,
} from "./handlers-learning.js";
import {
  handleElevateToGoal,
  handleNoteCompact,
  handleUpdateSession,
} from "./handlers-maintenance.js";

export type { HandlerResult } from "./handlers-types.js";

export {
  handleRead,
  handleContinue,
  handleSetGoal,
  handleAddPlan,
  handleMarkDone,
  handleRemovePlan,
  handleElevateToPlan,
  handleAddDecision,
  handleAddHypothesis,
  handleAddNote,
  handleRemoveNote,
  handleRemoveDecision,
  handleRemoveHypothesis,
  handleClearDone,
  handleArchiveDone,
  handleAddConstraint,
  handleRemoveConstraint,
  handleAddLearning,
  handlePersistLearnings,
  handleNoteCompact,
  handleUpdateSession,
  handleElevateToGoal,
};

// Dispatch table: each entry maps an action name to a function with the
// canonical (pad, params, text, idOrText, priorGoal) signature. Extra params
// (filter, expires_in_ms, category, etc.) are extracted from the raw params
// Record inside each dispatch function body.

export type ActionFn = (
  pad: TaskScratchpad,
  params: Record<string, unknown>,
  text: string,
  idOrText: string,
  priorGoal: string,
) => HandlerResult | Promise<HandlerResult>;

export const ACTION_DISPATCH: Record<string, ActionFn> = {
  read: (p, params) => handleRead(p, params.filter as any),
  continue: (p) => handleContinue(p),
  set_goal: (p, params, text, _idOrText, priorGoal) => handleSetGoal(p, text, priorGoal),
  add_plan: (p, _params, text) => handleAddPlan(p, text),
  mark_done: (p, _params, text, idOrText) => handleMarkDone(p, text, idOrText),
  add_decision: (p, _params, text) => handleAddDecision(p, text),
  add_hypothesis: (p, _params, text) => handleAddHypothesis(p, text),
  add_note: (p, _params, text) => handleAddNote(p, text),
  update_session: (p, params) => handleUpdateSession(p, params),
  add_constraint: (p, params, text) =>
    handleAddConstraint(p, text, params.expires_in_ms as number | undefined),
  remove_constraint: (p, params, text, idOrText) => {
    // Canonical id-or-text path (params.id ?? text), same as every sibling
    // remove_*; constraint_id kept for backward compatibility.
    const constraintId = idOrText || (params.constraint_id as string | undefined) || "";
    return handleRemoveConstraint(p, constraintId);
  },
  add_learning: (p, params) =>
    handleAddLearning(
      p,
      params.category as string | undefined,
      params.content as string | undefined,
      params.scope as string[] | undefined,
    ),
  persist_learnings: (p) => handlePersistLearnings(p),
  note_compact: (p) => handleNoteCompact(p),
  elevate_to_goal: (p, _params, text) => handleElevateToGoal(p, text),
  elevate_to_plan: (p, _params, text) => handleElevateToPlan(p, text),
  remove_plan: (p, _params, _text, idOrText) => handleRemovePlan(p, idOrText),
  remove_note: (p, _params, _text, idOrText) => handleRemoveNote(p, idOrText),
  remove_decision: (p, _params, _text, idOrText) => handleRemoveDecision(p, idOrText),
  remove_hypothesis: (p, _params, _text, idOrText) => handleRemoveHypothesis(p, idOrText),
  clear_done: (p) => handleClearDone(p),
  archive_done: (p) => handleArchiveDone(p),
};
