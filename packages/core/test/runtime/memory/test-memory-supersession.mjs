/**
 * Fixture tests (memory supersession, semantic store):
 *
 * A memory store that can only append returns two equally live facts that
 * disagree: the older "the mechanism is inert, fix it" row and the later
 * "that fix was deliberately reverted" row both match the same query, and
 * whichever ranks first is what the next seat believes. Supersession is the
 * store's way to say one fact retired another.
 *
 * Behaviors pinned here:
 *  (a) A memory can name the one it supersedes. Default recall returns only the
 *      live one; `includeSuperseded` returns the retired one too, which is the
 *      control proving the query matches it and the exclusion is what hid it.
 *  (b) The same content, written without supersession, is recalled - so a red
 *      in (a) means the exclusion broke, not that the query changed.
 *  (c) The exclusion reaches the prompt path (`getMemoryForPrompt`) and the
 *      listing (`formatMemoryEntry` marks RETIRED instead of going silent).
 *  (d) An exact duplicate write is refused and names the original id, even for
 *      error/goal types that the similarity gate stores unconditionally.
 *  (e) Merge-on-write cannot clear a retirement marker with a stale snapshot.
 *  (f) The marker survives a reload from disk, and a legacy `{entries: [...]}`
 *      store still loads with the new fields absent.
 *  (g) The memory tools surface the retirement: recall_search prints a
 *      "Retired by supersession" note and memory_store reports what it retired.
 *
 * Isolation: HOME and BRAID_HOME are pinned to a fresh tmpdir before the dist
 * imports, and the store path is asserted under that root, so a run can never
 * read or write the live braid tree.
 *
 * Run: node test/runtime/memory/test-memory-supersession.mjs
 */

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";

const FAKE_ROOT = mkdtempSync(join(tmpdir(), "memory-supersession-test-"));
process.env.HOME = FAKE_ROOT;
process.env.BRAID_HOME = join(FAKE_ROOT, ".pi", "agent", "braid");
mkdirSync(join(process.env.BRAID_HOME, "memory"), { recursive: true });
writeFileSync(join(FAKE_ROOT, ".pi", "agent", "settings.json"), "{}\n");

const { CognitiveMemory } = await import("../../../dist/lib/memory/index.js");
const { mergeStores } = await import("../../../dist/lib/memory/store-merge.js");
const { formatMemoryEntry } = await import("../../../dist/lib/memory/utils.js");
const { semanticMemoryFilePath } = await import("../../../dist/lib/config/braid-paths.js");
const { createMemoryTool } = await import(
  "../../../dist/extensions/memory/memory-agent-bridge/memory-tool.js"
);
const { createMemoryStoreTool } = await import(
  "../../../dist/extensions/memory/memory-agent-bridge/memory-store-tool.js"
);

const STORE_PATH = semanticMemoryFilePath();
assert.ok(
  STORE_PATH.startsWith(FAKE_ROOT),
  `semantic store must resolve under the tmp root, got ${STORE_PATH}`,
);

/** Content is unique per call: the store refuses near-duplicates. */
let seq = 0;
function uid() {
  seq += 1;
  return `f${seq}x${Math.random().toString(36).slice(2, 10)}`;
}

const QUERY = "tool profile mechanism inert fix regression";

const OLD_CONTENT = () =>
  `tool profile mechanism is inert ${uid()}: applyProfile lean is overwritten at request build, ` +
  `so every session exposes the full tool surface and the restriction never lands`;
const NEW_CONTENT = () =>
  `tool profile mechanism correction ${uid()}: the lean restriction was deliberately reverted, ` +
  `born-on-lean left dispatch sessions without orchestrate, so the regression is the fix itself`;

describe("memory supersession", () => {
  let cm;

  beforeEach(() => {
    rmSync(STORE_PATH, { force: true });
    cm = new CognitiveMemory();
  });

  it("retires a contradicted memory from recall and says so when asked", async () => {
    const oldEntry = await cm.store(OLD_CONTENT(), "error", { importance: 0.9 });
    const newEntry = await cm.store(NEW_CONTENT(), "error", {
      importance: 0.8,
      supersedes: [oldEntry.id],
    });

    assert.equal(cm.getByIdSync(oldEntry.id).supersededBy, newEntry.id);
    assert.deepEqual(newEntry.supersedes, [oldEntry.id]);
    // Retired rows keep their content: the record is still readable.
    assert.equal(cm.getByIdSync(oldEntry.id).content, oldEntry.content);

    const live = await cm.recall(QUERY, { limit: 10 });
    assert.ok(
      live.some((r) => r.memory.id === newEntry.id),
      "the correction is recalled",
    );
    assert.ok(
      !live.some((r) => r.memory.id === oldEntry.id),
      "the superseded memory is excluded by default",
    );

    // Control: the same query does match the retired row when the flag asks
    // for it, so the exclusion - not the query - is what removed it above.
    const all = await cm.recall(QUERY, { limit: 10, includeSuperseded: true });
    assert.ok(
      all.some((r) => r.memory.id === oldEntry.id),
      "includeSuperseded returns the retired row: it matches the query",
    );
    assert.ok(all.some((r) => r.memory.id === newEntry.id));
  });

  it("control: identical content written without supersession is recalled", async () => {
    const content = OLD_CONTENT();
    const entry = await cm.store(content, "error", { importance: 0.9 });
    const res = await cm.recall(QUERY, { limit: 10 });
    assert.ok(
      res.some((r) => r.memory.id === entry.id),
      "a non-superseded row with the same shape is returned by the same query",
    );
  });

  it("keeps retired rows out of the prompt path but visible in the listing", async () => {
    const oldEntry = await cm.store(OLD_CONTENT(), "error", { importance: 0.9 });
    const newEntry = await cm.store(NEW_CONTENT(), "error", {
      importance: 0.8,
      supersedes: [oldEntry.id],
    });

    const forPrompt = cm.getMemoryForPrompt(10);
    assert.ok(!forPrompt.some((m) => m.id === oldEntry.id), "prompt path skips the retired row");
    assert.ok(forPrompt.some((m) => m.id === newEntry.id));

    const listed = cm.getAll(10).find((m) => m.id === oldEntry.id);
    assert.ok(listed, "the listing still carries the retired row");
    assert.match(formatMemoryEntry(listed), new RegExp(`\\[RETIRED by ${oldEntry.supersededBy}\\]`));
  });

  it("refuses an exact duplicate write and names the original id", async () => {
    const content = `duplicate fact under two identities ${uid()}: the poller holds one offset`;
    const first = await cm.store(content, "insight");

    await assert.rejects(
      () => cm.store(content, "error"),
      (err) => {
        assert.match(err.message, new RegExp(first.id));
        return true;
      },
      "a duplicate under another type is refused, naming the original",
    );

    await assert.rejects(
      () => cm.store(`  ${content.replace(": ", ":   ")}  `, "insight"),
      (err) => {
        assert.match(err.message, new RegExp(first.id));
        return true;
      },
      "whitespace differences do not make a second identity",
    );
    assert.equal(cm.getAll(10).filter((m) => m.content.includes("poller holds one offset")).length, 1);
  });

  it("cannot be un-retired by a stale writer's merge", () => {
    const base = {
      id: "mem-merge-control",
      content: "a fact two processes both hold",
      type: "insight",
      tags: [],
      timestamp: 1,
      accessCount: 0,
      lastAccessed: 1,
      importance: 0.5,
      utility: 0.5,
    };
    const disk = {
      version: 1,
      memories: [{ ...base, supersededBy: "mem-newer" }],
      lastConsolidation: 0,
      turnCount: 0,
    };
    const staleLocal = { version: 1, memories: [{ ...base }], lastConsolidation: 0, turnCount: 0 };
    const merged = mergeStores(disk, staleLocal);
    assert.equal(merged.memories[0].supersededBy, "mem-newer");
  });

  it("survives a reload from disk, and a legacy entries store still loads", async () => {
    const oldEntry = await cm.store(OLD_CONTENT(), "error", { importance: 0.9 });
    const newEntry = await cm.store(NEW_CONTENT(), "error", {
      importance: 0.8,
      supersedes: [oldEntry.id],
    });

    const reloaded = new CognitiveMemory();
    await reloaded.init();
    assert.equal(reloaded.getByIdSync(oldEntry.id).supersededBy, newEntry.id);
    assert.equal(reloaded.getByIdSync(oldEntry.id).content, oldEntry.content);
    const live = await reloaded.recall(QUERY, { limit: 10 });
    assert.ok(!live.some((r) => r.memory.id === oldEntry.id), "exclusion holds after reload");

    // Legacy shape: `{entries: [...]}` with no supersession fields at all.
    rmSync(STORE_PATH, { force: true });
    writeFileSync(
      STORE_PATH,
      JSON.stringify({
        entries: [
          {
            id: "mem-legacy-control",
            content: "legacy insight about the tool profile mechanism",
            category: "insight",
            tags: [],
            timestamp: Date.now(),
            utility: 0.5,
          },
        ],
        lastConsolidation: 0,
        turnCount: 0,
      }),
    );
    const legacy = new CognitiveMemory();
    await legacy.init();
    const loaded = legacy.getByIdSync("mem-legacy-control");
    assert.ok(loaded, "legacy entry loads");
    assert.equal(loaded.supersededBy, undefined);
    assert.equal(loaded.supersedes, undefined);
  });

  it("memory tools report the retirement instead of hiding it", async () => {
    const storeTool = createMemoryStoreTool(cm, null, () => {});
    const memoryTool = createMemoryTool(cm, null, () => {});

    const oldEntry = await cm.store(OLD_CONTENT(), "error", { importance: 0.9 });
    const storeRes = await storeTool.execute(
      "t-store",
      { content: NEW_CONTENT(), memoryType: "error", supersedes: [oldEntry.id] },
      null,
      null,
      undefined,
    );
    const storeText = storeRes.content.map((c) => c.text).join("\n");
    assert.match(storeText, /Retired 1 memory/);
    assert.match(storeText, new RegExp(oldEntry.id));
    assert.deepEqual(storeRes.details.superseded, [oldEntry.id]);

    const recallRes = await memoryTool.execute(
      "t-recall",
      { action: "recall_search", query: QUERY, limit: 5 },
      null,
      null,
      undefined,
    );
    const recallText = recallRes.content.map((c) => c.text).join("\n");
    assert.match(recallText, /Retired by supersession \(excluded from answers\)/);
    assert.match(recallText, new RegExp(`${oldEntry.id} \\(superseded by`));
    assert.deepEqual(
      recallRes.details.retired.map((r) => r.id),
      [oldEntry.id],
    );
    // The retired row appears only in the retirement note, never as an answer.
    const oldIdLines = recallText.split("\n").filter((line) => line.includes(oldEntry.id));
    assert.ok(oldIdLines.length > 0, "the retirement note names the row");
    assert.ok(
      oldIdLines.every((line) => line.startsWith("Retired by supersession")),
      `retired row leaked into the answers: ${oldIdLines.join(" | ")}`,
    );
  });

  it("refuses a supersedes id that does not resolve", async () => {
    await assert.rejects(
      () => cm.store(NEW_CONTENT(), "error", { supersedes: ["mem-no-such-id"] }),
      /Unknown supersedes id: mem-no-such-id/,
    );
    assert.equal(cm.getAll(10).length, 0, "nothing was stored");
  });
});
