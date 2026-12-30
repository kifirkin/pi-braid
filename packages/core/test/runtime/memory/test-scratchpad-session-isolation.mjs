/**
 * Scratchpad session isolation - concurrent sessions in one project never
 * share state, and a fresh session never inherits legacy cross-session data.
 *
 * The scratchpad store used to keep ONE append-only log per project directory
 * (`events.jsonl`) and load its last line regardless of which session wrote
 * it. Two sessions sharing a cwd (or a new session in a project with prior
 * state) therefore read each other's goal and unpersisted key_learnings, and
 * the post-compaction handler whispered "Persist them now" for learnings the
 * current session never created.
 *
 * Pinned here:
 *   (a) sessions A and B in the SAME project cwd write goals, plan steps and
 *       unpersisted learnings interleaved and concurrently; after process-
 *       style cache misses each loads ONLY its own state;
 *   (b) a fresh session C in a project whose disk carries a legacy unscoped
 *       `events.jsonl` / `latest.json` with foreign unpersisted learnings
 *       gets none of them, and `session_compact` emits NO "Persist them now"
 *       whisper;
 *   (c) session A reloads its own persisted learnings after a cache miss and
 *       `session_compact` whispers its own unpersisted ones.
 *
 * Run: node test/runtime/memory/test-scratchpad-session-isolation.mjs
 *      (after npm run build - this test reads dist, not src)
 */

import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { waitForDelivery } from "../lib/deferred-delivery.mjs";

// Hermetic durable tree before any dist import: BRAID_HOME pins the scratchpad
// and session roots, HOME pins settings so nudges stay enabled.
const FAKE_HOME = mkdtempSync(join(tmpdir(), "scratchpad-isolation-home-"));
const BRAID_HOME = mkdtempSync(join(tmpdir(), "scratchpad-isolation-braid-"));
process.env.HOME = FAKE_HOME;
process.env.BRAID_HOME = BRAID_HOME;
mkdirSync(join(FAKE_HOME, ".pi", "agent"), { recursive: true });
writeFileSync(join(FAKE_HOME, ".pi", "agent", "settings.json"), "{}\n");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const { default: scratchpadExtension } = await import(
  join(ROOT, "dist/extensions/memory/scratchpad/index.js")
);
const {
  createScratchpad,
  saveScratchpadToDisk,
  loadScratchpadFromDisk,
  projectSlugFromCwd,
} = await import(join(ROOT, "dist/extensions/memory/scratchpad/persistence.js"));
const { flushPendingScratchpadWrites } = await import(
  join(ROOT, "dist/extensions/memory/scratchpad/utils.js")
);
const { getExtensionState } = await import(join(ROOT, "dist/lib/state/extension-state.js"));
const { registerSessionCompactHandler } = await import(
  join(ROOT, "dist/extensions/enforcement/handlers/register-session-compact.js")
);
const { getState } = await import(join(ROOT, "dist/extensions/enforcement/state.js"));
const { registerWakeGate, resetWakeGateForTests } = await import(
  join(ROOT, "dist/lib/utils/wake-gate.js")
);
const { _resetForTests: resetTurnDedup } = await import(
  join(ROOT, "dist/lib/enforcement/turn-dedup.js")
);
const { clearAllBuckets } = await import(join(ROOT, "dist/lib/utils/injection-tracker.js"));

console.log("=== scratchpad session isolation ===\n");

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

// -- fixtures ---------------------------------------------------------------

function makeFakePi() {
  const tools = new Map();
  const handlers = new Map();
  const sent = [];
  return {
    tools,
    handlers,
    sent,
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool(def) {
      tools.set(def.name, def);
    },
    sendMessage(params, options) {
      sent.push({ params, options });
    },
    sendUserMessage() {},
    async _emit(event, ...args) {
      const name = typeof event === "string" ? event : event.type;
      for (const h of handlers.get(name) ?? []) {
        await Promise.resolve(h(event, ...args));
      }
    },
  };
}

let processSeq = 0;
/**
 * A context for one session. Each call with `freshProcess` gets its own
 * session file path, so the extension-state bucket key misses and the cache
 * starts empty - the same shape a reload or a second process sees.
 */
function makeCtx(cwd, sessionId) {
  processSeq++;
  return {
    cwd,
    mode: "test",
    hasUI: false,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => `/tmp/${sessionId}-proc-${processSeq}.jsonl`,
    },
    modelRegistry: { find: () => undefined, getAll: () => [] },
    ui: { notify() {}, setStatus() {} },
  };
}

function runPad(tool, ctx, args) {
  return tool.execute("pad", args, undefined, undefined, ctx);
}

function textOf(result) {
  return result.content[0].text;
}

function bodyOf(sentEntry) {
  return (sentEntry.params?.content ?? []).map((c) => c.text ?? "").join(" ");
}

// -- (a) concurrent sessions in one project never share state ----------------

await test("(a) interleaved writes by sessions A and B stay isolated across cache misses", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "scratch-iso-shared-"));
  const slug = projectSlugFromCwd(cwd);
  const pi = makeFakePi();
  scratchpadExtension(pi);
  const tool = pi.tools.get("scratchpad");

  const ctxA = makeCtx(cwd, "session-a");
  const ctxB = makeCtx(cwd, "session-b");

  await runPad(tool, ctxA, { action: "set_goal", text: "goal of session A" });
  await runPad(tool, ctxB, { action: "set_goal", text: "goal of session B" });
  await runPad(tool, ctxA, { action: "add_plan", text: "step owned by A" });
  await runPad(tool, ctxB, { action: "add_plan", text: "step owned by B" });
  await runPad(tool, ctxA, {
    action: "add_learning",
    category: "pattern",
    content: "unpersisted learning from A",
  });
  await runPad(tool, ctxB, {
    action: "add_learning",
    category: "pattern",
    content: "unpersisted learning from B",
  });
  await flushPendingScratchpadWrites();

  // Process-style cache miss: fresh contexts with the SAME session ids.
  const ctxA2 = makeCtx(cwd, "session-a");
  const ctxB2 = makeCtx(cwd, "session-b");
  const readA = textOf(await runPad(tool, ctxA2, { action: "read" }));
  const readB = textOf(await runPad(tool, ctxB2, { action: "read" }));

  assert.match(readA, /goal of session A/, `A must load its own goal:\n${readA}`);
  assert.doesNotMatch(readA, /goal of session B/, `A must not see B's goal:\n${readA}`);
  assert.match(readA, /step owned by A/, "A must see its own plan step");
  assert.doesNotMatch(readA, /step owned by B/, "A must not see B's plan step");
  assert.match(readA, /unpersisted learning from A/, "A must see its own learning");
  assert.doesNotMatch(readA, /unpersisted learning from B/, "A must not see B's learning");

  assert.match(readB, /goal of session B/, `B must load its own goal:\n${readB}`);
  assert.doesNotMatch(readB, /goal of session A/, `B must not see A's goal:\n${readB}`);
  assert.match(readB, /step owned by B/, "B must see its own plan step");
  assert.doesNotMatch(readB, /step owned by A/, "B must not see A's plan step");
  assert.match(readB, /unpersisted learning from B/, "B must see its own learning");
  assert.doesNotMatch(readB, /unpersisted learning from A/, "B must not see A's learning");

  // Concurrent saves to the same project directory, alternating sessions.
  const saves = [];
  for (let i = 0; i < 8; i++) {
    const padA = createScratchpad(`A-concurrent-${i}`, slug, "session-a");
    const padB = createScratchpad(`B-concurrent-${i}`, slug, "session-b");
    padA.key_learnings = [
      {
        id: `lrn-a-${i}`,
        content: `A marker ${i}`,
        category: "pattern",
        scope: [],
        added_at: Date.now(),
        persisted: false,
      },
    ];
    padB.plan.push({
      id: `pl-b-${i}`,
      text: `B marker ${i}`,
      spentCalls: 0,
      startTurn: 0,
      doneTurn: 0,
      startTotalCalls: 0,
    });
    saves.push(saveScratchpadToDisk(padA), saveScratchpadToDisk(padB));
  }
  await Promise.all(saves);

  // Lock acquisition order is not FIFO, so the surviving checkpoint of each
  // session is whichever of ITS OWN saves landed last - never the other
  // session's, which is the property under test.
  const loadedA = await loadScratchpadFromDisk(slug, "session-a");
  const loadedB = await loadScratchpadFromDisk(slug, "session-b");
  assert.match(
    loadedA?.goal ?? "",
    /^A-concurrent-[0-7]$/,
    `A loads only its own checkpoints, got goal: ${loadedA?.goal}`,
  );
  assert.match(
    loadedB?.goal ?? "",
    /^B-concurrent-[0-7]$/,
    `B loads only its own checkpoints, got goal: ${loadedB?.goal}`,
  );
  assert.match(
    loadedA.key_learnings[0]?.content ?? "",
    /^A marker [0-7]$/,
    "A's learnings stay with A",
  );
  assert.match(loadedB.plan[0]?.text ?? "", /^B marker [0-7]$/, "B's plan steps stay with B");
  assert.ok(
    !loadedA.plan.some((step) => /^B marker/.test(step.text)),
    "A must not contain B's plan steps",
  );
  assert.ok(
    !loadedB.key_learnings.some((l) => /^A marker/.test(l.content)),
    "B must not contain A's learnings",
  );
});

// -- (b) fresh session never adopts legacy cross-session state ---------------

function seedLegacyForeignState(cwd, { latestJson }) {
  const slug = projectSlugFromCwd(cwd);
  const dir = join(BRAID_HOME, "scratchpads", slug);
  mkdirSync(dir, { recursive: true });
  const foreign = createScratchpad("legacy foreign goal", slug);
  foreign.key_learnings = [
    {
      id: "lrn-foreign",
      content: "legacy foreign unpersisted learning",
      category: "pattern",
      scope: [],
      added_at: Date.now(),
      persisted: false,
    },
  ];
  if (latestJson) {
    writeFileSync(join(dir, "latest.json"), JSON.stringify(foreign), "utf-8");
  } else {
    writeFileSync(
      join(dir, "events.jsonl"),
      JSON.stringify({ ts: Date.now(), state: foreign }) + "\n",
      "utf-8",
    );
  }
  return slug;
}

async function emitCompact(pi, ctx) {
  resetWakeGateForTests();
  resetTurnDedup();
  clearAllBuckets();
  registerWakeGate(pi);
  registerSessionCompactHandler(pi);
  const state = getState(ctx);
  state.enforcementActive = true;
  state.autoResumeAfterCompaction = true;
  state.lastTurnWasNaturalStop = false;
  const before = pi.sent.length;
  await pi._emit(
    {
      type: "session_compact",
      reason: "manual",
      willRetry: false,
      compactionEntry: { id: "c1", summary: "test" },
      fromExtension: true,
    },
    ctx,
  );
  await waitForDelivery(pi.sent, { from: before });
  return pi.sent.slice(before);
}

await test("(b1) session C ignores legacy events.jsonl and latest.json on disk", async () => {
  const cwdEvents = mkdtempSync(join(tmpdir(), "scratch-iso-legacy-events-"));
  const slugEvents = seedLegacyForeignState(cwdEvents, { latestJson: false });
  const cwdLatest = mkdtempSync(join(tmpdir(), "scratch-iso-legacy-latest-"));
  const slugLatest = seedLegacyForeignState(cwdLatest, { latestJson: true });

  for (const [cwd, slug, sessionId] of [
    [cwdEvents, slugEvents, "session-c-events"],
    [cwdLatest, slugLatest, "session-c-latest"],
  ]) {
    const direct = await loadScratchpadFromDisk(slug, sessionId);
    assert.equal(direct, null, `a fresh session must load no legacy pad (${slug})`);

    const pi = makeFakePi();
    scratchpadExtension(pi);
    const tool = pi.tools.get("scratchpad");
    const ctx = makeCtx(cwd, sessionId);
    const text = textOf(await runPad(tool, ctx, { action: "read" }));
    assert.doesNotMatch(
      text,
      /legacy foreign/,
      `fresh session must not see foreign state:\n${text}`,
    );
    assert.doesNotMatch(text, /legacy foreign goal/, "fresh session must not see foreign goal");
    const cache = getExtensionState(ctx, "scratchpad-cache", () => ({ pad: null }));
    assert.ok(cache.pad, "tool created this session's own pad");
    assert.equal(cache.sessionId, sessionId, "cache is bound to this session");
    assert.equal(cache.pad.goal !== "legacy foreign goal", true, "pad goal is not the foreign one");
    assert.equal(cache.pad.key_learnings.length, 0, "pad carries no foreign learnings");
  }
});

await test("(b2) session_compact emits no Persist-them-now whisper for foreign legacy learnings", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "scratch-iso-legacy-compact-"));
  seedLegacyForeignState(cwd, { latestJson: false });
  const pi = makeFakePi();
  scratchpadExtension(pi);
  const tool = pi.tools.get("scratchpad");
  const ctx = makeCtx(cwd, "session-c-compact");
  await runPad(tool, ctx, { action: "read" });

  const after = await emitCompact(pi, ctx);
  assert.ok(after.length >= 1, "the re-orientation whisper still arrives");
  for (const entry of after) {
    const body = bodyOf(entry);
    assert.doesNotMatch(
      body,
      /not yet persisted|Persist them now|remain in scratchpad/,
      `compact must not announce foreign learnings:\n${body}`,
    );
  }

  // Defense in depth: a cache whose pad is bound to ANOTHER session is skipped
  // even if its learnings are unpersisted, while a pad with no binding at all
  // is unknown provenance and is skipped too.
  for (const foreignPad of [
    {
      goal: "other",
      sessionId: "session-someone-else",
      key_learnings: [{ content: "foreign cached learning", persisted: false }],
    },
    {
      goal: "unbound",
      key_learnings: [{ content: "unbound cached learning", persisted: false }],
    },
  ]) {
    const pi2 = makeFakePi();
    const ctx2 = makeCtx(cwd, "session-c-defense");
    getExtensionState(ctx2, "scratchpad-cache", () => ({ pad: null })).pad = foreignPad;
    const sent2 = await emitCompact(pi2, ctx2);
    for (const entry of sent2) {
      const body = bodyOf(entry);
      assert.doesNotMatch(
        body,
        /not yet persisted|Persist them now|remain in scratchpad/,
        `compact must skip a pad not bound to this session:\n${body}`,
      );
    }
  }
});

// -- (c) a session still reloads and whispers its OWN learnings -------------

await test("(c) session A reloads its own learnings and whispers its own unpersisted ones", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "scratch-iso-own-"));
  const slug = projectSlugFromCwd(cwd);
  const pi = makeFakePi();
  scratchpadExtension(pi);
  const tool = pi.tools.get("scratchpad");

  const ctxA1 = makeCtx(cwd, "session-own-a");
  await runPad(tool, ctxA1, { action: "set_goal", text: "own goal that must survive" });
  await runPad(tool, ctxA1, {
    action: "add_learning",
    category: "pattern",
    content: "own unpersisted learning",
  });
  await flushPendingScratchpadWrites();

  // Cache miss: a fresh context for the same session id.
  const ctxA2 = makeCtx(cwd, "session-own-a");
  const reloadedText = textOf(await runPad(tool, ctxA2, { action: "read" }));
  assert.match(reloadedText, /own goal that must survive/, "session A reloads its own goal");
  assert.match(reloadedText, /own unpersisted learning/, "session A reloads its own learning");

  const cache = getExtensionState(ctxA2, "scratchpad-cache", () => ({ pad: null }));
  assert.equal(cache.sessionId, "session-own-a", "cache is bound to session A");
  assert.equal(cache.pad.sessionId, "session-own-a", "pad is bound to session A");

  const stored = await loadScratchpadFromDisk(slug, "session-own-a");
  assert.equal(stored?.goal, "own goal that must survive");
  assert.ok(
    stored.key_learnings.some((l) => l.content === "own unpersisted learning" && !l.persisted),
    "own unpersisted learning persisted on disk for this session",
  );
  const sessionFile = join(
    BRAID_HOME,
    "scratchpads",
    slug,
    "events-session-own-a.jsonl",
  );
  assert.ok(existsSync(sessionFile), "the checkpoint landed in this session's own log");

  const after = await emitCompact(pi, ctxA2);
  const bodies = after.map(bodyOf);
  const learningWhisper = bodies.find((b) => b.includes("own unpersisted learning"));
  assert.ok(
    learningWhisper && learningWhisper.includes("remain in scratchpad"),
    `session A must be told its own unpersisted learning remains in scratchpad; got:\n${bodies.join("\n---\n")}`,
  );
  assert.ok(
    !learningWhisper.includes('tags=["pattern", "session"]') &&
      !learningWhisper.includes('memory_store(content='),
    "compact must not instruct a long-term memory_store call with a session tag",
  );
  assert.ok(
    bodies.some((b) => b.includes("Re-orient")),
    "the re-orientation whisper still arrives",
  );
});

console.log(`\n# tests ${passed + failed}\n# pass ${passed}\n# fail ${failed}`);
process.exit(failed === 0 ? 0 : 1);
