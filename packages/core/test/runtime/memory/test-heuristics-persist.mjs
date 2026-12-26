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
 *  (b) Adding the same rule twice keeps one copy - the store is
 *      de-duplicated on (condition, action), not id.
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
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const execFileAsync = promisify(execFile);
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

await test("adding the same rule twice keeps one copy", async () => {
  const state = createMemoryStoresState();
  addHeuristicRule(state, "lock the store", "One writer at a time.");
  const firstCount = state.heuristics.length;
  addHeuristicRule(state, "lock the store", "One writer at a time.");
  assert.equal(
    state.heuristics.length,
    firstCount,
    `the second add created ${state.heuristics.length - firstCount} extra rules`,
  );
  assert.equal(find(state, "lock the store").length, 1, "the rule appears more than once");
});

await test("a write from one process keeps the rules another process filed", async () => {
  // A real second process files its rule through persistHeuristics (lock +
  // merge + atomic rename) and exits before this process writes. Writing the
  // file with raw writeFileSync outside the store lock let an in-flight locked
  // write from the previous test hold pre-write bytes and rename over the new
  // rule under load; execFileSync would block this process's lock heartbeats
  // while an earlier schedulePersist still held the lock. Async execFile plus
  // in-child disk verification avoids both failure modes.
  const moduleUrl = new URL(
    "../../../dist/extensions/memory/three-memory-stores/heuristics.js",
    import.meta.url,
  ).href;
  const storePath = heuristicsFilePath();
  const childSource = [
    `import { readFileSync } from "node:fs";`,
    `const mod = await import(${JSON.stringify(moduleUrl)});`,
    `if (mod.heuristicsFilePath() !== ${JSON.stringify(storePath)}) throw new Error("child store path mismatch: " + mod.heuristicsFilePath());`,
    `const other = { heuristics: [] };`,
    `mod.addHeuristicRule(other, "other process rule", "filed by a second live session");`,
    `await mod.persistHeuristics(other);`,
    `const written = JSON.parse(readFileSync(${JSON.stringify(storePath)}, "utf8"));`,
    `if (!written.rules.some((r) => r.condition === "other process rule")) { console.error("child persistHeuristics did not leave rule on disk"); process.exit(4); }`,
  ].join("\n");
  await execFileAsync(process.execPath, ["--input-type=module", "-e", childSource], {
    env: { ...process.env, HOME: FAKE_ROOT, BRAID_HOME: process.env.BRAID_HOME },
  });
  const onDisk = JSON.parse(readFileSync(storePath, "utf8"));
  assert.ok(
    onDisk.rules.some((r) => r.condition === "other process rule"),
    "the second process's rule must be on disk before this process writes",
  );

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
