/**
 * Identity-core and tool-row cases for the prompt-builder composition: the
 * ratified core verbatim with dissolved texts gone, the token-delta edits,
 * the owned-only tool rows and the pinned-builtin rows that beat pi's
 * self-registered promptGuidelines.
 */
import { it } from "node:test";
import assert from "node:assert/strict";

import {
  ALL_TOOLS,
  EPISTEMIC_STANCE,
  EXTERNAL_TOOL_GUIDELINES,
  FAKE_PROJECT_DOCS,
  PI_BUILTIN_PROMPT_GUIDELINES,
  PINNED_BUILTIN_NAMES,
  TOOL_GUIDELINES,
  assemblePrompt,
  countLines,
  reconstructMemorySection,
  resolveOwnedToolLine,
  resolveToolLine,
} from "./harness.mjs";

export function registerIdentityCoreCases() {
  it("identity-core + token-delta: ratified core verbatim, dissolved texts stay gone, owned-only tool rows", async () => {
    const output = await assemblePrompt({ toolNames: ALL_TOOLS, projectDocs: FAKE_PROJECT_DOCS });
    // The ratified 3-sentence core renders byte-exact (no paraphrase drift).
    assert.ok(output.includes(EPISTEMIC_STANCE), "the ratified identity-core must render verbatim");
    // Every sentence the core dissolved must stay gone (compression =
    // subtraction — none survives beside the core).
    const dissolved = [
      "Truth-seeking over agreeableness",
      "State what you believe is correct even if it contradicts the user",
      "If uncertain, say so.",
      "Calibrate your confidence",
      "is accuracy awareness, not weakness",
      "Say \"I don't know\" when the evidence isn't there.",
      "is always more authoritative than what your weights remember",
      // Intro self-description (dissolved with the core).
      "an honest self-aware agent with a metacognitive suite",
    ];
    for (const s of dissolved) {
      assert.ok(!output.includes(s), `dissolved proclamation must stay gone: "${s}"`);
    }
    // The core's own load-bearing clauses render.
    assert.ok(
      output.includes("say what it asserts, what must be true for it to hold"),
      "claim-gate procedure (S1) must render",
    );
    assert.ok(
      output.includes("claims about your own running state too"),
      "self-state gate (S2) must render",
    );
    assert.ok(
      output.includes('say "I don\'t know" or go get it'),
      "knowledge-boundary fallback (S3) must render",
    );

    // Token-delta edits: reworded directives render, originals stay gone.
    assert.ok(
      output.includes("Verify before finalize: every done item carries evidence"),
      "evidence-carrying done items must render",
    );
    // Completion stance: the deliverable is the working thing, and a gap the
    // agent can close is work rather than a finding to report.
    assert.ok(
      output.includes("You finish what you start. The deliverable is the working thing"),
      "completion stance must render",
    );
    assert.ok(
      output.includes("a gap you can close is work, not a finding"),
      "a closable gap is work, not a finding",
    );
    assert.ok(
      output.includes("you report when the work is done, not when the window closes"),
      "a long window is for finishing",
    );
    // Result-schema addition: the worker's final-message contract lists the
    // seven fields literally, so the assembled prompt must carry them.
    assert.ok(
      output.includes(
        "your final chat message ends with a fenced JSON result block carrying exactly these seven fields: worker, spec, status, output_file, artifacts, gate_evidence, claims",
      ),
      "worker result-schema contract must render",
    );
    assert.ok(!output.includes("verification triple"), "old loop tail must stay cut");
    assert.ok(
      output.includes("Close the loop: observe, evaluate, adapt, persist."),
      "compressed loop must render",
    );
    assert.ok(
      !output.includes("close the loop: observe what happened"),
      "verbose loop sentence must stay cut",
    );
    assert.ok(
      !output.includes("If a sentence tells a story"),
      "duplicate communication sentence must stay cut",
    );
    assert.ok(
      !output.includes("Prefer clear, direct responses"),
      "generic clarity line must stay cut",
    );
    assert.ok(
      output.includes("Other custom tools may exist depending on the project."),
      "tools footer must render (reworded)",
    );
    assert.ok(
      !output.includes("In addition to the tools above"),
      "old tools footer must stay gone",
    );
    assert.ok(
      output.includes("Read the project docs in full before editing the areas they cover"),
      "project-docs directive must render (reworded)",
    );
    assert.ok(
      !output.includes("Read the project documentation files below"),
      "old project-docs directive must stay gone",
    );
    const memoryBlock = await reconstructMemorySection({});
    assert.ok(
      memoryBlock.includes("Memory stores — read or query on demand:"),
      "memory directive must render (reworded)",
    );
    assert.ok(
      !memoryBlock.includes("use `memory` to recall before non-trivial work"),
      "old memory directive must stay gone",
    );
    // Pointer-line shape: one `- <store> at <path>` line per store, all three files.
    assert.ok(/^- episodes at .+$/m.test(memoryBlock), "episodes pointer renders");
    assert.ok(/^- semantic at .+$/m.test(memoryBlock), "semantic pointer renders");
    assert.ok(/^- heuristics at .+$/m.test(memoryBlock), "heuristics pointer renders");
    assert.ok(
      output.includes("Pi is a minimal harness — you extend it, not configure it."),
      "intro tail (reworded) must render",
    );
    assert.ok(!output.includes("you are built to extend it"), "old intro tail must stay gone");
    assert.ok(
      output.includes("You are Braid. You work across software"),
      "intro (reworded) must render",
    );

    // Owned-only tool rows: the description-firstSentence fallback is no
    // longer a render source. context_* strategy stays in its single home.
    assert.equal(
      resolveOwnedToolLine("browser_navigate", undefined),
      undefined,
      "description-only tools render no row",
    );
    assert.equal(
      resolveOwnedToolLine("context_inspect", undefined),
      undefined,
      "context_* strategy stays outside the tools section",
    );
    assert.equal(resolveOwnedToolLine("read", undefined), TOOL_GUIDELINES.read);
    assert.equal(
      resolveOwnedToolLine("herdr_agent", undefined),
      EXTERNAL_TOOL_GUIDELINES.herdr_agent,
      "external-map rows still render",
    );
    assert.equal(
      resolveOwnedToolLine("verify", ["when: owner-declared strategy"]),
      "when: owner-declared strategy",
      "promptGuidelines still win for non-pinned tools",
    );
    assert.equal(
      resolveOwnedToolLine("edit", ["when: owner-declared strategy"]),
      TOOL_GUIDELINES.edit,
      "the pinned-builtin override wins for edit",
    );
    // resolveToolLine keeps the description fallback for other callers.
    assert.equal(
      resolveToolLine(
        "context_compress",
        "Free up context space; prefer archive over compact.",
        undefined,
      ),
      "Free up context space; prefer archive over compact.",
      "resolveToolLine fallback unchanged for its remaining callers",
    );
  });

  it("pinned builtins: braid's curated rows win over pi's self-registered promptGuidelines", async () => {
    // Resolver level: the owner's line is present and must lose for these
    // five names (pre-fix it wins — this is the RED assertion).
    for (const name of PINNED_BUILTIN_NAMES) {
      assert.equal(
        resolveOwnedToolLine(name, PI_BUILTIN_PROMPT_GUIDELINES[name]),
        TOOL_GUIDELINES[name],
        `\`${name}\` must render braid's curated row, not pi's promptGuidelines[0]`,
      );
    }
    // Render level: a synthetic tool set carrying pi's promptGuidelines must
    // still render braid's rows.
    const output = await assemblePrompt({
      toolNames: ALL_TOOLS,
      toolGuidelines: PI_BUILTIN_PROMPT_GUIDELINES,
    });
    for (const name of PINNED_BUILTIN_NAMES) {
      const needle = `- ${name}: ${TOOL_GUIDELINES[name]}`;
      const n = countLines(output, needle);
      assert.equal(n, 1, `braid's \`${name}\` row must render exactly once (found ${n})`);
    }
    // And the owners' thinner lines must not appear anywhere.
    for (const name of PINNED_BUILTIN_NAMES) {
      const piLine = `- ${name}: ${PI_BUILTIN_PROMPT_GUIDELINES[name][0]}`;
      assert.equal(countLines(output, piLine), 0, `pi's \`${name}\` line must not render`);
    }
  });
}
