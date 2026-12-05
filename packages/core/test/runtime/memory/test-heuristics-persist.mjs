/**
 * Fixture tests (procedural store persistence):
 *
 * A rule an agent learns has to outlive the session that learned it. This
 * fixture pins the store's contract:
 *
 *  (a) A rule added in one session is on disk and comes back in the next one.
 *      Fails pre-fix: the procedural store was process state only, and the
 *      session-start handler re-seeded the four builtins, so every learned rule
 *      was gone by the next session.
 *  (b) Re-seeding the builtins against a store that already holds them adds no
 *      duplicates - the store is de-duplicated on (condition, action), not id.
 *  (c) A second live process's rules survive a write from this one (the store
 *      merges on write rather than replacing the file with its snapshot).
 *
 * Isolation: HOME and BRAID_HOME are pinned to a fresh tmpdir before the module
 * is imported, and the store path is asserted under that root, so the fixture
 * cannot read or write the live braid tree.
 *
 * Run: node test/runtime/memory/test-heuristics-persist.mjs
 */

import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REAL_HOME = process.env.HOME;
const FAKE_ROOT = mkdtempSync(join(tmpdir(), "heuristics-persist-test-"));
process.env.HOME = FAKE_ROOT;
process.env.BRAID_HOME = join(FAKE_ROOT, ".pi", "agent", "braid");
mkdirSync(join(process.env.BRAID_HOME, "memory"), { recursive: true });
writeFileSync(join(FAKE_ROOT, ".pi", "agent", "settings.json"), "{}\n");

const { createMemoryStoresState } = await import(
  "../../../dist/extensions/memory/three-memory-stores/index.js"
);
const {
  addHeuristicRule,
  evolveHeuristic,
  loadHeuristics,
  persistHeuristics,
  heuristicsFilePath,
  BUILTIN_HEURISTICS,
} = await import("../../../dist/extensions/memory/three-memory-stores/heuristics.js");

assert.ok(
  heuristicsFilePath().startsWith(FAKE_ROOT),
  `heuristic store must resolve under the tmp root, got ${heuristicsFilePath()}`,
);

console.log("=== procedural store persistence ===\n");

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(` [v] ${name}`);
    passed++;
  } catch (e) {
    console.log(` [x] ${name}: ${e.message}`);
    failed++;
  }
}

const find = (state, condition) => state.heuristics.filter((r) => r.condition === condition);

await test("a rule added in one session is on disk and returns in the next", async () => {
  const first = createMemoryStoresState();
  addHeuristicRule(first, "chain lock held", "One full chain at a time; queue the rest.");
  await persistHeuristics(first);

  const onDisk = JSON.parse(readFileSync(heuristicsFilePath(), "utf8"));
  assert.ok(
    onDisk.rules.some((r) => r.condition === "chain lock held"),
    "the rule must be written to the store file",
  );

  const second = createMemoryStoresState();
  const loaded = await loadHeuristics(second);
  assert.equal(loaded, 1, `expected one rule loaded, got ${loaded}`);
  const [rule] = find(second, "chain lock held");
  assert.ok(rule, "the rule must be present in the next session");
  assert.equal(rule.action, "One full chain at a time; queue the rest.");
});

await test("a rule survives a usage update, keeping its identity", async () => {
  const state = createMemoryStoresState();
  await loadHeuristics(state);
  const [rule] = find(state, "chain lock held");
  evolveHeuristic(state, rule.id, true);
  await persistHeuristics(state);

  const next = createMemoryStoresState();
  await loadHeuristics(next);
  const [reloaded] = find(next, "chain lock held");
  assert.equal(reloaded.uses, 1, "the usage count must survive the round trip");
  assert.equal(reloaded.successes, 1);
});

await test("seeding the builtins twice adds no duplicates", async () => {
  const state = createMemoryStoresState();
  await loadHeuristics(state);
  for (const builtin of BUILTIN_HEURISTICS) {
    addHeuristicRule(state, builtin.condition, builtin.action, builtin.priority);
  }
  const firstCount = state.heuristics.length;
  for (const builtin of BUILTIN_HEURISTICS) {
    addHeuristicRule(state, builtin.condition, builtin.action, builtin.priority);
  }
  assert.equal(
    state.heuristics.length,
    firstCount,
    `the second seeding added ${state.heuristics.length - firstCount} rules`,
  );
  for (const builtin of BUILTIN_HEURISTICS) {
    assert.equal(
      find(state, builtin.condition).length,
      1,
      `builtin "${builtin.condition}" appears more than once`,
    );
  }
});

await test("a write from one process keeps the rules another process filed", async () => {
  // Simulate a second live process: its rule is already in the file, and this
  // process knows nothing about it.
  const onDisk = JSON.parse(readFileSync(heuristicsFilePath(), "utf8"));
  onDisk.rules.push({
    id: "hr-other-process",
    condition: "other process rule",
    action: "filed by a second live session",
    priority: 0.4,
    successRate: 0.5,
    uses: 0,
    successes: 0,
    lastUsed: 0,
    created: Date.now(),
  });
  writeFileSync(heuristicsFilePath(), JSON.stringify(onDisk, null, 2));

  const mine = createMemoryStoresState();
  addHeuristicRule(mine, "my own rule", "filed while the other session was live");
  await persistHeuristics(mine);

  const after = JSON.parse(readFileSync(heuristicsFilePath(), "utf8"));
  assert.ok(
    after.rules.some((r) => r.condition === "other process rule"),
    "the other process's rule was erased by this process's write",
  );
  assert.ok(
    after.rules.some((r) => r.condition === "my own rule"),
    "this process's rule must land",
  );
});

await test("the store path cannot name the live tree", async () => {
  assert.ok(
    !heuristicsFilePath().startsWith(REAL_HOME),
    `store path resolved into the live home: ${heuristicsFilePath()}`,
  );
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
