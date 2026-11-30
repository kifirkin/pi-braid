/**
 * Regression fixture: scratchpad remove_constraint accepts the documented `id`.
 *
 * Coverage:
 * - remove_constraint honors the canonical id-or-text argument (`params.id ?? text`)
 *   that every sibling remove_* handler receives: a constraint present in the pad is
 *   removed when the caller passes only `id` (the schema-documented parameter). The
 *   pre-fix dispatch entry read `params.constraint_id ?? text` instead, so this exact
 *   call answered "Constraint not found: " for a constraint that existed.
 * - the documented text fallback works for constraints: an exact `description` match
 *   removes the entry, because Constraint carries `description`, not `text`.
 * - an unknown id still answers "Constraint not found: <id>" with the read hint.
 * - the legacy `constraint_id` parameter keeps working.
 * - the shared resolver, driven at the dispatch boundary: a fragment that appears
 *   in one row only removes that row, a fragment whose case and wrapping differ
 *   from the row still matches, a fragment shared by two rows removes nothing and
 *   lists every candidate by id with its first sixty characters, an exact id wins
 *   over a shared fragment, and a fragment matching nothing keeps each verb's
 *   existing wording character for character.
 * - `mark_done` resolves through the same rule instead of its own comparison, so a
 *   quoted fragment closes its step and a shared fragment closes nothing.
 * - the blank-selector boundary of the same id-or-text read, driven through
 *   the registered tool: `mark_done` with a blank `id` finds the plan step by
 *   its text (pre-fix it fell into the legacy add-a-done path and left the
 *   step open), an unmatched text refuses by name, and `read` with a blank
 *   `filter.untilTurn` (converted to 0 by argument validation) applies no turn
 *   filter instead of dropping every item that has a turn.
 *
 * Run: node test/runtime/memory/test-scratchpad-remove-constraint.mjs
 */

import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// ── Hermetic settings isolation (same seam as sibling fixtures) ──
const FAKE_HOME = mkdtempSync(join(tmpdir(), "scratchpad-remove-constraint-"));
process.env.HOME = FAKE_HOME;
mkdirSync(join(FAKE_HOME, ".pi", "agent"), { recursive: true });
writeFileSync(join(FAKE_HOME, ".pi", "agent", "settings.json"), JSON.stringify({}));

const { ACTION_DISPATCH } = await import(
  join(ROOT, "dist/extensions/memory/scratchpad/handlers.js")
);

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (err) {
    failed++;
    console.log(`FAIL ${name}\n     ${err.message}`);
  }
}

/** Minimal TaskScratchpad: only the collections the constraint path touches. */
function freshPad() {
  const now = Date.now();
  return {
    goal: "test",
    prior_goal: "",
    plan: [],
    done: [],
    decisions: [],
    hypotheses: [],
    notes: [],
    session: {
      turn: 0,
      phase: "executing",
      mode: "normal",
      last_compact_turn: 0,
      session_start: now,
      updated_at: now,
    },
    constraints: [],
    key_learnings: [],
    updatedAt: now,
    projectSlug: "test-remove-constraint",
  };
}

/** The tool computes this once and hands it to the dispatch entry (index.ts). */
function dispatchRemoveConstraint(pad, params, text = "") {
  const idOrText = params.id ?? text;
  return ACTION_DISPATCH.remove_constraint(pad, params, text, idOrText, "");
}

function seed(pad, id, description) {
  pad.constraints.push({
    id,
    type: "custom",
    description,
    added_at: Date.now(),
    expires_at: 0,
    acknowledged: false,
  });
}

await test("remove_constraint removes by the documented id parameter", async () => {
  const pad = freshPad();
  seed(pad, "con-abc123", "keep the repo private until publication");
  const r = await dispatchRemoveConstraint(pad, { id: "con-abc123" });
  assert.equal(pad.constraints.length, 0, `expected removal, got: ${r.resultText}`);
  assert.match(r.resultText, /^Constraint removed: con-abc123$/);
});

await test("remove_constraint falls back to an exact description match", async () => {
  const pad = freshPad();
  seed(pad, "con-def456", "no package-lock edits");
  const r = await dispatchRemoveConstraint(pad, { id: "no package-lock edits" });
  assert.equal(pad.constraints.length, 0, `expected description match, got: ${r.resultText}`);
});

await test("unknown id reports not-found with the read hint", async () => {
  const pad = freshPad();
  seed(pad, "con-ghi789", "stays");
  const r = await dispatchRemoveConstraint(pad, { id: "con-nope" });
  assert.equal(pad.constraints.length, 1);
  assert.match(r.resultText, /^Constraint not found: con-nope/);
  assert.match(r.resultText, /scratchpad read/);
});

await test("legacy constraint_id parameter still removes", async () => {
  const pad = freshPad();
  seed(pad, "con-jkl012", "legacy path");
  const r = await ACTION_DISPATCH.remove_constraint(pad, { constraint_id: "con-jkl012" }, "", "");
  assert.equal(pad.constraints.length, 0, `expected legacy removal, got: ${r.resultText}`);
});

// ── Fragment resolution: one rule for every remove verb and mark_done ───────

function seedPlan(pad, id, text) {
  pad.plan.push({
    id,
    text,
    spentCalls: 0,
    startTurn: 0,
    doneTurn: 0,
    startTotalCalls: 0,
  });
}

/** Drive one remove verb the way index.ts does: `params.id ?? text` becomes idOrText. */
function dispatchRemove(action, pad, idOrText) {
  return ACTION_DISPATCH[action](pad, { id: idOrText }, "", idOrText, "");
}

await test("remove_plan removes the row a unique fragment names", async () => {
  const pad = freshPad();
  const row = "Resolution order: exact id, exact normalized text, then the unique substring";
  seedPlan(pad, "pl-resolve1", row);
  const r = await dispatchRemove("remove_plan", pad, "then the unique substring");
  console.log(`     ${r.resultText}`);
  assert.equal(pad.plan.length, 0, `expected removal, got: ${r.resultText}`);
  assert.match(r.resultText, /^Plan step removed: /);
  assert.match(r.resultText, /\(id: pl-resolve1\)$/);
});

await test("a fragment matches across case and wrapping differences", async () => {
  const pad = freshPad();
  seedPlan(pad, "pl-wrap0001", "a step written\nacross two lines and then continued");
  const r = await dispatchRemove("remove_plan", pad, "WRITTEN   Across Two Lines");
  assert.equal(pad.plan.length, 0, `expected removal, got: ${r.resultText}`);
  assert.match(r.resultText, /pl-wrap0001/);
});

await test("an ambiguous fragment removes nothing and lists every candidate", async () => {
  const pad = freshPad();
  seedPlan(pad, "pl-ambig001", "deploy the staging cluster, then verify the shared phrase");
  seedPlan(pad, "pl-ambig002", "review the shared phrase before the deploy lands");
  const r = await dispatchRemove("remove_plan", pad, "shared phrase");
  console.log(`     ${r.resultText}`);
  assert.equal(pad.plan.length, 2, "an ambiguous fragment must remove nothing");
  assert.match(r.resultText, /^Ambiguous plan step reference: "shared phrase" matches 2 entries/);
  assert.match(r.resultText, /pl-ambig001/);
  assert.match(r.resultText, /pl-ambig002/);
  assert.doesNotMatch(r.resultText, /Plan step removed/);
});

await test("an ambiguity refusal cuts each candidate's text at sixty characters", async () => {
  const pad = freshPad();
  const rowA = "shared " + "a".repeat(80);
  const rowB = "shared " + "b".repeat(80);
  seedPlan(pad, "pl-cut00001", rowA);
  seedPlan(pad, "pl-cut00002", rowB);
  const r = await dispatchRemove("remove_plan", pad, "shared");
  const lineA = r.resultText.split("\n").find((line) => line.includes("pl-cut00001"));
  const lineB = r.resultText.split("\n").find((line) => line.includes("pl-cut00002"));
  assert.equal(lineA, `  pl-cut00001: ${rowA.slice(0, 60)}`);
  assert.equal(lineB, `  pl-cut00002: ${rowB.slice(0, 60)}`);
});

await test("an exact id wins over a fragment shared by several rows", async () => {
  const pad = freshPad();
  seedPlan(pad, "pl-winner1", "the shared phrase in the first row");
  seedPlan(pad, "pl-winner2", "the shared phrase in the second row");
  const r = await dispatchRemove("remove_plan", pad, "pl-winner2");
  assert.equal(pad.plan.length, 1, r.resultText);
  assert.equal(pad.plan[0].id, "pl-winner1");
  assert.match(r.resultText, /\(id: pl-winner2\)$/);
});

await test("a fragment that matches nothing keeps remove_plan's existing wording", async () => {
  const pad = freshPad();
  seedPlan(pad, "pl-stays001", "a row that stays");
  const r = await dispatchRemove("remove_plan", pad, "no such fragment anywhere");
  assert.equal(r.resultText, "Plan step not found: no such fragment anywhere");
  assert.equal(pad.plan.length, 1);
});

await test("a fragment that matches nothing keeps remove_note's existing wording", async () => {
  const pad = freshPad();
  pad.notes.push({ id: "nt-stays001", text: "a note that stays", turn: 0, addedAt: 0 });
  const r = await dispatchRemove("remove_note", pad, "no such fragment anywhere");
  assert.equal(r.resultText, "Note not found: no such fragment anywhere");
  assert.equal(pad.notes.length, 1);
});

await test("a fragment that matches nothing keeps remove_constraint's existing wording", async () => {
  const pad = freshPad();
  seed(pad, "con-stays01", "a constraint that stays");
  const r = await dispatchRemove("remove_constraint", pad, "no such fragment anywhere");
  assert.equal(
    r.resultText,
    "Constraint not found: no such fragment anywhere. Use scratchpad read to list constraints.",
  );
  assert.equal(pad.constraints.length, 1);
});

await test("every remove verb resolves a unique fragment the same way", async () => {
  const marker = "carrying the fragment marker";
  const cases = [
    {
      action: "remove_plan",
      id: "pl-verb0001",
      list: (pad) => pad.plan,
      seed: (pad) => seedPlan(pad, "pl-verb0001", `plan row ${marker}`),
    },
    {
      action: "remove_note",
      id: "nt-verb0001",
      list: (pad) => pad.notes,
      seed: (pad) =>
        pad.notes.push({ id: "nt-verb0001", text: `note ${marker}`, turn: 0, addedAt: 0 }),
    },
    {
      action: "remove_decision",
      id: "dc-verb0001",
      list: (pad) => pad.decisions,
      seed: (pad) =>
        pad.decisions.push({ id: "dc-verb0001", text: `decision ${marker}`, turn: 0 }),
    },
    {
      action: "remove_hypothesis",
      id: "hp-verb0001",
      list: (pad) => pad.hypotheses,
      seed: (pad) =>
        pad.hypotheses.push({ id: "hp-verb0001", text: `hypothesis ${marker}`, turn: 0, addedAt: 0 }),
    },
    {
      action: "remove_constraint",
      id: "con-verb0001",
      list: (pad) => pad.constraints,
      seed: (pad) => seed(pad, "con-verb0001", `constraint ${marker}`),
    },
  ];
  for (const spec of cases) {
    const pad = freshPad();
    spec.seed(pad);
    const r = await dispatchRemove(spec.action, pad, "the fragment marker");
    assert.equal(
      spec.list(pad).length,
      0,
      `${spec.action}: expected removal, got: ${r.resultText}`,
    );
    assert.match(r.resultText, new RegExp(spec.id), `${spec.action}: ${r.resultText}`);
    assert.doesNotMatch(r.resultText, /Ambiguous/, `${spec.action}: a unique fragment must not refuse`);
  }
});

await test("mark_done closes the step a unique fragment names", async () => {
  const pad = freshPad();
  const row = "the long step a quoted fragment should still close";
  seedPlan(pad, "pl-done0001", row);
  const r = await ACTION_DISPATCH.mark_done(pad, {}, "", "quoted fragment should still close", "");
  console.log(`     ${r.resultText}`);
  assert.equal(pad.done.length, 1, r.resultText);
  assert.equal(pad.done[0].text, row);
  assert.match(r.resultText, /^Completed: the long step/);
});

await test("mark_done refuses an ambiguous fragment instead of closing the first match", async () => {
  const pad = freshPad();
  seedPlan(pad, "pl-done0002", "shared closing phrase in the first step");
  seedPlan(pad, "pl-done0003", "shared closing phrase in the second step");
  const r = await ACTION_DISPATCH.mark_done(pad, {}, "", "shared closing phrase", "");
  assert.equal(pad.done.length, 0, `an ambiguous fragment must close nothing, got: ${r.resultText}`);
  assert.match(r.resultText, /Ambiguous plan step reference/);
  assert.match(r.resultText, /pl-done0002/);
  assert.match(r.resultText, /pl-done0003/);
});

// ── Blank-selector boundary: mark_done's id, read's untilTurn ───────────────
// These reads live in index.ts (the tool boundary), not in the dispatch entries
// above: the tool computes `idOrText` once and hands it down, and the framework
// converts a blank untilTurn to 0 before the handler runs. Driving the
// registered tool is the only way to pin both reads.

const { default: scratchpadExtension } = await import(
  join(ROOT, "dist/extensions/memory/scratchpad/index.js")
);
const { validateToolArguments } = await import("@earendil-works/pi-ai/utils/validation");

function fakePi() {
  const tools = new Map();
  return {
    tools,
    on() {},
    registerTool(def) {
      tools.set(def.name, def);
    },
  };
}

const padPi = fakePi();
scratchpadExtension(padPi);
const padTool = padPi.tools.get("scratchpad");
assert.ok(padTool, "scratchpad tool must be registered");

let padSeq = 0;
/** A per-case cwd gives each case its own pad (the persistence slug is the cwd). */
function makePadCtx() {
  padSeq++;
  const id = `blank-pad-${padSeq}`;
  return {
    cwd: `/tmp/blank-selector-fixture-${padSeq}`,
    mode: "test",
    hasUI: false,
    sessionManager: { getSessionFile: () => `/tmp/${id}.jsonl`, getSessionId: () => id },
  };
}

/** Drive raw arguments through the framework validation, as pi-core does. */
function validatedPadArgs(raw) {
  return validateToolArguments(
    { name: padTool.name, parameters: padTool.parameters },
    { name: padTool.name, arguments: raw },
  );
}

async function runPad(ctx, raw) {
  return padTool.execute("pad-1", validatedPadArgs(raw), undefined, undefined, ctx);
}

/**
 * Advance the pad's turn. `turn`/`phase`/`mode` are read from the raw record by
 * update_session, but they are not declared schema parameters, so this setup
 * call uses the direct execute path like the pre-existing dispatch calls above.
 */
async function setPadTurn(ctx, turn) {
  return padTool.execute("pad-turn", { action: "update_session", turn }, undefined, undefined, ctx);
}

function planLines(result) {
  return result.content[0].text.split("\n").filter((l) => l.includes("(pl-"));
}

await test("mark_done with a blank id completes the plan step by its text", async () => {
  const ctx = makePadCtx();
  await setPadTurn(ctx, 5);
  const text = "the step a blank id must still close";
  const added = await runPad(ctx, { action: "add_plan", text });
  assert.match(added.content[0].text, /Step added/);
  const marked = await runPad(ctx, { action: "mark_done", id: "", text });
  assert.match(marked.content[0].text, new RegExp(`^Completed: ${text}`));
  const lines = planLines(await runPad(ctx, { action: "read" }));
  assert.equal(lines.length, 1, `expected one plan line, got: ${lines.join(" | ")}`);
  assert.match(lines[0], /\[ok\]/, `plan step must be closed, got: ${lines[0]}`);
});

await test("mark_done control: a real id still completes its plan step", async () => {
  const ctx = makePadCtx();
  await setPadTurn(ctx, 3);
  const added = await runPad(ctx, { action: "add_plan", text: "the step a real id closes" });
  const id = added.content[0].text.match(/\(id: (pl-[^)]+)\)/)?.[1];
  assert.ok(id, `no plan id in: ${added.content[0].text}`);
  await runPad(ctx, { action: "mark_done", id });
  const lines = planLines(await runPad(ctx, { action: "read" }));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\[ok\]/);
});

await test("mark_done with a blank id and an unmatched text refuses by name", async () => {
  const ctx = makePadCtx();
  await runPad(ctx, { action: "add_plan", text: "a step that is never matched" });
  const result = await runPad(ctx, { action: "mark_done", id: "", text: "no such step" });
  assert.match(result.content[0].text, /Plan step not found: no such step/);
});

await test("mark_done with both selectors blank keeps the refusal by name", async () => {
  const ctx = makePadCtx();
  const result = await runPad(ctx, { action: "mark_done", id: "", text: "" });
  assert.match(result.content[0].text, /mark_done requires an 'id'.*or 'text'/);
});

await test("read with a blank untilTurn (converted 0) applies no turn filter", async () => {
  const ctx = makePadCtx();
  await setPadTurn(ctx, 4);
  await runPad(ctx, { action: "add_plan", text: "turn-four step" });
  await runPad(ctx, { action: "add_note", text: "turn-four note" });
  const args = validatedPadArgs({
    action: "read",
    filter: { sinceTurn: "", untilTurn: "", limit: "" },
  });
  assert.equal(args.filter.untilTurn, 0, "the framework converts the blank untilTurn to 0");
  const result = await padTool.execute("pad-2", args, undefined, undefined, ctx);
  const text = result.content[0].text;
  assert.match(text, /turn-four step/, `the pad must still show the step, got:\n${text}`);
  assert.match(text, /turn-four note/);
});

await test("read control: a real untilTurn still filters later items", async () => {
  const ctx = makePadCtx();
  await setPadTurn(ctx, 4);
  await runPad(ctx, { action: "add_note", text: "turn-four note" });
  const result = await runPad(ctx, { action: "read", filter: { untilTurn: 2 } });
  assert.doesNotMatch(result.content[0].text, /turn-four note/);
});

await test("remove_plan through the registered tool takes a quoted fragment", async () => {
  const ctx = makePadCtx();
  const added = await runPad(ctx, {
    action: "add_plan",
    text: "wire the resolver into every remove verb",
  });
  assert.match(added.content[0].text, /Step added/);
  const removed = await runPad(ctx, { action: "remove_plan", id: "into every remove verb" });
  console.log(`     ${removed.content[0].text}`);
  assert.match(removed.content[0].text, /^Plan step removed: wire the resolver/);
  const lines = planLines(await runPad(ctx, { action: "read" }));
  assert.equal(lines.length, 0, `the plan must be empty after the fragment removal, got: ${lines}`);
});

console.log(`\n# tests ${passed + failed}\n# pass ${passed}\n# fail ${failed}`);
process.exit(failed === 0 ? 0 : 1);
