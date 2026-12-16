/**
 * Render-contract cases for the prompt-builder composition: determinism, the
 * exactly-once scans over tool one-liners, pipelines, the skills-loading
 * directive and guidance, the context-cadence stance, discovery guards, the
 * project-docs pointer and the no-empty-sections assembly integrity checks.
 */
import { it } from "node:test";
import assert from "node:assert/strict";

import {
  ALL_TOOLS,
  CONTEXT_CADENCE_LINE,
  DISCOVERY_ORIENTATION_NEEDLE,
  DISCOVERY_UNCONDITIONAL,
  DOC_TOOLS,
  FAKE_PROJECT_DOCS,
  SKILL_NAMES,
  SKILL_ROWS,
  TOOL_GUIDELINES,
  TOOL_PIPELINES,
  assemblePrompt,
  countLines,
  mechanicalTriggerExamples,
  skillsLoadingText,
  toolPipelineLines,
} from "./harness.mjs";

export function registerRenderContractCases() {
  it("determinism: identical fixed inputs produce byte-identical output", async () => {
    const inputs = { toolNames: ALL_TOOLS, projectDocs: FAKE_PROJECT_DOCS };
    const [a, b] = await Promise.all([assemblePrompt(inputs), assemblePrompt(inputs)]);
    assert.equal(a, b, "two assemblies of the same fixed inputs must be byte-identical");
    assert.ok(a.trim().length > 0, "assembled prompt must not be empty");
    // Assembled-size report: the fixed-input assembly is the deterministic
    // measurement surface for prompt-cost deltas (no ceiling — size is not
    // a contract; the number is printed so waves can diff it).
    console.log(`[prompt-budget] assembled prompt: ${a.length} chars`);
    // The fixed set is closed under pipeline guards — every pipeline renders.
    for (const p of Object.values(TOOL_PIPELINES)) {
      for (const g of p.guard) {
        assert.ok(
          ALL_TOOLS.includes(g),
          `pipeline "${p.label}" guards "${g}" which is missing from the fixed set`,
        );
      }
    }
  });

  it("exactly-once: every documented tool one-liner appears exactly once (round-20 de-dup contract)", async () => {
    const output = await assemblePrompt({ toolNames: ALL_TOOLS });
    assert.ok(
      DOC_TOOLS.length >= 25,
      `documented tool set shrank unexpectedly: ${DOC_TOOLS.length}`,
    );
    assert.equal(new Set(DOC_TOOLS).size, DOC_TOOLS.length, "TOOL_GUIDELINES keys must be unique");
    for (const name of DOC_TOOLS) {
      const needle = `- ${name}: ${TOOL_GUIDELINES[name]}`;
      const n = countLines(output, needle);
      assert.equal(n, 1, `tool one-liner for "${name}" must appear exactly once (found ${n})`);
    }
  });

  it("exactly-once: every tool-pipeline line appears exactly once", async () => {
    const output = await assemblePrompt({ toolNames: ALL_TOOLS });
    const flattened = toolPipelineLines(ALL_TOOLS);
    //: 2 domains (implementation merged into the understand-before-act
    // framing; verification dropped as a restatement of its tools' rows),
    // 3 lines total.
    assert.equal(flattened.length, 3, "pipelines render exactly the 2-domain, 3-line set");
    for (const line of flattened) {
      const n = countLines(output, line);
      assert.equal(n, 1, `pipeline line must appear exactly once: "${line}"`);
    }
  });

  it("exactly-once: skills-loading directive and a guidance line each appear once", async () => {
    const output = await assemblePrompt({ toolNames: ALL_TOOLS });
    // Skills-loading is a multi-line section — count as a whole block. The
    // text is the builder's output over the same fixed inputs the assembly
    // consumed (byte-identical by construction).
    const sectionText = skillsLoadingText(ALL_TOOLS, SKILL_ROWS).trim();
    const ndl = output.split(sectionText).length - 1;
    assert.equal(ndl, 1, "skills-loading directive must appear exactly once");
    // Strategy contract: pointer rule, mid-task re-list trigger,
    // never-act-from-memory, and the when-not test all travel together.
    assert.ok(
      output.includes("Pointer rule: the catalog one-liner is metadata, not content"),
      "pointer rule must render",
    );
    assert.ok(
      !output.includes("call list_skills again"),
      "the re-list trigger is superseded: the whole catalog is in the prompt",
    );
    assert.ok(
      output.includes("never act from memory of a skill's contents"),
      "re-read rule must render (compressed form)",
    );
    assert.ok(
      output.includes("If the body itself is already in this prompt you have read it"),
      "the body condition must render: a summary is not the body",
    );
    assert.ok(
      output.includes("Mechanical trigger, no judgment call"),
      "the mechanical form of the trigger must render with the judgment form",
    );
    // Derived examples: the trigger renders exactly the pairs computed from
    // the fixed inputs, and each rendered pair names only real inputs.
    const expectedExamples = mechanicalTriggerExamples(ALL_TOOLS, SKILL_NAMES);
    assert.ok(
      expectedExamples.length > 0,
      "the fixed tool+skill inputs must compute at least one real pair",
    );
    assert.ok(
      sectionText.includes(`(${expectedExamples.join(", ")})`),
      "the trigger must render exactly the computed examples",
    );
    for (const m of sectionText.matchAll(/`([a-z0-9_]+)` → ([^\s),]+)/g)) {
      assert.ok(
        ALL_TOOLS.includes(m[1]),
        `trigger example names a tool outside the inputs: ${m[1]}`,
      );
      assert.ok(
        SKILL_NAMES.some((s) =>
          s.split("-").some((t) => t.toLowerCase() === m[2].toLowerCase()),
        ),
        `trigger example names a token outside the skill catalog: ${m[2]}`,
      );
    }
    assert.ok(
      !sectionText.includes("memory_store") && !sectionText.includes("session_health"),
      "stale hardcoded examples must stay gone (no memory/session skill exists)",
    );
    assert.ok(
      !output.includes("continue with offset until the file is complete"),
      "offset clause removed (dedup: read guideline owns it)",
    );
    // Relocation guard: the directive renders only with read + list_skills —
    // the guard travels with the text to its new home.
    const withoutListSkills = await assemblePrompt({
      toolNames: ALL_TOOLS.filter((t) => t !== "list_skills"),
    });
    assert.ok(
      !withoutListSkills.includes(sectionText),
      "skills-loading must be absent without list_skills (relocation guard)",
    );
    // Representative cross-tool guidance from the guidelines section.
    const guidance =
      "Prefer grep/find/ls tools over bash for file exploration (faster, respects .gitignore)";
    const ng = countLines(output, guidance);
    assert.equal(ng, 1, "guidance line must appear exactly once");
  });

  it("context-cadence guidance renders the generic stance (no threshold literals)", async () => {
    const output = await assemblePrompt({ toolNames: ALL_TOOLS });
    // The stance line renders verbatim (mirrors index.ts, H-1).
    const line = output.split("\n").find((l) => l.startsWith("Context is finite:"));
    assert.ok(line, "context-cadence stance line must render");
    assert.equal(line, CONTEXT_CADENCE_LINE, "stance line must match the pinned production string");
    // H-1 desync guard: no threshold literals in the cadence line (the
    // extension ladder in context-thresholds.ts is the single source of truth).
    assert.ok(
      !line.includes("50k") && !line.includes("100k"),
      "cadence line must not carry threshold literals",
    );
    assert.ok(!output.includes("Free space:"), "old token-cadence line must be gone");
    assert.ok(
      !output.includes("archive when > 50%"),
      "percent-based cadence advice must stay gone",
    );
  });

  it("discovery honors guards: the stance renders, the orientation line stays gone", async () => {
    const full = await assemblePrompt({ toolNames: ALL_TOOLS });
    assert.ok(
      full.includes(DISCOVERY_UNCONDITIONAL),
      "unconditional discovery stance must always render",
    );
    assert.ok(
      !full.includes(DISCOVERY_ORIENTATION_NEEDLE),
      "orientation recipe must stay dropped (system_info tool description covers it)",
    );
  });

  it("project-docs pointer renders only when project-docs context is supplied", async () => {
    const withDocs = await assemblePrompt({ toolNames: ALL_TOOLS, projectDocs: FAKE_PROJECT_DOCS });
    assert.ok(
      withDocs.includes("- AGENTS.md at /virtual/proj/AGENTS.md"),
      "pointer line must render when project-docs context is supplied",
    );
    assert.ok(
      withDocs.includes("Read the project docs in full before editing the areas they cover"),
      "project-docs directive must render when context is supplied",
    );

    const withoutDocs = await assemblePrompt({ toolNames: ALL_TOOLS, projectDocs: [] });
    assert.ok(
      !withoutDocs.includes("- AGENTS.md at /virtual/proj/AGENTS.md"),
      "pointer line must be absent without project-docs context",
    );
    assert.ok(
      !withoutDocs.includes("Read the project docs in full before editing the areas they cover"),
      "project-docs directive must be absent without project-docs context",
    );
  });

  it("no empty sections + assembly integrity: real sections joined, not a degenerate string", async () => {
    const output = await assemblePrompt({ toolNames: ALL_TOOLS, projectDocs: FAKE_PROJECT_DOCS });
    // Assembly integrity (e): identity stance + one tool one-liner + skills-loading.
    assert.ok(
      output.includes("You are Braid. You work across software"),
      "identity stance must be present",
    );
    assert.ok(output.includes("- read: "), "at least one tool one-liner must be present");
    assert.ok(
      output.includes("This catalog is every installed skill"),
      "the skills floor must be present",
    );
    assert.ok(
      output.includes("read the WHOLE SKILL.md before acting in that domain"),
      "the floor must carry the read obligation",
    );
    assert.ok(
      output.includes(`- ${SKILL_ROWS[0].name}: ${SKILL_ROWS[0].description}`),
      "the floor must render a row per skill",
    );
    assert.ok(output.includes("Available tools:"), "tools section header must be present");
    // The standalone resources section stays deleted. The only resource
    // counts ride the compact instance line, which answers a different
    // question (did the stores load at all).
    const resourceLines = output.split("\n").filter((l) => l.includes("Resources:"));
    assert.equal(resourceLines.length, 1, "only the instance line may carry resource counts");
    assert.ok(
      resourceLines[0].startsWith("Agent: Braid vTEST"),
      "resource counts must ride the compact instance line, not their own section",
    );
    assert.ok(
      output.includes("Other custom tools may exist depending on the project."),
      "tools section tail must be present",
    );
    // No empty sections (d): composeSections drops whitespace-only sections, so
    // every landmark above proves its section contributed real text.
    assert.ok(
      !/(?:\n\n){2,}/.test(output),
      "no two consecutive blank-line joins (no empty section in the middle)",
    );
    // Soft assembly floor (the ONLY numeric bound — proves assembly, never a
    // ceiling on bloat). Size is not a contract.
    assert.ok(output.length > 1000, "assembled prompt is a real multi-section prompt");
  });
}
