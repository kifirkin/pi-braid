import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HOME = mkdtempSync(join(tmpdir(), "recall-dedupe-home-"));
process.env.HOME = HOME;
process.env.BRAID_HOME = join(HOME, "braid");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const { whisperRecall } = await import(
  join(ROOT, "dist/extensions/memory/three-memory-stores/handlers/whisper-recall.js")
);
const { createMemoryStoresState } = await import(
  join(ROOT, "dist/extensions/memory/three-memory-stores/index.js")
);
const {
  RECALL_DEDUPE_MAX,
  RECALL_DEDUPE_TTL_MS,
  createRecallDedupeState,
  recordRecallInjections,
  filterRecallBatch,
  pruneRecallDedupe,
} = await import(join(ROOT, "dist/lib/memory/recall-dedupe.js"));
const { beginTurn } = await import(join(ROOT, "dist/lib/enforcement/turn-dedup.js"));
const { clearAllBuckets } = await import(join(ROOT, "dist/lib/utils/injection-tracker.js"));

const realNow = Date.now;

function makeCapturePi() {
  const sent = [];
  return {
    sent,
    on() {},
    sendMessage(params) {
      sent.push(params);
    },
  };
}

function episode(id, task, solution) {
  return {
    id,
    task,
    solution,
    outcome: "success",
    similarity: 0.9,
    timestamp: 1,
    toolSequence: [],
    tags: [],
    project: "agents/pi-braid",
    sessionId: "s",
  };
}

function item(id, content) {
  return { id, content };
}

test("first recall emits and an identical recall after cooldown is suppressed by the multi-hit ledger", () => {
  let now = 10_000_000;
  Date.now = () => now;
  try {
    clearAllBuckets();
    beginTurn();
    const pi = makeCapturePi();
    const state = createMemoryStoresState();
    const ep = episode("ep-1", "fix the flaky build", "pin the toolchain");
    whisperRecall(state, {}, pi, "Past solution might apply:", [ep], "agents/pi-braid");
    assert.equal(pi.sent.length, 1, "first recall emits");

    now += 200_000;
    clearAllBuckets();
    beginTurn();
    whisperRecall(state, {}, pi, "Approach hint for file_edit tasks:", [ep], "agents/pi-braid");
    assert.equal(pi.sent.length, 1, "same item under a different title stays suppressed after cooldown");
  } finally {
    Date.now = realNow;
  }
});

test("batch of five with four injected and one new is skipped on overlap", () => {
  const state = createRecallDedupeState();
  const now = 20_000;
  recordRecallInjections(
    state,
    [item("a", "alpha beta gamma"), item("b", "delta epsilon zeta"), item("c", "eta theta iota"), item("d", "kappa lambda mu")],
    now,
    1,
  );
  const batch = [
    item("a", "alpha beta gamma"),
    item("b", "delta epsilon zeta"),
    item("c", "eta theta iota"),
    item("d", "kappa lambda mu"),
    item("e", "nu xi omicron"),
  ];
  const decision = filterRecallBatch(state, batch, now + 1_000, 2);
  assert.equal(decision.skipped, true);
  assert.equal(decision.reason, "overlap");
  assert.equal(decision.unseenCount, 1);
  assert.equal(decision.items.length, 0);

  const threeSeen = batch.slice(1); // 3 seen (b, c, d) + 2 new (e)
  threeSeen.push(item("f", "pi rho sigma"));
  const second = filterRecallBatch(state, threeSeen, now + 1_000, 2);
  assert.equal(second.skipped, false, "two new items survive the overlap threshold");
  assert.deepEqual(
    second.items.map((entry) => entry.id),
    ["e", "f"],
  );
});

test("two near-duplicate items within five assistant turns skip the batch", () => {
  const state = createRecallDedupeState();
  const base =
    "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau";
  recordRecallInjections(state, [item("seed", base)], 1_000, 1);
  const variantOne =
    "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma upsilon";
  const variantTwo =
    "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma phi";
  const batch = [item("v1", variantOne), item("v2", variantTwo)];
  const recent = filterRecallBatch(state, batch, 2_000, 2);
  assert.equal(recent.skipped, true);
  assert.equal(recent.reason, "near-duplicate");

  const later = filterRecallBatch(state, batch, 2_000, 8);
  assert.equal(later.skipped, false, "outside the five-turn window the near-duplicate guard does not fire");
  assert.equal(later.items.length, 2);
});

test("bounded cache never grows past max and prunes by TTL", () => {
  const state = createRecallDedupeState();
  for (let i = 0; i < RECALL_DEDUPE_MAX + 60; i += 1) {
    recordRecallInjections(state, [item(`id-${i}`, `unique content ${i}`)], 1_000 + i, i);
  }
  assert.equal(state.injected.length, RECALL_DEDUPE_MAX);
  assert.equal(state.injected[state.injected.length - 1].id, `id-${RECALL_DEDUPE_MAX + 59}`);
  pruneRecallDedupe(state, 1_000 + RECALL_DEDUPE_TTL_MS + 10_000);
  assert.equal(state.injected.length, 0);
});

test("malformed state without ledger initializes lazily", () => {
  clearAllBuckets();
  beginTurn();
  const pi = makeCapturePi();
  const state = createMemoryStoresState();
  delete state.recallDedupe;
  whisperRecall(state, {}, pi, "Past solution might apply:", [episode("lazy", "task one two", "sol three four")], undefined);
  assert.equal(pi.sent.length, 1);
  assert.ok(Array.isArray(state.recallDedupe.injected));
});

test.after(() => {
  Date.now = realNow;
  rmSync(HOME, { recursive: true, force: true });
});
