/**
 * Chunk planner on serialized sizes and bounded partial-prefix progress:
 *   - 4,500-message span with raw base64 images and big tool results plans
 *     non-null <=16 chunks (never null from raw base64 size).
 *   - Two successive partial native compactions summarize ONLY live-context
 *     messages after the prior kept boundary, advance monotonically, never
 *     split a tool batch, and leave every unsummarized remainder message live.
 *
 * Run: node test/runtime/memory/test-compaction-planner-partial.mjs
 * or:  node --test test/runtime/memory/test-compaction-planner-partial.mjs
 */

import { after, before, test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "planner-partial-home-"));
process.env.HOME = FAKE_HOME;
process.env.PI_CODING_AGENT_DIR = join(FAKE_HOME, ".pi", "agent");
mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "settings.json"), JSON.stringify({}));

const HERE = dirname(fileURLToPath(import.meta.url));
const D = join(HERE, "..", "..", "..", "dist");
const HANDLERS = join(D, "extensions/memory/context-manager/handlers");

const { planChunks, planChunkBudget, CHUNK_COUNT_MAX } = await import(
  join(HANDLERS, "compaction-chunked-plan.js")
);
const { registerBeforeCompactHandler } = await import(join(HANDLERS, "compaction-before-compact.js"));
const { clearCompactionWatchdog } = await import(join(HANDLERS, "compaction-watchdog.js"));
const { __setChunkRetrySleepForTest } = await import(
  join(HANDLERS, "compaction-chunked.js")
);
const { __setCompleteSimpleForTest } = await import(join(D, "lib/ai/llm-call.js"));
const { findBoundaryViolation } = await import(join(HANDLERS, "tool-batch-boundary.js"));

before(() => {
  __setChunkRetrySleepForTest(async () => {});
});

after(() => {
  __setCompleteSimpleForTest(null);
  __setChunkRetrySleepForTest(null);
  rmSync(FAKE_HOME, { recursive: true, force: true });
});

test("planChunks estimates serialized messages: 4,500 fat image/tool-result messages -> <=16 non-null chunks", () => {
  const base64 = `data:image/png;base64,${"A".repeat(300_000)}`;
  const span = [];
  for (let i = 0; i < 4_500; i++) {
    if (i % 3 === 0) {
      span.push({
        role: "toolResult",
        toolCallId: `t${i}`,
        toolName: "screenshot",
        content: [
          { type: "image", data: base64 },
          { type: "text", text: `screenshot output ${i} ${"b".repeat(20_000)}` },
        ],
      });
    } else {
      span.push({
        role: "toolResult",
        toolCallId: `t${i}`,
        toolName: "read",
        content: [{ type: "text", text: `file body ${i}\n${"c".repeat(50_000)}` }],
      });
    }
  }
  const window = 1_000_000;
  const chunks = planChunks(span, window);
  assert.ok(Array.isArray(chunks), "planChunks never returns null for oversized raw span");
  assert.ok(chunks.length > 0 && chunks.length <= CHUNK_COUNT_MAX, `<=16 chunks, got ${chunks.length}`);

  // A span of 900 messages whose raw tool outputs are huge fits COMPLETELY in
  // <=16 chunks once sized by serialized text (<=2000 chars/result, images -> [image]).
  const fitsSpan = span.slice(0, 900);
  const budget = planChunkBudget(fitsSpan, window);
  assert.equal(budget.partial, false, "900 base64/fat messages fit within 16 serialized chunks");
  assert.equal(budget.coveredMessages, 900, "every message covered by the complete plan");
  assert.ok(budget.chunks.length <= 16);
});

function makeFakePi() {
  const handlers = new Map();
  return {
    handlers,
    on(event, handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerTool() {},
    appendEntry() {},
    sendMessage() {},
    async _emit(event, ctx) {
      let result;
      for (const fn of handlers.get(event.type) ?? []) {
        const r = await Promise.resolve(fn(event, ctx));
        if (r !== undefined) result = r;
      }
      return result;
    },
  };
}

/** Mirror pi-core buildContextEntries: last compaction summary + kept tail. */
function liveContextEntriesFromBranch(branch) {
  let lastCompIdx = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    if (branch[i]?.type === "compaction") { lastCompIdx = i; break; }
  }
  if (lastCompIdx < 0) return branch;
  const comp = branch[lastCompIdx];
  const anchorIdx = branch.findIndex((e) => e.id === comp.firstKeptEntryId);
  const out = [comp];
  for (let i = anchorIdx >= 0 ? anchorIdx : lastCompIdx; i < lastCompIdx; i++) {
    if (!(branch[i].type === "message" && branch[i].message?.role === "system")) out.push(branch[i]);
  }
  for (let i = lastCompIdx + 1; i < branch.length; i++) out.push(branch[i]);
  return out;
}

test("two successive partial compactions advance monotonically, keep tool batches whole, re-summarize nothing folded", async () => {
  // 2,400 messages organized in tool batches of 4 (assistant toolCall + 3 results)
  // -> 600 units; each chunk <=60 messages packs 15 units -> 40 chunks needed.
  const branch = [];
  for (let u = 0; u < 600; u++) {
    const aIdx = branch.length;
    const callId = `call-${u}`;
    branch.push({
      id: `e${aIdx}`,
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: callId, name: "bash", arguments: { command: `cmd-${u}` } }],
        timestamp: 10_000 + aIdx,
      },
    });
    for (let r = 0; r < 3; r++) {
      const idx = branch.length;
      branch.push({
        id: `e${idx}`,
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: callId,
          toolName: "bash",
          content: [{ type: "text", text: `MARKER-e${idx} ${"result body ".repeat(20)}` }],
          timestamp: 10_000 + idx,
        },
      });
    }
  }

  const sessionId = `partial-two-pass-${Date.now()}`;
  const prompts = [];
  __setCompleteSimpleForTest(async (_model, context) => {
    const text = typeof context.messages?.[0]?.content === "string" ? context.messages[0].content : "";
    prompts.push(text);
    return {
      content: [{ type: "text", text: `LLM-CHUNK-SUMMARY(${prompts.length})` }],
      stopReason: "end_turn",
      usage: { input: 100, output: 20, totalTokens: 120, cacheRead: 0, cacheWrite: 0 },
    };
  });

  const ctx = {
    cwd: "/tmp/test",
    mode: "test",
    hasUI: false,
    model: { id: "m", provider: "p", contextWindow: 200_000, maxTokens: 8192 },
    modelRegistry: { getApiKeyForProvider: async () => "test-key" },
    compact() {},
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => join(FAKE_HOME, `${sessionId}.jsonl`),
      getLeafId: () => `leaf-${branch.length}`,
      getBranch: () => branch,
      appendCustomEntry() {},
    },
  };
  const pi = makeFakePi();
  registerBeforeCompactHandler(pi);

  // Pass 1: prepared cut at branch index 2,300 (before unsummarized tail).
  const prep1CutIdx = 2_300;
  const prep1Messages = branch
    .slice(0, prep1CutIdx)
    .filter((e) => e.type === "message")
    .map((e) => e.message);
  prompts.length = 0;
  const res1 = await pi._emit(
    {
      type: "session_before_compact",
      reason: "threshold",
      willRetry: false,
      preparation: {
        messagesToSummarize: prep1Messages,
        turnPrefixMessages: [],
        isSplitTurn: false,
        firstKeptEntryId: branch[prep1CutIdx].id,
        tokensBefore: 800_000,
      },
    },
    ctx,
  );
  clearCompactionWatchdog(ctx);
  assert.ok(res1?.compaction && !res1.cancel, `pass 1 lands partial compaction: ${JSON.stringify(res1)?.slice(0, 200)}`);
  assert.equal(res1.compaction.details.partial, true, "pass 1 reports partial coverage");
  assert.ok(prompts.length <= CHUNK_COUNT_MAX, `pass 1 made <=16 LLM calls, got ${prompts.length}`);

  const pass1KeptIdx = branch.findIndex((e) => e.id === res1.compaction.firstKeptEntryId);
  assert.ok(pass1KeptIdx > 0 && pass1KeptIdx < prep1CutIdx, "pass 1 cut advances into span");
  // Boundary must not open with a toolResult (outside tool batch).
  assert.notEqual(branch[pass1KeptIdx].message?.role, "toolResult", "pass 1 boundary not on bare toolResult");
  // No new boundary violation on kept slice.
  assert.equal(findBoundaryViolation(branch, pass1KeptIdx), null, "pass 1 cut outside tool batch");

  // Simulate pi-core landing compaction 1 on branch.
  branch.push({
    id: "comp-1",
    type: "compaction",
    summary: res1.compaction.summary,
    firstKeptEntryId: res1.compaction.firstKeptEntryId,
    tokensBefore: 800_000,
    timestamp: Date.now(),
  });

  const liveBeforePass2 = liveContextEntriesFromBranch(branch).filter((e) => e.type === "message");
  assert.ok(
    liveBeforePass2.every((e) => e.id !== branch[0].id),
    "pass 1 omitted earliest messages from live context",
  );
  const pass1FirstKeptLiveIndex = liveBeforePass2.findIndex((e) => e.id === res1.compaction.firstKeptEntryId);
  assert.ok(pass1FirstKeptLiveIndex >= 0, "pass 1 firstKeptEntryId is live after pass 1");

  // Pass 2: prepared cut further along the LIVE branch, beyond pass 1's anchor.
  const prep2CutIdx = Math.min(branch.length - 20, pass1KeptIdx + 1_200);
  const priorLiveMessagesBeforeCut2 = liveBeforePass2
    .filter((e) => branch.findIndex((b) => b.id === e.id) < prep2CutIdx)
    .map((e) => e.message);
  prompts.length = 0;
  const res2 = await pi._emit(
    {
      type: "session_before_compact",
      reason: "threshold",
      willRetry: false,
      preparation: {
        messagesToSummarize: priorLiveMessagesBeforeCut2,
        turnPrefixMessages: [],
        isSplitTurn: false,
        firstKeptEntryId: branch[prep2CutIdx].id,
        tokensBefore: 400_000,
        previousSummary: res1.compaction.summary,
      },
    },
    ctx,
  );
  clearCompactionWatchdog(ctx);
  __setCompleteSimpleForTest(null);

  assert.ok(res2?.compaction && !res2.cancel, "pass 2 lands compaction");
  const pass2KeptIdx = branch.findIndex((e) => e.id === res2.compaction.firstKeptEntryId);
  assert.ok(
    pass2KeptIdx >= pass1KeptIdx,
    `pass 2 boundary index ${pass2KeptIdx} must never move backward behind pass 1 anchor ${pass1KeptIdx}`,
  );

  // Verify pass 2 LLM prompts only cover messages LIVE after pass 1: none of
  // pass 1's summarized messages (before pass 1 firstKeptEntryId) re-appear.
  const summarizedPass2Text = prompts.join("\n");
  assert.ok(!summarizedPass2Text.includes("MARKER-e0 "), "pass 2 never re-summarizes pre-compaction e0");
  if (pass1KeptIdx > 4) {
    const omittedId = branch[pass1KeptIdx - 8]?.id;
    if (omittedId && branch[pass1KeptIdx - 8]?.message?.role === "toolResult") {
      const marker = `MARKER-${omittedId} `;
      assert.ok(!summarizedPass2Text.includes(marker), `already-omitted ${marker} not re-summarized in pass 2`);
    }
  }

  // Simulate pass 2 landing and verify unsummarized remainder is still live verbatim.
  branch.push({
    id: "comp-2",
    type: "compaction",
    summary: res2.compaction.summary,
    firstKeptEntryId: res2.compaction.firstKeptEntryId,
    tokensBefore: 400_000,
    timestamp: Date.now() + 10,
  });
  const liveAfterPass2 = liveContextEntriesFromBranch(branch).filter((e) => e.type === "message");
  assert.equal(findBoundaryViolation(branch, pass2KeptIdx), null, "pass 2 cut outside tool batch");
  // Every branch message entry from pass2 firstKeptEntryId onward is still live.
  const tailLiveIds = new Set(liveAfterPass2.map((e) => e.id));
  for (let i = pass2KeptIdx; i < branch.length; i++) {
    if (branch[i].type === "message") assert.ok(tailLiveIds.has(branch[i].id), `unsummarized tail ${branch[i].id} kept verbatim`);
  }
});
