#!/usr/bin/env node
/**
 * design-skill-rules.mjs — the design-skill regrowth guard, with controls.
 *
 * The three design skills are dense runnable guides, not textbooks. The scan in
 * content-rules.mjs enforces a body-line budget per skill, at least one fenced
 * code/template block, and a runnable design_audit command reference. These
 * cases prove each rule fires on its own failure and admits a valid guide.
 *
 * Run: node test/design-skill-rules.mjs
 */
import { strict as assert } from "node:assert";
import { designSkillProblems } from "./content-rules.mjs";

const front = "---\nname: visual-creator\n---\n";
const validBody = [
  "# Fixture",
  "",
  "```",
  'design_audit(target: "<url>")',
  "```",
  "",
].join("\n");

const problems = (name, text) => designSkillProblems(name, text, "fixture.md");

// Control: a short guide with a fence and the command passes.
assert.deepEqual(problems("visual-creator", front + validBody), []);

// Budget: a body over the visual-creator cap is refused by line count.
const overBudget = front + validBody + "line\n".repeat(261);
assert.equal(problems("visual-creator", overBudget).length, 1);
assert.match(problems("visual-creator", overBudget)[0], /budget is 260/);

// Fence: prose alone is refused.
const noFence = front + '# Fixture\n\ndesign_audit(target: "<url>")\n';
assert.ok(
  problems("visual-creator", noFence).some((p) => p.includes("fenced code")),
);

// Command: a fence without the runnable call is refused.
const noCommand = front + "# Fixture\n\n```\nplain text\n```\n";
assert.ok(
  problems("visual-creator", noCommand).some((p) => p.includes("design_audit")),
);

// Scope: a non-design skill body is not governed by these budgets.
assert.deepEqual(problems("paper-writer", front + overBudget), []);

console.log(
  "design-skill-rules: clean (5 case(s): valid guide passes, budget/fence/command refused, non-design exempt)",
);
