/**
 * Scratchpad handlers - learnings and constraints.
 *
 * Owns `add_learning`, `persist_learnings`, `add_constraint` and
 * `remove_constraint`: category resolution and alias lookup for learnings,
 * the persisted flag flip, and typed constraint creation/removal.
 */

import type { Constraint, KeyLearning, TaskScratchpad } from "./types.js";
import {
  ambiguousReference,
  capPush,
  findByIdOrText,
  generateConstraintId,
  generateLearningId,
  resolveCategory,
  RECYCLE,
  VALID_LEARNING_CATEGORIES,
  mutateAndSave,
} from "./utils.js";
import type { HandlerResult } from "./handlers-types.js";

// 4. Learning / Constraint

export async function handleAddConstraint(
  pad: TaskScratchpad,
  text: string,
  expires_in_ms: number | undefined,
): Promise<HandlerResult> {
  if (!text.trim()) {
    return {
      resultText: "add_constraint requires non-empty 'text' in format 'type|description'.",
    };
  }
  // Format: "type|description"
  const [type, ...descParts] = text.split("|");
  const desc = descParts.join("|") || type;
  const cType = (type as Constraint["type"]) || "custom";
  const constraint: Constraint = {
    id: generateConstraintId(),
    type: ["blocker", "enforcement_rule", "invariant", "custom"].includes(cType) ? cType : "custom",
    description: desc,
    added_at: Date.now(),
    expires_at: expires_in_ms ? Date.now() + expires_in_ms : 0,
    acknowledged: false,
  };
  capPush(pad.constraints, constraint, RECYCLE.MAX_CONSTRAINTS);
  const saveError = await mutateAndSave(pad);
  return {
    resultText: `Constraint added: [${constraint.type}] ${desc} (id: ${constraint.id})`,
    saveError: saveError ?? undefined,
  };
}

export async function handleRemoveConstraint(
  pad: TaskScratchpad,
  constraintId: string,
): Promise<HandlerResult> {
  // Constraints carry `description`, not `text`, so the shared resolver reads
  // the description as the row's text (the schema's documented text fallback
  // for remove_*).
  const lookup = findByIdOrText(pad.constraints, constraintId, (c) => c.description);
  if (lookup.status === "ambiguous") {
    return {
      resultText: ambiguousReference("constraint", constraintId, lookup.candidates, (c) => {
        return c.description;
      }),
    };
  }
  if (lookup.status === "found") {
    const removed = lookup.item;
    pad.constraints.splice(lookup.index, 1);
    const saveError = await mutateAndSave(pad);
    return {
      resultText: `Constraint removed: ${removed.id}`,
      saveError: saveError ?? undefined,
    };
  }
  return {
    resultText: `Constraint not found: ${constraintId}. Use scratchpad read to list constraints.`,
  };
}

export async function handleAddLearning(
  pad: TaskScratchpad,
  explicitCategory: string | undefined,
  explicitContent: string | undefined,
  explicitScope: string[] | undefined,
): Promise<HandlerResult> {
  // Single format: explicit category + content + scope.
  const rawCategory = (explicitCategory ?? "").trim();
  const content = (explicitContent ?? "").trim();
  const scope = Array.isArray(explicitScope) ? explicitScope : [];
  if (!rawCategory || !content) {
    return {
      resultText:
        `add_learning requires both 'category' and 'content'. ` +
        `Got: category=${JSON.stringify(explicitCategory)}, content=${JSON.stringify(explicitContent)}. ` +
        `Valid categories: ${VALID_LEARNING_CATEGORIES.join(", ")} (aliases accepted).`,
    };
  }

  const category = resolveCategory(rawCategory);
  if (!category) {
    return {
      resultText:
        `Invalid category: "${rawCategory}". ` +
        `Valid: ${VALID_LEARNING_CATEGORIES.join(", ")}. ` +
        `Common aliases: bug/defect->root_cause, insight/idiom->pattern, ` +
        `solution/patch->fix, rule/requirement->constraint, fact/codefact->codebase_fact.`,
    };
  }

  const learning: KeyLearning = {
    id: generateLearningId(),
    content,
    category,
    scope,
    added_at: Date.now(),
    persisted: false,
  };
  capPush(pad.key_learnings, learning, RECYCLE.MAX_LEARNINGS);
  const saveError = await mutateAndSave(pad);
  return {
    resultText: `Learning added: [${category}] ${content} (scope: ${scope.join(", ") || "all"}) (id: ${learning.id})`,
    saveError: saveError ?? undefined,
  };
}

export async function handlePersistLearnings(pad: TaskScratchpad): Promise<HandlerResult> {
  const unp = pad.key_learnings.filter((l) => !l.persisted);
  for (const l of unp) l.persisted = true;
  const saveError = await mutateAndSave(pad);
  return {
    resultText: `${unp.length} unp persisted learnings flagged for persistence (id: ${unp.map((l) => l.id).join(", ")})`,
    saveError: saveError ?? undefined,
  };
}
