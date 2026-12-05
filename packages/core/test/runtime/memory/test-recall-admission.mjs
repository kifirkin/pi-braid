/**
 * Fixture tests (memory recall admission, episodic store):
 *
 * A recall answers a turn, so the turn's subject is what retrieval may be
 * justified by. This fixture pins the three parts of that rule:
 *
 *  (a) A query sharing no word with an episode scores it 0. Fails pre-fix: the
 *      score was an additive sum whose outcome, recency and solution-length
 *      terms total 0.5, above the 0.4 admission floor both call sites use, so a
 *      fresh successful episode with no lexical relation to the query cleared
 *      the floor on those terms alone.
 *  (b) The admission floor therefore admits nothing for a query the store does
 *      not answer, and admits the subject-matching episode first.
 *  (c) The query the call sites build carries the turn's subject:
 *      `subjectTermsFromPrompt` keeps the naming terms (hyphenated and long
 *      names) and drops the furniture every brief carries, and
 *      `buildRecallQuery` puts the subject in front of the task class instead
 *      of replacing it.
 *
 * Isolation: HOME and BRAID_HOME are pinned to a fresh tmpdir before the
 * modules are imported, and the store paths are asserted under that root, so a
 * run can never read or write the live braid tree.
 *
 * Run: node test/runtime/memory/test-recall-admission.mjs
 */

import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FAKE_ROOT = mkdtempSync(join(tmpdir(), "recall-admission-test-"));
process.env.HOME = FAKE_ROOT;
process.env.BRAID_HOME = join(FAKE_ROOT, ".pi", "agent", "braid");
mkdirSync(join(process.env.BRAID_HOME, "memory"), { recursive: true });
writeFileSync(join(FAKE_ROOT, ".pi", "agent", "settings.json"), "{}\n");

const { createMemoryStoresState, retrieveByRUMS } = await import(
  "../../../dist/extensions/memory/three-memory-stores/index.js"
);
const {
  computeRUMS,
  buildRecallQuery,
  subjectTermsFromPrompt,
  solutionLabel,
  RECALL_SUBJECT_TERM_LIMIT,
} = await import("../../../dist/extensions/memory/three-memory-stores/episodes.js");
const { episodesFilePath } = await import("../../../dist/lib/config/braid-paths.js");

// --- isolation, proved rather than intended -------------------------------
assert.ok(
  episodesFilePath().startsWith(FAKE_ROOT),
  `episode store must resolve under the tmp root, got ${episodesFilePath()}`,
);

console.log("=== memory recall admission (episodic) ===\n");

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(` [v] ${name}`);
    passed++;
  } catch (e) {
    console.log(` [x] ${name}: ${e.message}`);
    failed++;
  }
}

const now = Date.now();
const PROJECT = "agents/pi-braid";
const episode = (over = {}) => ({
  id: over.id ?? "ep-test",
  task: over.task ?? "w1 impl complete: one commit on worker/w1/thing",
  solution: over.solution ?? "One commit landed; the gate chain ran green on the branch.",
  outcome: over.outcome ?? "success",
  similarity: 0,
  timestamp: over.timestamp ?? now,
  toolSequence: over.toolSequence ?? ["bash", "read", "edit"],
  tags: over.tags ?? [],
  project: over.project ?? PROJECT,
  sessionId: over.sessionId ?? "sess-old",
});

const backgroundFreq = new Map();
const totalDocs = 12;

test("a query that shares no word with an episode scores it zero", () => {
  const ep = episode({ solution: "The gate chain ran green; the branch carried one commit." });
  const score = computeRUMS("zzqx qqzv wwqz", ep, backgroundFreq, totalDocs);
  assert.equal(score, 0, `expected 0 for a query with no shared word, got ${score}`);
});

test("a fresh successful episode cannot be admitted on outcome and recency alone", () => {
  // This is the shape that broke the gate: recent, successful, long solution,
  // nothing to do with the query.
  const ep = episode({
    solution: "x".repeat(400),
    outcome: "success",
    timestamp: Date.now(),
  });
  const score = computeRUMS("zzqx qqzv wwqz", ep, backgroundFreq, totalDocs);
  assert.ok(score < 0.4, `score ${score} still clears the 0.4 admission floor`);
});

test("an episode that does answer the query scores above the floor", () => {
  const ep = episode({ task: "chain lock: one full chain at a time across the fleet" });
  const score = computeRUMS("chain lock task pattern", ep, backgroundFreq, totalDocs);
  assert.ok(score > 0.4, `an answering episode must clear the floor, got ${score}`);
});

test("the subject-matching episode is the one retrieval returns", () => {
  const state = createMemoryStoresState();
  // A background corpus so a subject word is actually rare: PMI is measured
  // against the store, and in a three-episode store nothing is distinctive.
  for (let i = 0; i < 40; i++) {
    state.episodes.push(
      episode({
        id: `ep-filler-${i}`,
        task: `filler record ${i}: a routine note about the daily digest and its numbering`,
        solution: `Wrote the note, shipped it, closed the loop on entry ${i}.`,
        sessionId: `sess-filler-${i}`,
      }),
    );
  }
  state.episodes.push(
    episode({
      id: "ep-subject",
      task: "chain lock: one full chain at a time across the fleet",
      solution: "Built the lock with three verbs and proved two chains queue.",
      sessionId: "sess-old-chain",
    }),
  );
  const query = buildRecallQuery("command_execution task pattern", ["chain", "lock"]);
  const top = retrieveByRUMS(state, query, 1, "sess-current", PROJECT, "current");
  assert.equal(top.length, 1, "expected one recall");
  assert.equal(top[0].id, "ep-subject", `expected the chain-lock episode, got ${top[0].id}`);
  assert.ok(
    top[0].similarity > 0.4,
    `the recalled episode must clear the whisper admission floor, got ${top[0].similarity}`,
  );
});

test("a query the store does not answer retrieves nothing", () => {
  const state = createMemoryStoresState();
  state.episodes.push(
    episode({ id: "ep-a", task: "morning paper fragment" }),
    episode({ id: "ep-b", task: "telegram poller restart" }),
  );
  const top = retrieveByRUMS(state, "zzqx qqzv wwqz", 2, "sess-current", PROJECT, "current");
  assert.equal(top.length, 0, `expected no recall, got ${top.map((e) => e.id).join(",")}`);
});

test("the query carries the turn's subject and keeps the task class", () => {
  // A dispatch-shaped prompt with no absolute path in it: this file is a memory
  // fixture, and an owner path or a real brief path here would be the leak the
  // placement gate searches for. The directory segments still exercise the
  // basename rule (packages, core, briefs must not become subject terms).
  const prompt =
    "Read the brief at packages/core/briefs/CHAIN-LOCK.md and execute it. " +
    "Create the worktree with the script, run the gates, write the report, one commit, no push.";
  const subject = subjectTermsFromPrompt(prompt);
  assert.ok(
    subject.some((term) => term.includes("chain-lock")),
    `subject terms: ${subject.join(",")}`,
  );
  assert.ok(!subject.includes("brief"), "the word brief names the furniture, not the subject");
  assert.ok(!subject.includes("report"), "the word report names the furniture, not the subject");
  for (const segment of ["packages", "core", "briefs"]) {
    assert.ok(!subject.includes(segment), `${segment} is a directory, not a subject term`);
  }
  assert.ok(
    subject.length <= RECALL_SUBJECT_TERM_LIMIT,
    `subject terms must stay bounded, got ${subject.length}`,
  );
  const query = buildRecallQuery("command_execution task pattern", subject);
  assert.ok(query.startsWith("chain-lock"), `query must lead with the subject: ${query}`);
  assert.ok(query.includes("command_execution"), `query must keep the task class: ${query}`);
});

test("a turn with no subject falls back to the task class alone", () => {
  assert.equal(buildRecallQuery("command_execution task pattern", []), "command_execution task pattern");
  assert.deepEqual(subjectTermsFromPrompt("run the gates and write the report"), []);
});

test("a step log is labelled as steps, not as a solution", () => {
  // The write gate fills a dead solution with the tools that ran; printing that
  // under "Solution:" asserts the entry answered something it did not.
  assert.equal(solutionLabel("Ran: bash -> read -> edit"), "Steps");
  assert.equal(solutionLabel("  Ran: bash -> read"), "Steps");
  assert.equal(solutionLabel("The lock was built; two chains queued behind it."), "Solution");
  assert.equal(solutionLabel(""), "Solution");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
