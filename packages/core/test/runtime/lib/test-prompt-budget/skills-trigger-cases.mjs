/**
 * Pure-derivation cases for the skills-loading mechanical trigger: the
 * computed tool-family examples, the unmatched family, deterministic order
 * across input permutations and the empty-catalog floor.
 */
import { it } from "node:test";
import assert from "node:assert/strict";

import {
  SKILLS_POINTER_RULE,
  SYNTHETIC_PACK,
  mechanicalTriggerExamples,
  skillsCatalogRule,
  skillsLoadingText,
} from "./harness.mjs";

export function registerSkillsTriggerCases() {
  it("synthetic tools+skills produce the expected examples, sorted by family token", () => {
    assert.deepEqual(
      mechanicalTriggerExamples(
        ["herdr_layout", "document_parse", "memory_store"],
        ["pane-topology", "parse-document", "placement-discipline"],
      ),
      ["`document_parse` → document"],
    );
    // The pair is a name match, not a topic match. The pane skill keeps the
    // model's vocabulary (`pane`, `topology`) and drops the product token, so
    // the herdr family derives no example from it: the pointer that reaches a
    // model holding the tools is the tool description ("Deep procedures:
    // pane-topology skill."), pinned in test-tool-description-trim.mjs. This
    // assertion keeps the loss of the derived example visible, instead of
    // letting a fixture that keeps a product-named skill paper over it.
    assert.deepEqual(
      mechanicalTriggerExamples(["herdr_layout"], ["pane-topology", "parse-document"]),
      [],
      "a skill named for the model derives no example for the product's tool family",
    );
    // The arrow target keeps the skill's own casing (case-insensitive match).
    assert.deepEqual(mechanicalTriggerExamples(["x_ray"], ["X-Ray-Viewer"]), ["`x_ray` → X"]);
    assert.ok(
      skillsLoadingText(["document_parse"], [
        { name: "parse-document", description: "", filePath: "/catalog/parse-document/SKILL.md" },
      ]).includes(
        "(`document_parse` → document) → read that SKILL.md before the first call in the family.",
      ),
      "the trigger renders the computed pair inline",
    );
  });

  it("an unmatched family yields no example and no parenthetical", () => {
    assert.deepEqual(
      mechanicalTriggerExamples(["memory_store", "session_health"], ["pane-topology"]),
      [],
      "no skill token matches the memory/session families",
    );
    const trigger = skillsLoadingText(["memory_store", "session_health"], [
      { name: "pane-topology", description: "", filePath: "/catalog/pane-topology/SKILL.md" },
    ])
      .split("\n")
      .find((l) => l.startsWith("Mechanical trigger"));
    assert.equal(
      trigger,
      "Mechanical trigger, no judgment call: about to use a tool family whose word appears in a skill's name → read that SKILL.md before the first call in the family.",
      "no parenthetical when no pair computes",
    );
  });

  it("multiple matches render deterministically across input permutations", () => {
    // Generic family names: the derivation is a pure function of the two name
    // lists, and the live catalog carries one pair, so ordering across several
    // families is pinned here rather than on names the product owns.
    const tools = ["widget_open", "widget_read", "gadget_x", "document_parse"];
    const skills = ["widget-map", "gadget-guide", "parse-document"];
    const expected = [
      "`document_parse` → document",
      "`gadget_x` → gadget",
      "`widget_open` → widget",
    ];
    assert.deepEqual(mechanicalTriggerExamples(tools, skills), expected);
    assert.deepEqual(
      mechanicalTriggerExamples([...tools].reverse(), [...skills].reverse()),
      expected,
      "input order must not change the rendered text",
    );
    assert.deepEqual(
      mechanicalTriggerExamples([...tools].sort().reverse(), [...skills].sort().reverse()),
      expected,
    );
  });

  it("an empty catalog renders no section", () => {
    // The floor is a catalog: with nothing installed there is no section to
    // render, rather than a section claiming to list every skill and listing
    // none. A catalog that installs no tool-family-named skill still renders
    // the trigger without a parenthetical (the case above).
    assert.equal(skillsLoadingText(["memory_store"], []), "", "no catalog, no floor");
    const text = skillsLoadingText(["memory_store"], [
      { name: "pane-topology", description: "", filePath: "/catalog/pane-topology/SKILL.md" },
    ]);
    // Paragraphs 1 and 2 stay byte-stable (the pinned strategy text).
    assert.ok(text.startsWith(skillsCatalogRule(SYNTHETIC_PACK)), "catalog rule renders first");
    assert.ok(text.includes(`\n\n${SKILLS_POINTER_RULE}\n\n`), "pointer rule renders second");
  });
}
