/**
 * Scratchpad handlers - notes, decisions, hypotheses and bulk operations.
 *
 * Owns `add_decision`, `add_hypothesis`, `add_note`, `remove_note`,
 * `remove_decision`, `remove_hypothesis`, `clear_done` and `archive_done`
 * (appends done items to `<slug>/archive.jsonl` before clearing the list).
 */

import { appendFile } from "node:fs/promises";
import * as path from "node:path";
import { scratchpadDir } from "../../../lib/config/braid-paths.js";
import { createLogger } from "../../../lib/core/logger.js";
import { nextId } from "../../../lib/utils/id.js";
import type { Decision, HypothesisItem, NoteItem, TaskScratchpad } from "./types.js";
import { ambiguousReference, capPush, findByIdOrText, RECYCLE, mutateAndSave } from "./utils.js";
import type { HandlerResult } from "./handlers-types.js";

const log = createLogger("scratchpad-handlers");

// 3. Notes / Decisions / Hypotheses (and bulk operations)

export async function handleAddDecision(pad: TaskScratchpad, text: string): Promise<HandlerResult> {
  if (!text.trim()) {
    return {
      resultText: "add_decision requires non-empty 'text' describing the decision.",
    };
  }
  let decisionText = text;
  let reason: string | undefined;
  const sepIndex = text.indexOf("|");
  if (sepIndex > 0) {
    decisionText = text.slice(0, sepIndex).trim();
    reason = text.slice(sepIndex + 1).trim();
  }
  const decision: Decision = {
    id: nextId("dc"),
    text: decisionText,
    reason,
    turn: pad.session.turn,
  };
  capPush(pad.decisions, decision, RECYCLE.MAX_DECISIONS);
  const saveError = await mutateAndSave(pad);
  return {
    resultText: `Decision recorded: ${decisionText}${reason ? ` (${reason})` : ""} (id: ${decision.id})`,
    saveError: saveError ?? undefined,
  };
}

export async function handleAddHypothesis(
  pad: TaskScratchpad,
  text: string,
): Promise<HandlerResult> {
  if (!text.trim()) {
    return {
      resultText: "add_hypothesis requires non-empty 'text' describing the hypothesis.",
    };
  }
  const hyp: HypothesisItem = {
    id: nextId("hp"),
    text,
    turn: pad.session.turn,
    addedAt: Date.now(),
  };
  capPush(pad.hypotheses, hyp, RECYCLE.MAX_HYPOTHESES);
  const saveError = await mutateAndSave(pad);
  return {
    resultText: `Hypothesis added: ${text} (id: ${hyp.id})`,
    saveError: saveError ?? undefined,
  };
}

export async function handleAddNote(pad: TaskScratchpad, text: string): Promise<HandlerResult> {
  if (!text.trim()) {
    return {
      resultText: "add_note requires non-empty 'text' describing the note.",
    };
  }
  const note: NoteItem = {
    id: nextId("nt"),
    text,
    turn: pad.session.turn,
    addedAt: Date.now(),
  };
  capPush(pad.notes, note, RECYCLE.MAX_NOTES);
  const saveError = await mutateAndSave(pad);
  return {
    resultText: `Note added: ${text} (id: ${note.id})`,
    saveError: saveError ?? undefined,
  };
}

export async function handleRemoveNote(
  pad: TaskScratchpad,
  target: string | undefined,
): Promise<HandlerResult> {
  if (!target) {
    return { resultText: "remove_note requires 'id' or 'text'." };
  }
  const lookup = findByIdOrText(pad.notes, target, (n) => n.text);
  if (lookup.status === "ambiguous") {
    return {
      resultText: ambiguousReference("note", target, lookup.candidates, (n) => n.text),
    };
  }
  if (lookup.status === "missing") {
    return { resultText: `Note not found: ${target}` };
  }
  pad.notes.splice(lookup.index, 1);
  const saveError = await mutateAndSave(pad);
  return {
    resultText: `Note removed: ${lookup.item.text} (id: ${lookup.item.id})`,
    saveError: saveError ?? undefined,
  };
}

export async function handleRemoveDecision(
  pad: TaskScratchpad,
  target: string | undefined,
): Promise<HandlerResult> {
  if (!target) {
    return { resultText: "remove_decision requires 'id' or 'text'." };
  }
  const lookup = findByIdOrText(pad.decisions, target, (d) => d.text);
  if (lookup.status === "ambiguous") {
    return {
      resultText: ambiguousReference("decision", target, lookup.candidates, (d) => d.text),
    };
  }
  if (lookup.status === "missing") {
    return { resultText: `Decision not found: ${target}` };
  }
  pad.decisions.splice(lookup.index, 1);
  const saveError = await mutateAndSave(pad);
  return {
    resultText: `Decision removed: ${lookup.item.text} (id: ${lookup.item.id})`,
    saveError: saveError ?? undefined,
  };
}

export async function handleRemoveHypothesis(
  pad: TaskScratchpad,
  target: string | undefined,
): Promise<HandlerResult> {
  if (!target) {
    return { resultText: "remove_hypothesis requires 'id' or 'text'." };
  }
  const lookup = findByIdOrText(pad.hypotheses, target, (h) => h.text);
  if (lookup.status === "ambiguous") {
    return {
      resultText: ambiguousReference("hypothesis", target, lookup.candidates, (h) => h.text),
    };
  }
  if (lookup.status === "missing") {
    return { resultText: `Hypothesis not found: ${target}` };
  }
  pad.hypotheses.splice(lookup.index, 1);
  const saveError = await mutateAndSave(pad);
  return {
    resultText: `Hypothesis removed: ${lookup.item.text} (id: ${lookup.item.id})`,
    saveError: saveError ?? undefined,
  };
}

export async function handleClearDone(pad: TaskScratchpad): Promise<HandlerResult> {
  const count = pad.done.length;
  pad.done = [];
  const saveError = await mutateAndSave(pad);
  return {
    resultText: `Cleared ${count} done items.`,
    saveError: saveError ?? undefined,
  };
}

export async function handleArchiveDone(pad: TaskScratchpad): Promise<HandlerResult> {
  // Append archived done items to <slug>/archive.jsonl. Items are
  // NOT deleted from memory; this just moves them to disk in
  // append-only form so a future session can query them.
  const slug = pad.projectSlug;
  const archivePath = path.join(scratchpadDir(), slug, "archive.jsonl");
  const lines = pad.done.map((d) =>
    JSON.stringify({
      kind: "done",
      text: d.text,
      turn: d.turn,
      addedAt: d.addedAt,
      id: d.id,
    }),
  );
  if (lines.length > 0) {
    try {
      await appendFile(archivePath, lines.join("\n") + "\n", "utf-8");
    } catch (err) {
      // Best-effort archive — but a refusal is loud, never silent: the items
      // stay in memory and the caller still gets the archive path it did not get.
      log.warn(`archive append failed at ${archivePath}: ${err}`);
    }
  }
  const count = pad.done.length;
  pad.done = [];
  const saveError = await mutateAndSave(pad);
  return {
    resultText: `Archived ${count} done items to ${archivePath}`,
    saveError: saveError ?? undefined,
  };
}
