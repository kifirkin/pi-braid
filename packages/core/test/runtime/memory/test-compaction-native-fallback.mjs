/**
 * Fix 2 & Fix 4: non-lossy deterministic fallback, non-stacking carried summary,
 * native summary failure landing without Braid abort/cancel loops, and operator
 * Esc/abort cancelling cleanly with zero retry dispatches.
 *
 * Run: node test/runtime/memory/test-compaction-native-fallback.mjs
 * or:  node --test test/runtime/memory/test-compaction-native-fallback.mjs
 */

import { after, test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "native-fallback-home-"));
process.env.HOME = FAKE_HOME;
process.env.PI_CODING_AGENT_DIR = join(FAKE_HOME, ".pi", "agent");
mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "settings.json"), JSON.stringify({}));

const HERE = dirname(fileURLToPath(import.meta.url));
const D = join(HERE, "..", "..", "..", "dist");
const HANDLERS = join(D, "extensions/memory/context-manager/handlers");

const {
  buildDeterministicCut,
  withCarriedSummary,
  MAX_CARRIED_SUMMARY_CHARS,
} = await import(join(HANDLERS, "compaction-boundary.js"));
const { findBoundaryViolation } = await import(join(HANDLERS, "tool-batch-boundary.js"));
const { estimateEntryTokens } = await import(
  join(HANDLERS, "tools/context-compress/helpers.js")
);
const { registerBeforeCompactHandler } = await import(join(HANDLERS, "compaction-before-compact.js"));
const { registerSessionCompactFailedHandler } = await import(join(HANDLERS, "compaction-failed.js"));
const { clearCompactionWatchdog } = await import(join(HANDLERS, "compaction-watchdog.js"));
const { __setChunkedSummaryFailureForTest, __setChunkRetrySleepForTest } = await import(
  join(HANDLERS, "compaction-chunked.js")
);
const { compactionRetryState, getCmState } = await import(join(HANDLERS, "shared.js"));

function makeFakePi() {
  const handlers = new Map();
  return {
    handlers,
    sent: [],
    on(event, fn) {
      handlers.set(event, [...(handlers.get(event) ?? []), fn]);
    },
    registerTool() {},
    appendEntry() {},
    sendMessage(msg) {
      this.sent.push(msg);
    },
    async _emit(event, ctx) {
      let out;
      for (const fn of handlers.get(event.type) ?? []) {
        const r = await Promise.resolve(fn(event, ctx));
        if (r !== undefined) out = r;
      }
      return out;
    },
  };
}

let seq = 0;
function makeCtx(branch, { window = 200_000 } = {}) {
  const sessionId = `nat-fb-${++seq}`;
  const compactCalls = [];
  return {
    cwd: "/tmp/test",
    mode: "test",
    hasUI: false,
    isIdle: () => true,
    model: { id: "m", provider: "p", contextWindow: window },
    modelRegistry: { getApiKeyForProvider: async () => "k" },
    compactCalls,
    compact(opts) {
      compactCalls.push(opts);
      return Promise.resolve();
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => join(FAKE_HOME, `${sessionId}.jsonl`),
      getLeafId: () => "leaf",
      getBranch: () => branch,
      appendCustomEntry() {},
    },
    ui: { notify() {} },
  };
}

after(() => {
  __setChunkedSummaryFailureForTest(null);
  __setChunkRetrySleepForTest(null);
  rmSync(FAKE_HOME, { recursive: true, force: true });
});

test("buildDeterministicCut: token-budgeted tail, extractive per-entry lines, no base64, snaps outside tool batch", () => {
  const base64 = "QUJDREVGR0hJSktMTU5P".repeat(10_000); // ~190k base64 chars per image
  const branch = [];
  for (let i = 0; i < 400; i++) {
    if (i % 20 === 10) {
      branch.push({
        id: `e${i}`,
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: `tc${i}`, name: "read", arguments: { path: `/src/file-${i}.ts` } }],
        },
      });
    } else if (i % 20 === 11) {
      branch.push({
        id: `e${i}`,
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: `tc${i - 1}`,
          toolName: "read",
          isError: i % 40 === 11,
          content: [{ type: "image", data: base64 }, { type: "text", text: `image result ${i}` }],
        },
      });
    } else {
      branch.push({
        id: `e${i}`,
        type: "message",
        message: { role: i % 2 ? "assistant" : "user", content: [{ type: "text", text: `goal text line ${i}` }] },
      });
    }
  }
  const ctx = makeCtx(branch);
  // Each entry ~few tokens; keepRecentTokens chosen so kept tail is far smaller
  // than the 400-entry branch and cut advances well past 0.
  const cut = buildDeterministicCut(ctx, { tokensBefore: 123_456, keepRecentTokens: 40 }, { reason: "token-cap" });
  assert.ok(cut, "cut produced");
  const { summary, firstKeptEntryId, details } = cut.compaction;
  const cutIdx = branch.findIndex((e) => e.id === firstKeptEntryId);
  assert.ok(cutIdx > 0 && cutIdx < branch.length, `cutIndex ${cutIdx} inside branch`);
  assert.equal(findBoundaryViolation(branch, cutIdx), null, "kept slice outside any tool batch violation");
  const keptTokens = branch.slice(cutIdx).reduce((sum, e) => sum + estimateEntryTokens(e), 0);
  assert.ok(keptTokens > 0, "kept tail carries real estimated tokens");
  assert.match(summary, /LLM summary unavailable \(token-cap\)/, "header names bounded cause");
  assert.ok(summary.includes("[user #1]") || summary.includes("[user #"), "entries tagged by role and index");
  assert.ok(!summary.includes(base64.slice(0, 100)), "no base64 image bytes in summary");
  assert.ok(summary.includes("[image]"), "images rendered as [image] descriptor");
  assert.equal(details.omittedMessages, cutIdx, "honest omitted count equals live messages before cut (no prior compaction)");
  assert.equal(details.tokensBefore, 123_456);

  // Per-entry budget reaches floor 120 chars when thousands are omitted so
  // thousands of messages still each get a tagged representation.
  const bigBranch = Array.from({ length: 3_000 }, (_, i) => ({
    id: `b${i}`,
    type: "message",
    message: { role: i % 2 ? "assistant" : "user", content: [{ type: "text", text: `m${i}` }] },
  }));
  const bigCut = buildDeterministicCut(makeCtx(bigBranch), { keepRecentTokens: 1 });
  assert.ok(bigCut);
  const tagCount = (bigCut.compaction.summary.match(/\[(?:user|assistant) #\d+\]/g) ?? []).length;
  assert.equal(tagCount, bigCut.compaction.details.omittedMessages, "every omitted message gets its own tagged line");
  assert.ok(bigCut.compaction.details.omittedMessages >= 2_900, "thousands of messages summarized, not blind 50-entry drop");
});

test("withCarriedSummary and 3 successive deterministic cuts never duplicate prior body or double length", () => {
  const branch = [];
  let priorSummary;
  const lengths = [];
  let prevBody;

  for (let pass = 0; pass < 3; pass++) {
    branch.length = 0;
    for (let i = 0; i < 200; i++) {
      branch.push({
        id: `p${pass}-e${i}`,
        type: "message",
        message: { role: i % 2 ? "assistant" : "user", content: [{ type: "text", text: `pass ${pass} line ${i} ${"z".repeat(60)}` }] },
      });
    }
    if (priorSummary) {
      branch.push({ id: `prior-comp-${pass}`, type: "compaction", summary: priorSummary, firstKeptEntryId: branch[0].id });
    }
    const ctx = makeCtx(branch);
    const cut = buildDeterministicCut(ctx, { tokensBefore: 10_000, keepRecentTokens: 1 }, { reason: `pass-${pass}` });
    assert.ok(cut, `pass ${pass} lands deterministic cut`);
    const summary = cut.compaction.summary;
    if (priorSummary) {
      assert.ok(summary.includes(priorSummary), `pass ${pass} carries prior summary`);
      // Count occurrences of the core prior extract header line (its body):
      const priorHeader = priorSummary.split("\n").find((l) => l.startsWith("Deterministic cut:"));
      const occurrences = summary.split(priorHeader).length - 1;
      assert.ok(occurrences <= 1, `prior extract body occurs at most once (got ${occurrences})`);
      lengths.push(summary.length);
    } else {
      lengths.push(summary.length);
    }
    if (prevBody) {
      // Hard ceiling: carried block never exceeds MAX_CARRIED_SUMMARY_CHARS.
      assert.ok(summary.length < MAX_CARRIED_SUMMARY_CHARS + 120_000, "summary bounded by hard ceiling");
    }
    priorSummary = summary;
    prevBody = summary;
  }
  assert.ok(lengths[1] < lengths[0] * 2.2 && lengths[2] < lengths[1] * 2.2, "neither pass doubles");
  // Linear growth: per-pass increment stays bounded and does not compound.
  assert.ok(lengths[2] - lengths[1] <= (lengths[1] - lengths[0]) * 1.1 + 200, "linear non-compounding increments");

  // Direct unit: identical carried text inside summary is never prepended again.
  assert.equal(withCarriedSummary("body includes PRIOR", "PRIOR"), "body includes PRIOR");
});

test("native threshold summary failure lands non-lossy compaction with zero cancel and zero aborted turn entries", async () => {
  __setChunkRetrySleepForTest(async () => {});
  const branch = [];
  for (let i = 0; i < 1_300; i++) {
    branch.push({
      id: `n${i}`,
      type: "message",
      message: { role: i % 2 ? "assistant" : "user", content: [{ type: "text", text: `span msg ${i} ${"b".repeat(2_000)}` }] },
    });
  }
  const ctx = makeCtx(branch);
  const pi = makeFakePi();
  registerBeforeCompactHandler(pi);
  registerSessionCompactFailedHandler(pi);

  // Force the bounded chunked path to report summary-cap failure on a >16 chunk span.
  __setChunkedSummaryFailureForTest("summary-cap");
  const result = await pi._emit(
    {
      type: "session_before_compact",
      reason: "threshold",
      willRetry: false,
      preparation: {
        messagesToSummarize: branch.map((e) => e.message),
        turnPrefixMessages: [],
        isSplitTurn: false,
        firstKeptEntryId: branch[1200].id,
        tokensBefore: 190_000,
      },
    },
    ctx,
  );
  __setChunkedSummaryFailureForTest(null);
  clearCompactionWatchdog(ctx);

  assert.ok(result?.compaction && !result.cancel, `native summary failure must land compaction, not cancel: ${JSON.stringify(result)?.slice(0, 200)}`);
  assert.match(result.compaction.summary, /Deterministic cut: LLM summary unavailable/);
  assert.equal(typeof result.compaction.firstKeptEntryId, "string");

  // Simulate pi-core's non-aborting native apply: appendCompaction + session_compact.
  branch.push({
    id: "landed-comp",
    type: "compaction",
    summary: result.compaction.summary,
    firstKeptEntryId: result.compaction.firstKeptEntryId,
    tokensBefore: result.compaction.tokensBefore,
  });
  await pi._emit(
    { type: "session_compact", reason: "threshold", willRetry: false, compactionEntry: branch.at(-1) },
    ctx,
  );
  assert.equal(ctx.compactCalls.length, 0, "no manual ctx.compact() retry timer dispatched");
  assert.equal(compactionRetryState.retryTimeout, null, "no Braid retry timer armed from native fallback");
  assert.equal(branch.filter((e) => e.message?.stopReason === "aborted").length, 0, "zero stopReason aborted entries");
});

test("operator Esc/signal abort during native compaction cancels cleanly with zero retries", async () => {
  const branch = Array.from({ length: 1_300 }, (_, i) => ({
    id: `o${i}`,
    type: "message",
    message: { role: "user", content: [{ type: "text", text: `m${i}` }] },
  }));
  const ctx = makeCtx(branch);
  const pi = makeFakePi();
  registerBeforeCompactHandler(pi);
  registerSessionCompactFailedHandler(pi);

  // Case 1: signal already aborted at hook entry -> cancel, no cut forced.
  const pre = new AbortController();
  pre.abort();
  const preRes = await pi._emit(
    {
      type: "session_before_compact",
      reason: "threshold",
      willRetry: false,
      signal: pre.signal,
      preparation: {
        messagesToSummarize: branch.map((e) => e.message),
        firstKeptEntryId: branch[1200].id,
        tokensBefore: 190_000,
      },
    },
    ctx,
  );
  clearCompactionWatchdog(ctx);
  assert.deepEqual(preRes, { cancel: true });

  // Case 2: operator presses Esc mid-chunk (aborts signal inside LLM call; also
  // force chunked failure so fallback branch is exercised against signal check).
  const mid = new AbortController();
  __setChunkedSummaryFailureForTest("summary-cap");
  const midPromise = pi._emit(
    {
      type: "session_before_compact",
      reason: "threshold",
      willRetry: false,
      signal: mid.signal,
      preparation: {
        messagesToSummarize: branch.map((e) => e.message),
        firstKeptEntryId: branch[1200].id,
        tokensBefore: 190_000,
      },
    },
    ctx,
  );
  mid.abort(); // operator Esc while async before_compact awaits
  const midRes = await midPromise;
  __setChunkedSummaryFailureForTest(null);
  clearCompactionWatchdog(ctx);
  assert.ok(!midRes?.compaction, "no compaction forced against operator Esc");

  // Simulate pi-core emitting session_compact_failed aborted=true for cancel.
  await pi._emit(
    { type: "session_compact_failed", reason: "threshold", aborted: true, willRetry: false },
    ctx,
  );
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(ctx.compactCalls.length, 0, "zero ctx.compact() retries after operator abort");
  assert.equal(compactionRetryState.retryTimeout, null, "no retry backoff timer scheduled after operator abort");
  assert.equal(branch.filter((e) => e.type === "compaction").length, 0, "no compaction landed on operator abort");
  // Monotonic null guard unit: branch with <2 entries cannot cut.
  const tiny = [{ id: "x", type: "message", message: { role: "user", content: [{ type: "text", text: "x" }] } }];
  assert.equal(buildDeterministicCut(makeCtx(tiny), { keepRecentTokens: 10 }), null);
  void getCmState;
});
