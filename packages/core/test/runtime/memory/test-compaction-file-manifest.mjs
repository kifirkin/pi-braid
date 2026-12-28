/**
 * Compaction file manifests and utilityModel summarizer routing.
 *
 * Contracts pinned here:
 *   1. collectCompactionFileDetails mirrors pi-core's file tracking: `read`
 *      calls go to readFiles, `edit`/`write` calls go to modifiedFiles, a file
 *      both read and modified appears only in modifiedFiles, prior compaction
 *      details are carried forward, and malformed input never throws.
 *   2. A deterministic cut lands non-empty details.readFiles / modifiedFiles
 *      from the messages it dropped.
 *   3. summarizeSpanInChunks uses the configured utilityModel role when set.
 *   4. When the utilityModel fails every chunk, the run falls back freshly to
 *      ctx.model and marks usedFallbackModel.
 *   5. With utilityModel unset, ctx.model summarizes (unchanged default).
 *
 * Run: node test/runtime/memory/test-compaction-file-manifest.mjs
 */

import { after, test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "compaction-manifest-home-"));
process.env.HOME = FAKE_HOME;
process.env.PI_CODING_AGENT_DIR = join(FAKE_HOME, ".pi", "agent");
mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "settings.json"), JSON.stringify({}));

const HERE = dirname(fileURLToPath(import.meta.url));
const D = join(HERE, "..", "..", "..", "dist");
const HANDLERS = join(D, "extensions/memory/context-manager/handlers");

const { collectCompactionFileDetails } = await import(join(HANDLERS, "compaction-file-manifest.js"));
const { buildDeterministicCut } = await import(join(HANDLERS, "compaction-boundary.js"));
const { summarizeSpanInChunks, createChunkSummaryRunCache, __setChunkRetrySleepForTest } =
  await import(join(HANDLERS, "compaction-chunked.js"));
const { __setCompleteSimpleForTest, __resetRateLimitCooldownForTest } = await import(
  join(D, "lib/ai/llm-call.js")
);
const { getCustomModelKeys, UTILITY_MODEL_KEY } = await import(
  join(D, "lib/state/global-state.js")
);

const USAGE = { input: 10, output: 5, totalTokens: 15, cacheRead: 0, cacheWrite: 0 };

after(() => {
  __setCompleteSimpleForTest(null);
  __setChunkRetrySleepForTest(null);
  getCustomModelKeys().delete(UTILITY_MODEL_KEY);
  rmSync(FAKE_HOME, { recursive: true, force: true });
});

test("collectCompactionFileDetails mirrors pi-core file tracking and carries prior details", () => {
  const span = [
    {
      role: "assistant",
      content: [
        { type: "text", text: "reading and editing" },
        { type: "toolCall", name: "read", arguments: { path: "/repo/src/b.ts" } },
        { type: "toolCall", name: "edit", arguments: { path: "/repo/src/c.ts" } },
        { type: "toolCall", name: "read", arguments: { path: "/repo/src/c.ts" } },
        { type: "toolCall", name: "read", arguments: { path: 42 } },
        null,
      ],
    },
    {
      role: "toolResult",
      nestedCalls: {
        calls: [
          { name: "read", arguments: { path: "/repo/AGENTS.md" } },
          { name: "write", arguments: { path: "/repo/src/e.ts" } },
        ],
      },
    },
    { role: "user", content: "no file calls here" },
  ];
  const priorDetails = {
    readFiles: ["/repo/AGENTS.md", "/repo/src/prior-read.ts"],
    modifiedFiles: ["/repo/src/prior-mod.ts"],
  };

  const fromSpan = collectCompactionFileDetails([], span);
  assert.deepEqual(fromSpan.readFiles, ["/repo/AGENTS.md", "/repo/src/b.ts"]);
  assert.deepEqual(fromSpan.modifiedFiles, ["/repo/src/c.ts", "/repo/src/e.ts"]);
  assert.ok(!fromSpan.readFiles.includes("/repo/src/c.ts"), "read+edited file only in modifiedFiles");

  const withPrior = collectCompactionFileDetails([], span, { previousDetails: priorDetails });
  assert.deepEqual(withPrior.readFiles, [
    "/repo/AGENTS.md",
    "/repo/src/b.ts",
    "/repo/src/prior-read.ts",
  ]);
  assert.deepEqual(withPrior.modifiedFiles, [
    "/repo/src/c.ts",
    "/repo/src/e.ts",
    "/repo/src/prior-mod.ts",
  ]);

  const branch = [
    { id: "m1", type: "message", message: { role: "user", content: "hi" } },
    {
      id: "c1",
      type: "compaction",
      summary: "old",
      details: { readFiles: ["/repo/AGENTS.md"], modifiedFiles: ["/repo/src/old.ts"] },
    },
  ];
  const fromBranch = collectCompactionFileDetails(branch, span);
  assert.deepEqual(fromBranch.readFiles, ["/repo/AGENTS.md", "/repo/src/b.ts"]);
  assert.deepEqual(fromBranch.modifiedFiles, ["/repo/src/c.ts", "/repo/src/e.ts", "/repo/src/old.ts"]);

  // Malformed inputs never throw and yield empty lists.
  assert.deepEqual(collectCompactionFileDetails(null, [null, 42, { role: "assistant", content: "x" }]), {
    readFiles: [],
    modifiedFiles: [],
  });
  assert.deepEqual(
    collectCompactionFileDetails([{ type: "compaction", details: { readFiles: "bad" } }], undefined),
    { readFiles: [], modifiedFiles: [] },
  );
});

let seq = 0;
function makeCutCtx(branch) {
  const sessionId = `manifest-cut-${++seq}`;
  return {
    cwd: "/tmp/test",
    mode: "test",
    hasUI: false,
    model: { id: "m", provider: "p", contextWindow: 200_000 },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => join(FAKE_HOME, `${sessionId}.jsonl`),
      getLeafId: () => "leaf",
      getBranch: () => branch,
    },
  };
}

test("deterministic cut carries the dropped span's file manifest in details", () => {
  const branch = [
    {
      id: "e0",
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc0", name: "read", arguments: { path: "/repo/AGENTS.md" } },
          { type: "toolCall", id: "tc1", name: "edit", arguments: { path: "/repo/src/cut.ts" } },
        ],
      },
    },
  ];
  for (let i = 1; i < 60; i++) {
    branch.push({
      id: `e${i}`,
      type: "message",
      message: { role: i % 2 ? "assistant" : "user", content: [{ type: "text", text: `line ${i}` }] },
    });
  }
  const cut = buildDeterministicCut(makeCutCtx(branch), { tokensBefore: 9000, keepRecentTokens: 20 });
  assert.ok(cut, "deterministic cut produced");
  assert.ok(cut.compaction.details.readFiles.includes("/repo/AGENTS.md"));
  assert.ok(cut.compaction.details.modifiedFiles.includes("/repo/src/cut.ts"));
  assert.deepEqual(cut.compaction.details.modifiedFiles, ["/repo/src/cut.ts"]);
});

const UTIL_MODEL = {
  id: "utility-model",
  provider: "utility-provider",
  api: "anthropic-messages",
  contextWindow: 128000,
  maxTokens: 8192,
  input: ["text"],
};
const SESSION_MODEL = {
  id: "session-model",
  provider: "session-provider",
  api: "anthropic-messages",
  contextWindow: 128000,
  maxTokens: 8192,
  reasoning: true,
  input: ["text"],
};

function makeChunkCtx() {
  const catalog = [UTIL_MODEL, SESSION_MODEL];
  return {
    cwd: "/tmp/test",
    mode: "test",
    hasUI: false,
    model: SESSION_MODEL,
    modelRegistry: {
      find: (provider, id) => catalog.find((m) => m.provider === provider && m.id === id),
      getAll: () => catalog,
      getAvailable: () => catalog,
      getApiKeyForProvider: async (provider) => `key-${provider}`,
    },
    sessionManager: {
      getSessionFile: () => join(FAKE_HOME, "chunk.jsonl"),
      getSessionId: () => "chunk",
      getLeafId: () => "leaf",
      getBranch: () => [],
    },
  };
}

function makeSpan() {
  return [
    { role: "user", content: [{ type: "text", text: "fix the compaction manifest" }] },
    { role: "assistant", content: [{ type: "text", text: "working on it" }] },
    { role: "user", content: [{ type: "text", text: "continue" }] },
  ];
}

function stubModelCalls(replyFor) {
  const calls = [];
  __setCompleteSimpleForTest(async (model) => {
    calls.push({ provider: model.provider, id: model.id });
    const reply = replyFor(model);
    if (reply.error) {
      return { content: [], stopReason: "error", errorMessage: reply.error, usage: USAGE };
    }
    return {
      content: [{ type: "text", text: reply.text }],
      stopReason: "end_turn",
      usage: USAGE,
    };
  });
  return calls;
}

test("utilityModel configured: chunk calls route to the utility model", async () => {
  __setChunkRetrySleepForTest(async () => {});
  __resetRateLimitCooldownForTest();
  try {
    getCustomModelKeys().set(UTILITY_MODEL_KEY, "utility-provider/utility-model");
    const calls = stubModelCalls(() => ({ text: "UTILITY-CHUNK-SUMMARY" }));
    const result = await summarizeSpanInChunks({
      ctx: makeChunkCtx(),
      span: makeSpan(),
      logPrefix: "manifest-utility",
      runCache: createChunkSummaryRunCache(),
    });
    assert.ok(!("error" in result), `expected summary, got ${JSON.stringify(result)}`);
    assert.ok(calls.length > 0 && calls.every((c) => c.provider === "utility-provider"));
    assert.match(result.summary, /UTILITY-CHUNK-SUMMARY/);
    assert.equal(result.usedFallbackModel, undefined);
    assert.equal(result.modelSummarizedChunks, 1);
  } finally {
    getCustomModelKeys().delete(UTILITY_MODEL_KEY);
    __setCompleteSimpleForTest(null);
  }
});

test("utilityModel failing every chunk falls back to the session model", async () => {
  __setChunkRetrySleepForTest(async () => {});
  __resetRateLimitCooldownForTest();
  try {
    getCustomModelKeys().set(UTILITY_MODEL_KEY, "utility-provider/utility-model");
    const calls = stubModelCalls((model) =>
      model.provider === "utility-provider"
        ? { error: "connection reset by peer" }
        : { text: "SESSION-FALLBACK-SUMMARY" },
    );
    const result = await summarizeSpanInChunks({
      ctx: makeChunkCtx(),
      span: makeSpan(),
      logPrefix: "manifest-utility-fallback",
      runCache: createChunkSummaryRunCache(),
    });
    assert.ok(!("error" in result), `expected summary, got ${JSON.stringify(result)}`);
    assert.ok(
      calls.some((c) => c.provider === "utility-provider"),
      "utility model was tried first",
    );
    assert.equal(calls.at(-1).provider, "session-provider", "session model finished the run");
    assert.equal(result.usedFallbackModel, true);
    assert.match(result.summary, /SESSION-FALLBACK-SUMMARY/);
    assert.doesNotMatch(result.summary, /deterministic extract/);
  } finally {
    getCustomModelKeys().delete(UTILITY_MODEL_KEY);
    __setCompleteSimpleForTest(null);
  }
});

test("utilityModel unset: session model summarizes unchanged", async () => {
  __setChunkRetrySleepForTest(async () => {});
  __resetRateLimitCooldownForTest();
  try {
    getCustomModelKeys().delete(UTILITY_MODEL_KEY);
    const calls = stubModelCalls(() => ({ text: "SESSION-DEFAULT-SUMMARY" }));
    const result = await summarizeSpanInChunks({
      ctx: makeChunkCtx(),
      span: makeSpan(),
      logPrefix: "manifest-default",
      runCache: createChunkSummaryRunCache(),
    });
    assert.ok(!("error" in result), `expected summary, got ${JSON.stringify(result)}`);
    assert.ok(calls.length > 0 && calls.every((c) => c.provider === "session-provider"));
    assert.match(result.summary, /SESSION-DEFAULT-SUMMARY/);
    assert.equal(result.usedFallbackModel, undefined);
  } finally {
    __setCompleteSimpleForTest(null);
  }
});
