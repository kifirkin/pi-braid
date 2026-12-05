/**
 * Fixture (subject-word registry, memory-only side):
 *
 * Registration is what carries another domain's words across, so a process that
 * loads the memory extension without the extension that owns the vocabulary has
 * an empty registry and treats those words as ordinary terms. This fixture
 * states that case instead of hiding it: the first case registers nothing and
 * shows a vocabulary word surviving extraction, the second registers the
 * vocabulary and shows the same word filtered out of the same prompt, with a
 * word no set contains still kept.
 *
 * Isolation: HOME and BRAID_HOME are pinned to a fresh tmpdir before the
 * modules are imported, so a run cannot read the live braid tree.
 *
 * Run: node test/runtime/memory/test-subject-word-sets-memory-only.mjs
 */

import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const FAKE_ROOT = mkdtempSync(join(tmpdir(), "subject-word-sets-memory-only-"));
process.env.HOME = FAKE_ROOT;
process.env.BRAID_HOME = join(FAKE_ROOT, ".pi", "agent", "braid");
mkdirSync(process.env.BRAID_HOME, { recursive: true });
writeFileSync(join(FAKE_ROOT, ".pi", "agent", "settings.json"), "{}\n");

const { registerSubjectWordSet, subjectWordExclusions } = await import(
  "../../../dist/lib/memory/subject-word-sets.js"
);
const { subjectTermsFromPrompt, SUBJECT_TERM_FILLER } = await import(
  "../../../dist/extensions/memory/three-memory-stores/episodes.js"
);
const { PROCESS_VOCABULARY } = await import(
  "../../../dist/extensions/core/skills-tool/process-vocabulary.js"
);

/** A word the vocabulary owns and the extractor's own filler does not. */
const OWNED_WORD = "whisper";
/** A word no set contains: it must survive both cases. */
const KEPT_WORD = "couples";
const PROMPT = `the ${OWNED_WORD} names the ${KEPT_WORD}`;

test("with nothing registered a vocabulary word is an eligible subject term", () => {
  assert.ok(PROCESS_VOCABULARY.has(OWNED_WORD), `${OWNED_WORD} must be vocabulary for this fixture`);
  assert.ok(!SUBJECT_TERM_FILLER.has(OWNED_WORD), `${OWNED_WORD} must not be filler`);
  assert.equal(subjectWordExclusions().size, 0, "nothing registered yet, so the union is empty");

  const terms = subjectTermsFromPrompt(PROMPT);
  assert.ok(terms.includes(OWNED_WORD), `an unregistered vocabulary word was dropped: ${terms.join(",")}`);
  assert.ok(terms.includes(KEPT_WORD), `a plain word was dropped: ${terms.join(",")}`);
});

test("after the vocabulary is registered the same word is filtered out", () => {
  registerSubjectWordSet("skills-tool/process-vocabulary", PROCESS_VOCABULARY);

  const terms = subjectTermsFromPrompt(PROMPT);
  assert.ok(!terms.includes(OWNED_WORD), `a registered vocabulary word survived: ${terms.join(",")}`);
  assert.ok(terms.includes(KEPT_WORD), `registration dropped a word it does not own: ${terms.join(",")}`);
});
