/**
 * Legacy compaction paths carry the dropped span's file manifest.
 *
 * Contracts pinned here:
 *   1. resolveOperatorSlide populates details.readFiles / modifiedFiles from
 *      the entries its cut drops.
 *   2. resolveRangeArchiveCompaction's deterministic range fallback populates
 *      the manifest from the declared span instead of empty arrays.
 *   3. trySummaryCapRecovery's non-partial path populates the manifest from
 *      prep.messagesToSummarize instead of empty arrays.
 *
 * Run: node test/runtime/memory/test-compaction-legacy-manifest.mjs
 */

import { after, test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "compaction-legacy-manifest-home-"));
process.env.HOME = FAKE_HOME;
process.env.PI_CODING_AGENT_DIR = join(FAKE_HOME, ".pi", "agent");
mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "settings.json"), JSON.stringify({}));

const HERE = dirname(fileURLToPath(import.meta.url));
const D = join(HERE, "..", "..", "..", "dist");
const HANDLERS = join(D, "extensions/memory/context-manager/handlers");

const { resolveOperatorSlide } = await import(join(HANDLERS, "compaction-before-stages.js"));
const { resolveRangeArchiveCompaction } = await import(join(HANDLERS, "compaction-range.js"));
const { trySummaryCapRecovery } = await import(join(HANDLERS, "compaction-recovery.js"));
const { getCmState } = await import(join(HANDLERS, "shared.js"));
const { __setChunkRetrySleepForTest } = await import(join(HANDLERS, "compaction-chunked.js"));
const { __setCompleteSimpleForTest, __resetRateLimitCooldownForTest } = await import(
  join(D, "lib/ai/llm-call.js")
);

const UTIL_MODEL = {
  id: "utility-model",
  provider: "utility-provider",
  api: "anthropic-messages",
  contextWindow: 128000,
  maxTokens: 8192,
  input: ["text"],
};

let seq = 0;
function makeCtx(branch, { apiKey = "key-utility-provider" } = {}) {
  const sessionId = `legacy-manifest-${++seq}`;
  const catalog = [UTIL_MODEL];
  return {
    cwd: "/tmp/test",
    mode: "test",
    hasUI: false,
    model: UTIL_MODEL,
    modelRegistry: {
      find: (provider, id) => catalog.find((m) => m.provider === provider && m.id === id),
      getAll: () => catalog,
      getAvailable: () => catalog,
      getApiKeyForProvider: async () => apiKey,
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => join(FAKE_HOME, `${sessionId}.jsonl`),
      getLeafId: () => "leaf",
      getBranch: () => branch,
    },
  };
}

const USAGE = { input: 10, output: 5, totalTokens: 15, cacheRead: 0, cacheWrite: 0 };

after(() => {
  __setCompleteSimpleForTest(null);
  __setChunkRetrySleepForTest(null);
  __resetRateLimitCooldownForTest();
  rmSync(FAKE_HOME, { recursive: true, force: true });
});

test("resolveOperatorSlide populates the manifest from the dropped span", () => {
  const branch = [
    {
      id: "e0",
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc0", name: "read", arguments: { path: "/repo/AGENTS.md" } },
          { type: "toolCall", id: "tc1", name: "edit", arguments: { path: "/repo/src/slide.ts" } },
        ],
      },
    },
    { id: "e1", type: "message", message: { role: "user", content: "continue" } },
    { id: "e2", type: "message", message: { role: "assistant", content: "kept 1" } },
    { id: "e3", type: "message", message: { role: "user", content: "kept 2" } },
  ];
  const ctx = makeCtx(branch);
  getCmState(ctx).slideMode = {
    active: true,
    cutEntryId: "e2",
    keepCount: 2,
    droppedCount: 2,
    timestamp: Date.now(),
  };
  const out = resolveOperatorSlide(ctx, { tokensBefore: 100 }, true);
  assert.ok(out && out.compaction, "slide result produced");
  assert.ok(out.compaction.details.readFiles.includes("/repo/AGENTS.md"));
  assert.deepEqual(out.compaction.details.modifiedFiles, ["/repo/src/slide.ts"]);
  assert.ok(!out.compaction.details.readFiles.includes("/repo/src/slide.ts"));
});

test("resolveRangeArchiveCompaction fallback populates the manifest from the declared span", async () => {
  __resetRateLimitCooldownForTest();
  try {
    const branch = [
      {
        id: "e0",
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "tc0", name: "read", arguments: { path: "/repo/README.md" } },
            { type: "toolCall", id: "tc1", name: "write", arguments: { path: "/repo/src/range.ts" } },
          ],
        },
      },
    ];
    for (let i = 1; i <= 15; i++) {
      branch.push({
        id: `e${i}`,
        type: "message",
        message: { role: i % 2 ? "user" : "assistant", content: `msg ${i}` },
      });
    }
    const ctx = makeCtx(branch);
    const cmState = getCmState(ctx);
    cmState.cancelSource = "watchdog";
    cmState.rangeMode = {
      active: true,
      startIndex: 0,
      endIndex: 15,
      topic: "legacy manifest",
      summary: "anchor summary",
      firstKeptEntryId: undefined,
    };
    const prep = { tokensBefore: 9000, turnPrefixMessages: [], messagesToSummarize: [] };
    const out = await resolveRangeArchiveCompaction({}, ctx, { reason: "manual" }, prep);
    assert.ok(out && out.compaction, "range fallback result produced");
    assert.ok(out.compaction.details.readFiles.includes("/repo/README.md"));
    assert.deepEqual(out.compaction.details.modifiedFiles, ["/repo/src/range.ts"]);
  } finally {
    __setCompleteSimpleForTest(null);
  }
});

test("trySummaryCapRecovery populates the manifest from prep.messagesToSummarize", async () => {
  __setChunkRetrySleepForTest(async () => {});
  __resetRateLimitCooldownForTest();
  __setCompleteSimpleForTest(async () => ({
    content: [{ type: "text", text: "RECOVERED SUMMARY" }],
    stopReason: "end_turn",
    usage: USAGE,
  }));
  try {
    const span = [
      { role: "user", content: [{ type: "text", text: "fix the compaction manifest" }] },
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc0", name: "read", arguments: { path: "/repo/AGENTS.md" } },
          { type: "toolCall", id: "tc1", name: "edit", arguments: { path: "/repo/src/recovery.ts" } },
          { type: "text", text: "done" },
        ],
      },
    ];
    const branch = span.map((message, i) => ({ id: `e${i}`, type: "message", message }));
    const ctx = makeCtx(branch);
    const cmState = getCmState(ctx);
    cmState.compactionRetryActive = true;
    cmState.pendingSummaryCapRecovery = { attempt: 1, armedAt: Date.now() };
    const prep = { firstKeptEntryId: "e1", tokensBefore: 1000, messagesToSummarize: span };
    const out = await trySummaryCapRecovery({}, ctx, { reason: "manual" }, prep);
    assert.ok(out && out.compaction, "recovery result produced");
    assert.ok(out.compaction.details.readFiles.includes("/repo/AGENTS.md"));
    assert.deepEqual(out.compaction.details.modifiedFiles, ["/repo/src/recovery.ts"]);
  } finally {
    __setCompleteSimpleForTest(null);
  }
});
