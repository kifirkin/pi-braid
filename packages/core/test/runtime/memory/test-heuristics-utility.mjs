/**
 * Fixture tests (procedural store utility):
 *
 * The procedural store's four built-in rules were measured dead: the only
 * store on the machine held exactly those constants, each at the initial 50%
 * with 0 uses, and the July session corpus shows the same four at 0 uses even
 * while agents authored nine rules beside them. Nothing seeds them any more,
 * so an empty store stays empty, and the automatic consumer now has nothing
 * to whisper until a real rule exists.
 *
 *  (a) Session start over an empty store seeds nothing. Pre-prune the handler
 *      re-seeded four built-ins on every empty store (REVERT-PROOF).
 *  (b) A legacy v1 store still loads, fields and unknown extras included. The
 *      file format is kept readable, so an old store is not lost by the prune.
 *  (c) An empty store injects nothing: even a task naming a built-in
 *      condition gets no heuristic whisper, because no built-in exists
 *      (REVERT-PROOF: pre-prune the seeded "read before edit" matched).
 *  (d) A rule a legacy store does hold is still injected on a matching task
 *      (compat lock: the prune did not kill the consumer).
 *  (e) The evolver leaves rule priorities alone. Its boost read `uses` - a
 *      counter only a manual `heuristics_evolve` call ever moves - and wrote a
 *      second priority over the one that call already computes from evidence
 *      (REVERT-PROOF: pre-prune a 10-use, 100% rule was boosted).
 *
 * Isolation: HOME and BRAID_HOME are pinned to fresh tmpdirs before the dist
 * modules are imported, so the fixture cannot read or write the live tree.
 *
 * Run: node test/runtime/memory/test-heuristics-utility.mjs
 */

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "heuristics-utility-test-"));
const BRAID_HOME = join(FAKE_HOME, ".pi", "agent", "braid");
process.env.HOME = FAKE_HOME;
process.env.BRAID_HOME = BRAID_HOME;
mkdirSync(join(BRAID_HOME, "memory"), { recursive: true });
mkdirSync(join(FAKE_HOME, ".pi", "agent"), { recursive: true });
writeFileSync(join(FAKE_HOME, ".pi", "agent", "settings.json"), "{}\n");

const {
  default: threeMemoryStoresExtension,
  getState,
  heuristicsFilePath,
} = await import("../../../dist/extensions/memory/three-memory-stores/index.js");
const { recallerModule } = await import(
  "../../../dist/extensions/heartbeat/heartbeat-scheduler/modules/recaller.js"
);
const { evolverModule } = await import(
  "../../../dist/extensions/heartbeat/heartbeat-scheduler/modules/evolver.js"
);

console.log("=== procedural store utility ===\n");

/** Minimal ExtensionAPI double: handlers registered under their event name. */
function fakePi() {
  const handlers = new Map();
  return {
    handlers,
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool() {},
    appendEntry() {},
    getAllTools: () => [],
    getActiveTools: () => [],
    sendMessage() {},
    sendUserMessage() {},
  };
}

let sessions = 0;
function fakeCtx() {
  const sessionId = `heuristics-utility-${++sessions}`;
  return {
    cwd: "/tmp/proj",
    model: { contextWindow: 1_000_000 },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => `/tmp/${sessionId}.jsonl`,
      getBranch: () => [],
      getEntries: () => [],
    },
    getContextUsage: () => ({ percent: 5, tokens: 50_000, contextWindow: 1_000_000 }),
  };
}

/** Run every handler the extension registered for this event. */
async function emit(pi, event, ctx) {
  for (const handler of pi.handlers.get(event.type) ?? []) {
    await handler(event, ctx);
  }
}

/** Boot the real extension on its own session and return the pi/ctx pair. */
async function boot() {
  const pi = fakePi();
  threeMemoryStoresExtension(pi);
  const ctx = fakeCtx();
  await emit(pi, { type: "session_start", session: {} }, ctx);
  return { pi, ctx };
}

/** Run the recaller once and return the whispers it asked for. */
async function recall(ctx, taskText) {
  const whispers = [];
  await recallerModule.activate({
    ctx,
    turnCount: 10,
    lastActivation: new Map(),
    sessionAge: 10,
    toolCallsSinceLastTick: [],
    recentUserText: taskText,
    totalToolCalls: 12,
    silentTurns: 0,
    metadata: {},
    whisper(message) {
      whispers.push(message);
    },
  });
  return whispers;
}

function legacyRule(overrides = {}) {
  return {
    id: "hr-legacy",
    condition: "legacy condition",
    action: "legacy action",
    priority: 0.7,
    successRate: 0.8,
    uses: 5,
    successes: 4,
    lastUsed: 123,
    created: 100,
    ...overrides,
  };
}

test("an empty store seeds nothing at session start", async () => {
  const { ctx } = await boot();
  const state = getState(ctx);
  assert.equal(
    state.heuristics.length,
    0,
    `an empty store must stay empty, got ${state.heuristics.map((r) => r.condition).join(", ")}`,
  );
});

test("a legacy v1 store still loads with its fields", async () => {
  writeFileSync(
    heuristicsFilePath(),
    JSON.stringify({ version: 1, rules: [legacyRule({ legacyExtra: "kept" })] }),
  );

  const { ctx } = await boot();
  const state = getState(ctx);
  assert.equal(state.heuristics.length, 1, "the legacy rule must load");
  const [rule] = state.heuristics;
  assert.equal(rule.condition, "legacy condition");
  assert.equal(rule.uses, 5, "a legacy rule keeps its recorded uses");
  assert.equal(rule.successRate, 0.8, "a legacy rule keeps its recorded rate");
  assert.equal(rule.legacyExtra, "kept", "unknown fields survive the read");
});

test("a store without a version field still loads", async () => {
  writeFileSync(
    heuristicsFilePath(),
    JSON.stringify({
      rules: [{ id: "hr-old", condition: "older shape", action: "still readable" }],
    }),
  );
  const { ctx } = await boot();
  const state = getState(ctx);
  assert.equal(state.heuristics.length, 1, "the pre-version store must load");
  assert.equal(state.heuristics[0].condition, "older shape");
});

test("an empty store injects nothing, even for a task naming a built-in condition", async () => {
  writeFileSync(heuristicsFilePath(), JSON.stringify({ version: 1, rules: [] }));
  const { ctx } = await boot();
  const whispers = await recall(ctx, "read before edit: check the file, then edit");
  assert.deepEqual(
    whispers,
    [],
    `no built-in may be whispered, got ${whispers.join(" | ")}`,
  );
});

test("a rule a legacy store holds is still injected on a matching task", async () => {
  writeFileSync(
    heuristicsFilePath(),
    JSON.stringify({
      version: 1,
      rules: [legacyRule({ condition: "prune the scratchpad before compaction" })],
    }),
  );
  const { ctx } = await boot();
  const whispers = await recall(ctx, "prune the scratchpad before compaction");
  assert.equal(whispers.length, 1, `the stored rule must be injected, got ${whispers.length}`);
  assert.match(whispers[0], /prune the scratchpad/, `the condition is named: ${whispers[0]}`);
});

test("the evolver leaves rule priorities alone", async () => {
  const { ctx } = await boot();
  const state = getState(ctx);
  state.heuristics = [legacyRule({ priority: 0.5, uses: 10, successes: 10, successRate: 1 })];
  await evolverModule.activate({
    ctx,
    turnCount: 30,
    lastActivation: new Map(),
    sessionAge: 30,
    toolCallsSinceLastTick: [],
    recentUserText: "",
    totalToolCalls: 30,
    silentTurns: 0,
    metadata: {},
    whisper() {},
  });
  assert.equal(
    state.heuristics[0].priority,
    0.5,
    "the evolver must not rewrite a priority it did not measure",
  );
});
