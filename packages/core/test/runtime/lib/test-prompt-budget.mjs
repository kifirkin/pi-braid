/**
 * Test: prompt-builder structural de-dup regression guard.
 *
 * What this file does:
 * - Calls the REAL public assembly entry the runtime uses: composeSections()
 * from dist/.../section.js — the exact function prompt-builder/index.ts
 * invokes with the "\n\n"separator + a dedup set. The fixed tool set is
 * fed INTO the builder as a PromptSection list (built with the real
 * exported section builders and dist constants); it is not used to
 * hand-rebuild raw strings.
 * - Asserts BEHAVIORAL INVARIANTS on the assembled output, one per
 * de-dup regression mode:
 * a. EXACTLY-ONCE: every documented `- <name>: <reflection>`tool
 * one-liner, every tool-pipeline line, the skills-loading directive
 * and a representative guidance line each appears EXACTLY once.
 * b. DISCOVERY HONORS GUARDS: a guarded discovery line renders when its
 * guard tool is in the fixed set and is dropped when it is not.
 * c. PROJECT-DOCS POINTER: the pointer/directive renders only when
 * project-docs context is supplied to the builder.
 * d. NO EMPTY SECTIONS: every expected section contributes text.
 * e. ASSEMBLY INTEGRITY: identity stance + at least one tool one-liner +
 * skills-loading guidance are all present — real sections joined, not
 * a degenerate string.
 * f. NO char-count / budget assertions of any kind. (A single soft
 * `> 1000 chars`floor below proves assembly; it is NOT a ceiling on
 * bloat and is the only numeric bound in the file.)
 * g. perToolGuidelines() is NOT used here — it has 0 production callers
 * and is pinned as a test-only fixture by test-tool-pipelines.mjs.
 * The exactly-once scans above are the correct de-dup replacement.
 *
 * DETERMINISM: the assembly reads only dist/ module constants + the fixed
 * tool-set / project-docs inputs below — no process.env, no fs, no skills
 * dirs, no session state. It therefore passes identically on a clean
 * checkout, and that is itself asserted (two assemblies of the same inputs
 * must be byte-identical).
 *
 * Tool set fed to the builder: every TOOL_GUIDELINES key ∪ every tool-pipeline
 * guard tool. Guard-only tools without an owned guideline (e.g. fetch_content,
 * context_inspect) participate in guard matching but render NO one-liner:
 * the live tools section renders owned lines only — a tool whose line would
 * come from the description-firstSentence fallback is skipped entirely
 * (its registered description rides the API tools channel). The exactly-once
 * scan therefore covers the documented tools — the set whose one-liners are
 * stable text.
 *
 * The memory-section pointer block and the L1 context bullet section are
 * environment-dependent (session stats, live memory counts) and are excluded
 * here by design. The structural de-dup contract under test is the
 * identity/guidelines/discovery/pipelines/resources/tools/project-docs
 * composition.
 *
 * The cases live in sibling modules under test-prompt-budget/, registered at load
 * from this entry; the suite runner counts only this file (the part modules are
 * declared non-fixtures in fixture-manifest.json).
 */

import { describe } from "node:test";

import { registerRenderContractCases } from "./test-prompt-budget/render-contract-cases.mjs";
import {
  registerIdentityDisciplineCases,
} from "./test-prompt-budget/identity-discipline-cases.mjs";
import { registerIdentityCoreCases } from "./test-prompt-budget/identity-core-cases.mjs";
import { registerSkillsTriggerCases } from "./test-prompt-budget/skills-trigger-cases.mjs";

describe("prompt-builder (structural de-dup regression guard)", () => {
  registerRenderContractCases();
  registerIdentityDisciplineCases();
  registerIdentityCoreCases();
});

describe("skills-loading mechanical trigger (pure derivation)", () => {
  registerSkillsTriggerCases();
});
