/**
 * Fixture (subject-word registry, union side):
 *
 * The union the extractor consults has to be the union of the two sets it is
 * built from, and nothing else. The registry hands a reader what a domain
 * registered, so this fixture loads the extension that owns the vocabulary the
 * way the host loads it, then compares the result two ways: the set the
 * registry hands back (count and membership), and the set of words the
 * extractor actually skips over a declared population against an independently
 * built `SUBJECT_TERM_FILLER ∪ registered vocabulary`.
 *
 * The population is filtered to words the extractor can consider at all: a
 * three-letter word is dropped by the length rule before any set is consulted,
 * so counting it as "skipped by the union" would credit the union with a filter
 * it does not own. Control words the union does not contain are in the
 * population on purpose: they are what a run that skipped everything would
 * fail to keep.
 *
 * Isolation: HOME and BRAID_HOME are pinned to a fresh tmpdir before the
 * modules are imported, so a run cannot read the live braid tree.
 *
 * Run: node test/runtime/memory/test-subject-word-sets-union.mjs
 */

import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const FAKE_ROOT = mkdtempSync(join(tmpdir(), "subject-word-sets-union-"));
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

const LABEL = "skills-tool/process-vocabulary";

/** Words no registered set contains: the extractor must keep them. */
const CONTROL_WORDS = ["couples", "percentage", "bandpass", "quartz"];

/** The shortest word the extractor considers; below it the length rule decides. */
const CONSIDERED_MIN_LENGTH = 4;

function skippedByExtractor(word) {
  return subjectTermsFromPrompt(word).length === 0;
}

/** The host's registration surface, as little of it as the factory touches. */
function fakePi() {
  const handlers = {};
  const tools = [];
  return {
    handlers,
    tools,
    on: (event, handler) => {
      handlers[event] = handler;
    },
    registerTool: (def) => {
      tools.push(def);
    },
  };
}

test("loading the extension that owns the vocabulary registers it", async () => {
  const { default: skillsToolExtension } = await import(
    "../../../dist/extensions/core/skills-tool/index.js"
  );
  skillsToolExtension(fakePi());

  const handed = subjectWordExclusions();
  assert.equal(handed.size, new Set(PROCESS_VOCABULARY).size, "the handed union has the wrong count");
  for (const word of PROCESS_VOCABULARY) {
    assert.ok(handed.has(word), `registered word missing from the union: ${word}`);
  }
  for (const word of handed) {
    assert.ok(PROCESS_VOCABULARY.has(word), `union carries a word nobody registered: ${word}`);
  }
});

test("the registry hands exactly the vocabulary its owner registers", () => {
  registerSubjectWordSet(LABEL, PROCESS_VOCABULARY);
  const handed = subjectWordExclusions();
  assert.equal(handed.size, new Set(PROCESS_VOCABULARY).size, "the handed union has the wrong count");
  for (const word of PROCESS_VOCABULARY) {
    assert.ok(handed.has(word), `registered word missing from the union: ${word}`);
  }
  for (const word of handed) {
    assert.ok(PROCESS_VOCABULARY.has(word), `union carries a word nobody registered: ${word}`);
  }
});

test("the extractor skips exactly the filler plus the registered vocabulary", () => {
  registerSubjectWordSet(LABEL, PROCESS_VOCABULARY);
  const expected = new Set([...SUBJECT_TERM_FILLER, ...PROCESS_VOCABULARY]);
  const considered = [...expected].filter((word) => word.length >= CONSIDERED_MIN_LENGTH);

  const observed = [...considered, ...CONTROL_WORDS].filter(skippedByExtractor);

  assert.equal(
    observed.length,
    considered.length,
    `skipped ${observed.length} of ${considered.length} words in the union`,
  );
  assert.deepEqual(observed.sort(), [...considered].sort(), "the skipped set is not the union");
  for (const word of CONTROL_WORDS) {
    assert.ok(!observed.includes(word), `a word no set contains was skipped: ${word}`);
  }
});

test("a repeated registration replaces its own set and keeps the union whole", () => {
  registerSubjectWordSet(LABEL, PROCESS_VOCABULARY);
  registerSubjectWordSet(LABEL, PROCESS_VOCABULARY);
  assert.equal(subjectWordExclusions().size, new Set(PROCESS_VOCABULARY).size, "re-registration drifted");

  registerSubjectWordSet("fixture/second-owner", new Set(["saffron"]));
  const union = subjectWordExclusions();
  assert.equal(union.size, new Set(PROCESS_VOCABULARY).size + 1, "a second owner did not union in");
  for (const word of PROCESS_VOCABULARY) {
    assert.ok(union.has(word), `a second registration displaced the first: ${word}`);
  }
  assert.ok(union.has("saffron"), "the second owner's word is missing from the union");
});
