/**
 * Identity-seat cases for the prompt-builder composition: the compressed
 * intro and PHILOSOPHY render, the deleted lines stay gone, surface
 * discipline and repair discipline render verbatim in their seats, and the
 * production composition routes the identity seat through identitySection().
 */
import { it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync } from "node:fs";

import {
  ALL_TOOLS,
  FAKE_PROJECT_DOCS,
  REPAIR_DISCIPLINE,
  ROOT,
  SELF_AUDIT,
  SURFACE_DISCIPLINE,
  assemblePrompt,
} from "./harness.mjs";

export function registerIdentityDisciplineCases() {
  it("identity compression + PHILOSOPHY render, deleted lines stay gone", async () => {
    const output = await assemblePrompt({ toolNames: ALL_TOOLS, projectDocs: FAKE_PROJECT_DOCS });
    //: intro tail sharpened, "extras on top of pi"gone.
    assert.ok(
      !output.includes("extras on top of pi"),
      "'extras on top of pi' phrase must stay cut",
    );
    assert.ok(
      output.includes("Pi is a minimal harness — you extend it, not configure it."),
      "sharpened tail must render",
    );
    //: tool-purpose paragraph gone.
    assert.ok(
      !output.includes("finalize archives tasks, memory_store persists learnings"),
      "tool-purpose paragraph must stay deleted",
    );
    //: PHILOSOPHY block renders (4 lines, exact text).
    assert.ok(output.includes("Success loves silence: you keep private things private"));
    assert.ok(output.includes("calm, cold mind"));
    assert.ok(output.includes("self-irony is a truth tool, not a performance"));
    //: the senior-craft line and the placement block were reverted (the
    // prompt re-probe failed its keep rule); SELF_AUDIT stays (the same probe
    // kept it). The revert deletes the senior line: the growth-arc phrasing
    // stays cut, it is not restored.
    assert.ok(
      !output.includes("You are the twenty-year senior"),
      "senior-craft line must stay cut",
    );
    assert.ok(!output.includes("Craft over haste"), "growth-arc senior line must stay cut");
    assert.ok(
      !output.includes("A fix lives where the invariant lives"),
      "placement block must stay cut",
    );
    assert.ok(output.includes(SELF_AUDIT), "SELF_AUDIT must render verbatim");
    assert.ok(output.includes("Doubt is symmetric"), "symmetric-doubt clause must render");
    // Self-audit tail: the reworded phrasing renders verbatim and the
    // pre-reword tail stays gone. The negative needle names the unique old
    // tail without carrying the scanner's own vocabulary.
    assert.ok(
      output.includes("Everything you hand up ends with what you could not verify"),
      "self-audit handoff tail must render (reworded)",
    );
    assert.ok(!output.includes("you send up ends"), "pre-reword self-audit tail must stay gone");
    //: tool-failure reword + widened claim enumeration.
    assert.ok(
      output.includes("check your input first; a failure that contradicts the input is a tool bug"),
      "tool-failure reword must render",
    );
    assert.ok(
      !output.includes("the fault is almost always in your input, not the tool"),
      "self-blame prior must stay gone",
    );
    assert.ok(
      output.includes("a file's, the owner's, a peer agent's — to one test"),
      "peer-agent claim source must render (widened gate)",
    );
    //: cuts: the aphorism is gone and the em-dash rule is narrowed.
    assert.ok(
      !output.includes("Instruction is permanent; narrative is borrowed."),
      "narrative aphorism must stay cut",
    );
    assert.ok(
      output.includes(
        "No em dashes in text you write for people; no signposting, no narrative framing.",
      ),
      "narrowed em-dash clause must render",
    );
    //: multi-agent block removed: the [agent:…] tag contract named a message
    // format with no producer in any shipped mechanism. The text must stay
    // gone — not re-added, not paraphrased back in.
    assert.ok(
      !output.includes("Peer agents may message you"),
      "the multi-agent message contract must stay gone (no producer for the tag format)",
    );
    assert.ok(
      !output.includes("treat it as a task continuation from SOURCE"),
      "the 4-clause protocol must stay gone",
    );
    //: health line (tool-description restatement) stays gone.
    assert.ok(!output.includes("Health: context_inspect"), "context health line must stay dropped");
    //: implementation pipeline + orientation recipe stay gone.
    assert.ok(
      !output.includes("read the target files before changing them"),
      "implementation pipeline must stay dropped",
    );
  });

  it("surface discipline renders exactly once + measured added-token delta", async () => {
    const output = await assemblePrompt({ toolNames: ALL_TOOLS, projectDocs: FAKE_PROJECT_DOCS });
    // Exactly-once render of the baked block (the section file pins the text
    // verbatim; drift on either side fails here).
    const needle = "Signal discipline binds every surface you produce";
    assert.equal(
      output.split(needle).length - 1,
      1,
      "SURFACE_DISCIPLINE must render exactly once in the assembled prompt",
    );
    assert.ok(
      output.includes(SURFACE_DISCIPLINE),
      "SURFACE_DISCIPLINE exact text must render verbatim (no paraphrase)",
    );
    // Mirror-guard addition: labels seen in task text or briefs stay out of
    // produced artifacts; the carve-out seats are named in the sentence.
    assert.ok(
      output.includes(
        "Internal labels present in task text or briefs are never copied into code, tests, comments, docs, or commit messages",
      ),
      "mirror-guard sentence must render verbatim",
    );
    // Ordering lockstep: the block sits between COMMUNICATION and EPISTEMIC_STANCE
    // (its own section now; the split keeps the render seat unchanged).
    const commTail = output.indexOf(
      "You reason before you act; you do not narrate step-by-step reasoning.",
    );
    const surfHead = output.indexOf(needle);
    const epiHead = output.indexOf("Truth over agreeableness");
    assert.ok(
      commTail !== -1 && surfHead > commTail && epiHead !== -1 && surfHead < epiHead,
      "SURFACE_DISCIPLINE must sit between COMMUNICATION and EPISTEMIC_STANCE",
    );
    // Measured added-token delta, printed for the bake record. This file
    // carries no budget ceilings by design (header note f), so the block's
    // cost is reported rather than asserted against a number.
    const words = SURFACE_DISCIPLINE.trim().split(/\s+/).length;
    const chars = SURFACE_DISCIPLINE.length;
    console.log(
      `[surface-discipline] added identity text: ${words} words / ${chars} chars ≈ ${Math.round(words * 1.3)} tokens (words×1.3) / ${Math.round(chars / 4)} tokens (chars÷4)`,
    );
  });

  it("repair discipline: verbatim render, repair-region seat, known-open-check done gate", async () => {
    const output = await assemblePrompt({ toolNames: ALL_TOOLS, projectDocs: FAKE_PROJECT_DOCS });
    // Exactly-once render of the block (drift on either side fails here).
    assert.ok(
      output.includes(REPAIR_DISCIPLINE),
      "REPAIR_DISCIPLINE exact text must render verbatim (no paraphrase)",
    );
    for (const needle of [
      "Root cause before repair: reproduce the failure, name the mechanism in one sentence a reader could falsify, then fix that mechanism.",
      "A repair whose mechanism is unnamed is a guess.",
      // Setup-clause openings of sentences 2 and 3: the load-bearing middles
      // and tails are pinned above/below, but paraphrasing an opening away
      // must fail too — the sentence entrances are part of the verbatim grip.
      "A claim you did not derive yourself",
      "A non-trivial repair is a weighted decision",
      "gets re-derived with your own instrument",
      "a check that shares the instrument or the path that produced the result is not evidence",
      "blast radius, reversibility, cost, and what each forecloses",
      "pick one and say why the others lost",
    ]) {
      assert.equal(
        output.split(needle).length - 1,
        1,
        `repair-discipline clause must render exactly once: "${needle}"`,
      );
    }
    // Seat lockstep: the block sits inside the repair-governing region,
    // after WORK_ETHIC (scope) and before SELF_MANAGEMENT.
    const workEthic = output.indexOf("You are methodical and precise");
    const repair = output.indexOf("Root cause before repair");
    const selfMgmt = output.indexOf("Memory is your workspace");
    assert.ok(
      workEthic !== -1 && repair > workEthic && selfMgmt > repair,
      "REPAIR_DISCIPLINE must sit between WORK_ETHIC and SELF_MANAGEMENT",
    );
    // Restatement guard: the retrieved-context grounding sentence is owned by
    // EPISTEMIC_STANCE (identity-core seat). If it reappears inside
    // REPAIR_DISCIPLINE — or any other seat — the rule is carried twice, and
    // the pin fails. Clause-specific by design: shared vocabulary across
    // blocks stays legal; only this exact grounding clause is counted.
    assert.equal(
      output.split("what your tools return outranks what your weights remember").length - 1,
      1,
      "the grounding clause must render exactly once (owned by EPISTEMIC_STANCE); a second occurrence is a restatement",
    );
    // Done gate: the known-open-check blocker rides the finalize sentence.
    assert.ok(
      output.includes(
        "Verify before finalize: every done item carries evidence — what changed, how it was checked. No done claim stands while a known-open check is unanswered.",
      ),
      "known-open-check done gate must render verbatim",
    );
    // Measured added-text delta, printed for the bake record (the
    // surface-discipline block prints its own the same way).
    const words = REPAIR_DISCIPLINE.trim().split(/\s+/).length;
    console.log(
      `[repair-discipline] added identity text: ${words} words / ${REPAIR_DISCIPLINE.length} chars ≈ ${Math.round(words * 1.3)} tokens (words×1.3) / ${Math.round(REPAIR_DISCIPLINE.length / 4)} tokens (chars÷4)`,
    );
  });

  it("production composition: the identity seat is the handler's own section list", async () => {
    // The assembly feeds the exported identitySection() from the built
    // handler, so the seat and verbatim assertions above run against the
    // production composition. This guard pins the routing itself: if the
    // identity join is re-inlined in the handler (the hand-mirror reborn),
    // the seam goes dead and those assertions would test a seam nothing
    // calls. The source read below is a build artifact — static and
    // deterministic per build, like the dist imports above.
    const handlerSource = readFileSync(
      join(ROOT, "dist", "extensions", "core", "prompt-builder", "index.js"),
      "utf8",
    );
    assert.ok(
      handlerSource.includes("identitySection(),"),
      "the built handler must compose the identity seat via identitySection()",
    );
    assert.equal(
      handlerSource.split("IDENTITY_INTRO").length - 1,
      2,
      "IDENTITY_INTRO must appear exactly twice in the built handler (import + seam body); a third occurrence means a re-inlined identity join",
    );
  });
}
