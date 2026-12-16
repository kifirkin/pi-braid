/**
 * Scratchpad handlers - plan step lifecycle.
 *
 * Owns `add_plan`, `mark_done`, `remove_plan` and `elevate_to_plan`: adding
 * steps (with an optional `[budget: N]` suffix), closing a step into the done
 * list, removing a step by id or text, and promoting text to a plan step.
 */

import { nextId } from "../../../lib/utils/id.js";
import type { DoneItem, PlanStep, TaskScratchpad } from "./types.js";
import { ambiguousReference, capPush, findByIdOrText, RECYCLE, mutateAndSave } from "./utils.js";
import type { HandlerResult } from "./handlers-types.js";

// 2. Plan Lifecycle

export async function handleAddPlan(pad: TaskScratchpad, text: string): Promise<HandlerResult> {
  if (!text.trim()) {
    return {
      resultText: "add_plan requires non-empty 'text' describing the step.",
    };
  }
  let budgetCalls: number | undefined;
  let planText = text;
  const budgetMatch = text.match(/\s*\[budget:\s*(\d+)\]\s*$/i);
  if (budgetMatch) {
    budgetCalls = parseInt(budgetMatch[1], 10);
    planText = text.slice(0, budgetMatch.index!).trim();
  }
  const step: PlanStep = {
    id: nextId("pl"),
    text: planText,
    budgetCalls,
    spentCalls: 0,
    startTurn: pad.session.turn,
    doneTurn: 0,
    startTotalCalls: 0,
  };
  const budgetStr = budgetCalls ? ` [budget: ${budgetCalls} calls]` : "";
  capPush(pad.plan, step, RECYCLE.MAX_PLAN);
  const saveError = await mutateAndSave(pad);
  return {
    resultText: `Step added: ${planText}${budgetStr} (id: ${step.id})`,
    saveError: saveError ?? undefined,
  };
}

export async function handleMarkDone(
  pad: TaskScratchpad,
  text: string,
  idOrText: string | undefined,
): Promise<HandlerResult> {
  // Accept either text match (legacy) or id (preferred), resolved by the
  // shared resolver so a quoted fragment closes the step it was cut from.
  const target = idOrText ?? text;
  const lookup = findByIdOrText(pad.plan, target, (s) => s.text);
  if (lookup.status === "ambiguous") {
    return {
      resultText: ambiguousReference("plan step", target, lookup.candidates, (s) => s.text),
    };
  }
  const step = lookup.status === "found" ? lookup.item : null;
  const now = Date.now();
  if (step) {
    step.doneTurn = pad.session.turn;
    const doneItem: DoneItem = {
      id: nextId("dn"),
      text: step.text,
      turn: pad.session.turn,
      addedAt: now,
    };
    capPush(pad.done, doneItem, RECYCLE.MAX_DONE);
    const saveError = await mutateAndSave(pad);
    return {
      resultText: `Completed: ${doneItem.text} (id: ${doneItem.id})`,
      saveError: saveError ?? undefined,
    };
  }
  // Fallback: id provided but no matching plan step
  if (idOrText) {
    return {
      resultText: `Plan step not found: ${idOrText}. Use scratchpad read to list available steps.`,
    };
  }
  // Fallback: text match only (legacy), add to done directly
  if (!text.trim()) {
    return {
      resultText: "mark_done requires an 'id' (from add_plan) or 'text' (matching a plan step).",
    };
  }
  const doneItem: DoneItem = {
    id: nextId("dn"),
    text,
    turn: pad.session.turn,
    addedAt: now,
  };
  capPush(pad.done, doneItem, RECYCLE.MAX_DONE);
  const saveError = await mutateAndSave(pad);
  return {
    resultText: `Completed: ${doneItem.text} (id: ${doneItem.id})`,
    saveError: saveError ?? undefined,
  };
}

export async function handleRemovePlan(
  pad: TaskScratchpad,
  target: string | undefined,
): Promise<HandlerResult> {
  if (!target) {
    return { resultText: "remove_plan requires 'id' or 'text'." };
  }
  const lookup = findByIdOrText(pad.plan, target, (s) => s.text);
  if (lookup.status === "ambiguous") {
    return {
      resultText: ambiguousReference("plan step", target, lookup.candidates, (s) => s.text),
    };
  }
  if (lookup.status === "missing") {
    return { resultText: `Plan step not found: ${target}` };
  }
  pad.plan.splice(lookup.index, 1);
  const saveError = await mutateAndSave(pad);
  return {
    resultText: `Plan step removed: ${lookup.item.text} (id: ${lookup.item.id})`,
    saveError: saveError ?? undefined,
  };
}

export async function handleElevateToPlan(
  pad: TaskScratchpad,
  text: string,
): Promise<HandlerResult> {
  if (text) {
    const step: PlanStep = {
      id: nextId("pl"),
      text,
      budgetCalls: undefined,
      spentCalls: 0,
      startTurn: pad.session.turn,
      doneTurn: 0,
      startTotalCalls: 0,
    };
    capPush(pad.plan, step, RECYCLE.MAX_PLAN);
  }
  const saveError = await mutateAndSave(pad);
  return {
    resultText: `Elevated to plan: ${text || "current plan"}`,
    saveError: saveError ?? undefined,
  };
}
