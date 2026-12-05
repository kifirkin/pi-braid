/**
 * Fixture tests (memory recall admission, semantic store):
 *
 * The store's match weights are rarity weights, so a floor on their absolute
 * sum cannot tell "matched the word the question is about" from "matched one of
 * the store's common words". This fixture pins the rule that replaced it - an
 * entry must cover MEMORY_RECALL_MIN_COVERAGE of the query's own weight - and
 * the two properties that must survive it:
 *
 *  (a) An entry that shares only the store's common words is not recalled for a
 *      query about something else. Fails pre-fix: a single store-wide word
 *      carried more weight than the 1.5 floor the injection path used, so the
 *      entry that repeated it was handed back as "related memory".
 *  (b) The entry that matches the query's own words still ranks first.
 *  (c) A one-word query (the shape the recall bench builds) is unaffected: its
 *      only word either matches completely or not at all.
 *  (d) The store is at its cap: writing one more entry evicts rather than
 *      refuses, and the new entry is on disk. Proved on a copy - the live store
 *      is at exactly this cap today, so this is the case worth pinning.
 *
 * Isolation: HOME and BRAID_HOME are pinned to a fresh tmpdir before the module
 * is imported, and the store path is asserted under that root, so the fixture
 * cannot read or write the live braid tree.
 *
 * Run: node test/runtime/memory/test-semantic-coverage.mjs
 */

import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FAKE_ROOT = mkdtempSync(join(tmpdir(), "semantic-coverage-test-"));
process.env.HOME = FAKE_ROOT;
process.env.BRAID_HOME = join(FAKE_ROOT, ".pi", "agent", "braid");
const MEMORY_DIR = join(process.env.BRAID_HOME, "memory");
mkdirSync(MEMORY_DIR, { recursive: true });
writeFileSync(join(FAKE_ROOT, ".pi", "agent", "settings.json"), "{}\n");

const STORE_PATH = join(MEMORY_DIR, "semantic.json");
const { CognitiveMemory } = await import("../../../dist/lib/memory/index.js");
const { MAX_ENTRIES, MEMORY_RECALL_MIN_COVERAGE } = await import(
  "../../../dist/lib/memory/constants.js"
);
const { semanticMemoryFilePath } = await import("../../../dist/lib/config/braid-paths.js");

assert.ok(
  semanticMemoryFilePath().startsWith(FAKE_ROOT),
  `semantic store must resolve under the tmp root, got ${semanticMemoryFilePath()}`,
);

console.log("=== memory recall admission (semantic) ===\n");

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

let seq = 0;
function entry(content, over = {}) {
  seq += 1;
  const ts = Date.now() - (over.ageDays ?? 0) * 86400000;
  return {
    id: over.id ?? `mem-test-${seq}`,
    content,
    type: over.type ?? "insight",
    tags: over.tags ?? [],
    timestamp: ts,
    accessCount: 0,
    lastAccessed: ts,
    importance: 0.5,
    utility: over.utility ?? 0.5,
  };
}

function writeStore(memories) {
  writeFileSync(
    STORE_PATH,
    JSON.stringify({ version: 1, memories, lastConsolidation: 0, turnCount: 0 }, null, 2),
  );
}

// A store where the words "task" and "solution" are everywhere (the vocabulary
// every session writes) and one entry is about the chain lock.
const filler = Array.from({ length: 20 }, (_, i) =>
  entry(`Session note ${i}: the task was read and the solution was a shorter task list.`),
);
const subject = entry(
  "Chain lock: one full chain at a time across the fleet, three verbs over the orchestrator lock file.",
);

writeStore([...filler, subject]);
const memory = new CognitiveMemory();
await memory.init();

await test("an entry sharing only the store's common words is not recalled", async () => {
  const results = await memory.recall("chain-lock orchestrator task", {
    limit: 5,
    minCoverage: MEMORY_RECALL_MIN_COVERAGE,
  });
  const fillerIds = new Set(filler.map((f) => f.id));
  const returned = results.filter((r) => fillerIds.has(r.memory.id));
  assert.equal(
    returned.length,
    0,
    `recalled ${returned.length} entries that share no subject with the query`,
  );
});

await test("the entry that answers the query ranks first", async () => {
  const results = await memory.recall("chain-lock orchestrator task", {
    limit: 5,
    minCoverage: MEMORY_RECALL_MIN_COVERAGE,
  });
  assert.ok(results.length > 0, "expected at least one recall");
  assert.equal(results[0].memory.id, subject.id, `top-1 was ${results[0].memory.id}`);
});

await test("a one-word query still answers with its own entry", async () => {
  const rare = entry("Quorvex alignment report: the parser dropped the trailing sentinel.");
  writeStore([...filler, subject, rare]);
  const fresh = new CognitiveMemory();
  await fresh.init();
  const results = await fresh.recall("quorvex", {
    limit: 3,
    minCoverage: MEMORY_RECALL_MIN_COVERAGE,
  });
  assert.ok(results.length > 0, "a one-word query must not be silenced by the coverage rule");
  assert.equal(results[0].memory.id, rare.id, `top-1 was ${results[0].memory.id}`);
});

await test("the coverage floor is a share of the query, not an absolute weight", () => {
  assert.ok(
    MEMORY_RECALL_MIN_COVERAGE > 0 && MEMORY_RECALL_MIN_COVERAGE <= 1,
    `coverage floor out of range: ${MEMORY_RECALL_MIN_COVERAGE}`,
  );
});

await test("a store at its cap evicts on the next write instead of refusing it", async () => {
  const seeded = Array.from({ length: MAX_ENTRIES }, (_, i) =>
    entry(`Seeded store entry ${i}: a task that records a solution for the census.`, {
      id: `mem-cap-${i}`,
      utility: 0.2,
    }),
  );
  writeStore(seeded);
  const atCap = new CognitiveMemory();
  await atCap.init();
  assert.equal(atCap.getMemoryStore().memories.length, MAX_ENTRIES, "seed must fill the cap");

  const written = await atCap.store(
    "A brand new insight written at the cap: the write must land, not be refused.",
    "insight",
    { importance: 0.9 },
  );

  const after = atCap.getMemoryStore().memories;
  assert.equal(after.length, MAX_ENTRIES, `store grew past the cap: ${after.length}`);
  assert.ok(
    after.some((m) => m.id === written.id),
    "the new entry must survive the prune",
  );
  const evicted = seeded.filter((s) => !after.some((m) => m.id === s.id));
  assert.equal(
    evicted.length,
    seeded.length + 1 - MAX_ENTRIES,
    `expected ${seeded.length + 1 - MAX_ENTRIES} evicted, got ${evicted.length}`,
  );

  const onDisk = JSON.parse(readFileSync(STORE_PATH, "utf8"));
  assert.equal(onDisk.memories.length, MAX_ENTRIES, "the file must hold exactly the cap");
  assert.ok(
    onDisk.memories.some((m) => m.id === written.id),
    "the new entry must be on disk, not only in memory",
  );
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
