/**
 * Fixture tests: archive chunk empty-summary retries, memoized chunk summaries,
 * split-on-empty, and the bounded deterministic fallback.
 *
 * Background: a chunk whose model call returned an empty summary (or a
 * non-length error) aborted the whole chain immediately, discarding every
 * already-completed chunk summary; the range branch then logged
 * "falling through to pi-core's default summarization" and handed the whole
 * unbounded span to pi-core's single-call summarizer. Contracts asserted here:
 *  (1) an empty summary on chunk 2 is retried (short backoff, attempts ceiling
 *      from BRAID_ARCHIVE_CHUNK_RETRIES, default 3) and the chain completes
 *      with the retried chunk's summary and no deterministic fallback;
 *  (2) an error result and a thrown error are retried the same way;
 *  (3) BRAID_ARCHIVE_CHUNK_RETRIES overrides the attempts ceiling and clamps
 *      to at least 1;
 *  (4) a chunk over the message floor whose attempts are all empty is split
 *      in half before being declared unrecoverable;
 *  (5) an unrecoverable chunk is covered by a clearly-labelled bounded
 *      deterministic extract while already-completed chunk summaries stay in
 *      the running summary (the chain returns a complete summary, no error);
 *  (6) a memoized run resumes after the first uncompleted chunk: already
 *      summarized chunks are not re-sent on the second attempt;
 *  (7) the range branch does not fall through to pi-core's default
 *      summarization on a non-cap failure over a large span; it lands a
 *      complete deterministic archive result instead.
 *
 * Run: node --test test/runtime/memory/test-compaction-chunk-retry.mjs
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// Hermetic settings isolation: the window a cycle reads comes from ctx.model.
const FAKE_HOME = mkdtempSync(join(tmpdir(), "chunk-retry-"));
process.env.HOME = FAKE_HOME;
mkdirSync(join(FAKE_HOME, ".pi", "agent"), { recursive: true });
writeFileSync(join(FAKE_HOME, ".pi", "agent", "settings.json"), JSON.stringify({}));

const llmCallMod = await import(join(ROOT, "dist/lib/ai/llm-call.js"));
const chunkedMod = await import(
  join(ROOT, "dist/extensions/memory/context-manager/handlers/compaction-chunked.js")
);
const compactionMod = await import(
  join(ROOT, "dist/extensions/memory/context-manager/handlers/compaction.js")
);
const sharedMod = await import(
  join(ROOT, "dist/extensions/memory/context-manager/handlers/shared.js")
);
const { getLogBuffer, clearLogBuffer } = await import(join(ROOT, "dist/lib/core/logger.js"));

const { __setCompleteSimpleForTest } = llmCallMod;
const {
  summarizeSpanInChunks,
  createChunkSummaryRunCache,
  resolveArchiveChunkRetryAttempts,
  __setChunkRetrySleepForTest,
  CHUNK_RETRY_DEFAULT_ATTEMPTS,
  CHUNK_RETRY_BACKOFF_MS,
  CHUNK_DETERMINISTIC_MIN_MESSAGES,
  CHUNK_DETERMINISTIC_MAX_CHARS,
  CHUNK_RETRY_ENV_NAME,
} = chunkedMod;
const { registerBeforeCompactHandler } = compactionMod;
const { getCmState, resetCompactionRetry, resetOverflowRetry } = sharedMod;
const watchdogMod = await import(
  join(ROOT, "dist/extensions/memory/context-manager/handlers/compaction-watchdog.js")
);
const { clearCompactionWatchdog } = watchdogMod;
let lastCtx;

const logs = () => getLogBuffer().map((l) => l.message ?? String(l)).join("\n");

const USAGE = { input: 10, output: 5, totalTokens: 15, cacheRead: 0, cacheWrite: 0 };

let sessionSeq = 0;
function makeCtx({ branch = [], contextWindow = 128000 } = {}) {
  const sessionId = `chunk-retry-${++sessionSeq}`;
  return {
    cwd: "/tmp/test",
    mode: "test",
    hasUI: false,
    model: { contextWindow, maxTokens: 32768, reasoning: true, provider: "test" },
    getContextUsage: () => ({ percent: 50, tokens: 64000, contextWindow }),
    compact: () => {},
    sessionManager: {
      getSessionFile: () => `/tmp/${sessionId}.jsonl`,
      getSessionId: () => sessionId,
      getLeafId: () => "leaf-1",
      getBranch: () => branch,
      getTree: () => branch.map((e) => ({ entry: { id: e.id, type: e.type } })),
      getChildren: () => [],
      getLabel: () => undefined,
      appendCustomEntry: () => {},
    },
  };
}

function makeFakePi() {
  const handlers = new Map();
  const thinkingCalls = [];
  let thinkingLevel = "xhigh";
  return {
    handlers,
    thinkingCalls,
    get thinkingLevel() {
      return thinkingLevel;
    },
    getThinkingLevel: () => thinkingLevel,
    setThinkingLevel: (level) => {
      thinkingCalls.push(level);
      thinkingLevel = level;
    },
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    sendMessage() {},
    async _emit(event, ctx) {
      const name = typeof event === "string" ? event : event.type;
      let last;
      for (const h of handlers.get(name) ?? []) {
        const r = await h(event, ctx);
        if (r !== undefined) last = r;
      }
      return last;
    },
  };
}

function makeMsg(i, text) {
  return {
    role: i % 2 ? "assistant" : "user",
    content: [{ type: "text", text: text ?? `msg ${i}` }],
    timestamp: 1000 + i,
  };
}

function countMessages(userText) {
  const part = userText.split("<conversation-part>")[1] ?? "";
  return (part.match(/^(user|assistant): /gm) ?? []).length;
}

/**
 * Stub completeSimple behind callLlm. The handler returns `{ text, stopReason }`
 * for a successful generation, `{ error }` for an error result, or an Error
 * instance to throw. Every call's message count is recorded for assertions.
 */
function installStub(handler) {
  const calls = [];
  __setCompleteSimpleForTest(async (_model, context, options) => {
    const userText =
      typeof context.messages?.[0]?.content === "string" ? context.messages[0].content : "";
    const index = calls.length + 1;
    const call = {
      index,
      userText,
      msgs: countMessages(userText),
      maxTokens: options.maxTokens,
      reasoning: options.reasoning,
    };
    calls.push(call);
    const reply = handler(index, call);
    if (reply instanceof Error) throw reply;
    if (reply.error) {
      return {
        content: [],
        stopReason: "error",
        errorMessage: reply.error,
        usage: USAGE,
      };
    }
    return {
      content: [{ type: "text", text: reply.text }],
      stopReason: reply.stopReason ?? "end_turn",
      usage: USAGE,
    };
  });
  return calls;
}

function resetStubs() {
  __setCompleteSimpleForTest(null);
  __setChunkRetrySleepForTest(null);
}

console.log("=== archive chunk retries, memoization and deterministic fallback ===\n");

test("(1) an empty summary on chunk 2 is retried and the chain completes without fallback", async () => {
  clearLogBuffer();
  const sleeps = [];
  __setChunkRetrySleepForTest(async (ms) => {
    sleeps.push(ms);
  });
  const calls = installStub((index, call) => {
    // The 10-message second chunk returns an empty summary on its first
    // attempt; the retry returns a summary.
    if (call.msgs === 10 && index === 2) return { text: "   " };
    return { text: `CHUNK-${index}-msgs-${call.msgs}` };
  });
  try {
    const ctx = makeCtx();
    const span = Array.from({ length: 70 }, (_, i) => makeMsg(i));
    const result = await summarizeSpanInChunks({
      ctx,
      span,
      logPrefix: "retry-empty",
      runCache: createChunkSummaryRunCache(),
    });
    assert.ok(!("error" in result), `expected a summary, got ${JSON.stringify(result)}`);
    assert.equal(
      calls.length,
      3,
      `expected chunk 1 + chunk 2 empty + chunk 2 retry = 3 calls, got ${calls.length}`,
    );
    assert.equal(calls[0].msgs, 60, "the first call summarizes the 60-message first chunk");
    assert.equal(calls[1].msgs, 10, "the second call is the 10-message second chunk");
    assert.equal(calls[2].msgs, 10, "the retry re-sends the same 10-message chunk");
    assert.deepEqual(sleeps, [CHUNK_RETRY_BACKOFF_MS], "one backoff of 500ms before attempt 2");
    assert.match(
      result.summary,
      /CHUNK-3-msgs-10/,
      "the retried chunk's summary must land as the running summary",
    );
    assert.equal(
      result.deterministicFallbackParts,
      undefined,
      "a recovered chunk needs no deterministic fallback",
    );
    assert.doesNotMatch(logs(), /unrecoverable|deterministic extract/i);
  } finally {
    resetStubs();
  }
});

test("(2) an error result and a thrown error are retried with linear backoff", async () => {
  clearLogBuffer();
  const sleeps = [];
  __setChunkRetrySleepForTest(async (ms) => {
    sleeps.push(ms);
  });
  const calls = installStub((index) => {
    if (index === 1) return { error: "provider rejected the request" };
    if (index === 2) throw new Error("connection reset by peer");
    return { text: "RECOVERED-ON-ATTEMPT-3" };
  });
  try {
    const ctx = makeCtx();
    const result = await summarizeSpanInChunks({
      ctx,
      span: [makeMsg(0), makeMsg(1), makeMsg(2)],
      logPrefix: "retry-errors",
      runCache: createChunkSummaryRunCache(),
    });
    assert.ok(!("error" in result), `expected a summary, got ${JSON.stringify(result)}`);
    assert.equal(calls.length, 3, `expected 3 attempts on one chunk, got ${calls.length}`);
    assert.deepEqual(
      sleeps,
      [CHUNK_RETRY_BACKOFF_MS, CHUNK_RETRY_BACKOFF_MS * 2],
      "linear backoff: 500ms before attempt 2, 1000ms before attempt 3",
    );
    assert.match(result.summary, /RECOVERED-ON-ATTEMPT-3/);
  } finally {
    resetStubs();
  }
});

test("(3) BRAID_ARCHIVE_CHUNK_RETRIES overrides attempts and clamps to at least 1", async () => {
  const previous = process.env[CHUNK_RETRY_ENV_NAME];
  try {
    delete process.env[CHUNK_RETRY_ENV_NAME];
    assert.equal(resolveArchiveChunkRetryAttempts(), CHUNK_RETRY_DEFAULT_ATTEMPTS);
    process.env[CHUNK_RETRY_ENV_NAME] = "2";
    assert.equal(resolveArchiveChunkRetryAttempts(), 2);
    process.env[CHUNK_RETRY_ENV_NAME] = "0";
    assert.equal(resolveArchiveChunkRetryAttempts(), 1, "0 clamps to 1, never disables the chunk");
    process.env[CHUNK_RETRY_ENV_NAME] = "-4";
    assert.equal(resolveArchiveChunkRetryAttempts(), 1);
    process.env[CHUNK_RETRY_ENV_NAME] = "not-a-number";
    assert.equal(resolveArchiveChunkRetryAttempts(), CHUNK_RETRY_DEFAULT_ATTEMPTS);

    __setChunkRetrySleepForTest(async () => {});
    process.env[CHUNK_RETRY_ENV_NAME] = "2";
    let calls = installStub(() => ({ text: "" }));
    let result = await summarizeSpanInChunks({
      ctx: makeCtx(),
      span: [makeMsg(0), makeMsg(1), makeMsg(2)],
      logPrefix: "retry-env-2",
      runCache: createChunkSummaryRunCache(),
    });
    resetStubs();
    assert.ok(!("error" in result), `expected deterministic coverage, got ${JSON.stringify(result)}`);
    assert.equal(calls.length, 2, "the env override caps attempts at 2 for a 3-message chunk");
    assert.equal(result.deterministicFallbackParts?.length, 1, "the chunk is covered deterministically");

    process.env[CHUNK_RETRY_ENV_NAME] = "0";
    calls = installStub(() => ({ text: "" }));
    result = await summarizeSpanInChunks({
      ctx: makeCtx(),
      span: [makeMsg(0), makeMsg(1), makeMsg(2)],
      logPrefix: "retry-env-0",
      runCache: createChunkSummaryRunCache(),
    });
    resetStubs();
    assert.equal(calls.length, 1, "clamped to 1 attempt: no retry is attempted");
    assert.ok(!("error" in result), "the span still lands a complete summary");
  } finally {
    resetStubs();
    if (previous === undefined) delete process.env[CHUNK_RETRY_ENV_NAME];
    else process.env[CHUNK_RETRY_ENV_NAME] = previous;
  }
});

test("(4) an empty summary on a chunk over the message floor splits it in half", async () => {
  clearLogBuffer();
  const sleeps = [];
  __setChunkRetrySleepForTest(async (ms) => {
    sleeps.push(ms);
  });
  const calls = installStub((index, call) => {
    // The 20-message chunk always returns empty; the 10-message halves succeed.
    return call.msgs > 10 ? { text: "" } : { text: `HALF-${index}-msgs-${call.msgs}` };
  });
  try {
    assert.ok(20 > CHUNK_DETERMINISTIC_MIN_MESSAGES);
    const ctx = makeCtx();
    const result = await summarizeSpanInChunks({
      ctx,
      span: Array.from({ length: 20 }, (_, i) => makeMsg(i)),
      logPrefix: "retry-split",
      runCache: createChunkSummaryRunCache(),
    });
    assert.ok(!("error" in result), `expected a summary, got ${JSON.stringify(result)}`);
    assert.equal(
      calls.length,
      5,
      `expected 3 failed attempts on the 20-message chunk + 2 half calls, got ${calls.length}`,
    );
    assert.equal(calls[0].msgs, 20);
    assert.equal(calls[3].msgs, 10, "the first half carries 10 messages");
    assert.equal(calls[4].msgs, 10, "the second half carries 10 messages");
    assert.deepEqual(
      sleeps,
      [CHUNK_RETRY_BACKOFF_MS, CHUNK_RETRY_BACKOFF_MS * 2],
      "the split halves succeed on their first attempt",
    );
    assert.match(logs(), /splitting 20 messages into 10\+10/);
    assert.equal(
      result.deterministicFallbackParts,
      undefined,
      "the split recovered the chunk; no deterministic fallback was needed",
    );
  } finally {
    resetStubs();
  }
});

test("(5) an unrecoverable chunk is covered by a bounded deterministic extract", async () => {
  clearLogBuffer();
  __setChunkRetrySleepForTest(async () => {});
  const calls = installStub((_index, call) => {
    if (call.msgs >= 55) return { text: "## Progress\nCHUNK-ONE-SUMMARY" };
    return { text: "" };
  });
  try {
    const ctx = makeCtx();
    const span = Array.from({ length: 70 }, (_, i) =>
      makeMsg(
        i,
        i % 2 === 0
          ? `user ask ${i}: fix packages/core/src/demo-${i}.ts via tool read`
          : `assistant reply ${i} reading packages/core/src/demo-${i}.ts`,
      ),
    );
    const result = await summarizeSpanInChunks({
      ctx,
      span,
      logPrefix: "retry-unrecoverable",
      runCache: createChunkSummaryRunCache(),
    });
    assert.ok(!("error" in result), `expected a complete summary, got ${JSON.stringify(result)}`);
    assert.match(
      result.summary,
      /CHUNK-ONE-SUMMARY/,
      "the already-completed chunk summary must be kept in the archive",
    );
    assert.match(
      result.summary,
      /deterministic extract for 5 unsummarized message\(s\)/,
      "only the unrecoverable chunks are covered by the labelled deterministic extract",
    );
    assert.match(result.summary, /demo-6[0-9]\.ts/, "file identifiers from the chunk are kept");
    assert.ok(
      result.deterministicFallbackParts?.length === 2,
      `expected two deterministic fallback parts, got ${JSON.stringify(result.deterministicFallbackParts)}`,
    );
    assert.ok(
      result.summary.length < CHUNK_DETERMINISTIC_MAX_CHARS * 2 + 2000,
      "the extract is bounded by its hard char ceiling",
    );
    assert.match(logs(), /unrecoverable/);
    assert.match(logs(), /NOT handed to pi-core's default summarization/);
    assert.doesNotMatch(logs(), /falling through to pi-core's default summarization/);
    // chunk1 (1 call) + chunk2 (3 attempts) + halfA (3) + halfB (3)
    assert.equal(calls.length, 10, `expected 10 calls, got ${calls.length}`);
  } finally {
    resetStubs();
  }
});

test("(6) a memoized run resumes after the first uncompleted chunk", async () => {
  clearLogBuffer();
  __setChunkRetrySleepForTest(async () => {});
  const cache = createChunkSummaryRunCache();
  const ctx = makeCtx();
  const span = Array.from({ length: 70 }, (_, i) => makeMsg(i));

  // First run: chunk 1 succeeds, then the signal aborts before chunk 2 lands.
  const controller = new AbortController();
  const firstCalls = installStub((index) => {
    if (index === 1) {
      controller.abort();
      return { text: "## Progress\nCHUNK-ONE-SUMMARY" };
    }
    return { text: "SHOULD-NOT-BE-CALLED" };
  });
  let first;
  try {
    first = await summarizeSpanInChunks({
      ctx,
      span,
      signal: controller.signal,
      logPrefix: "retry-memo-first",
      runCache: cache,
    });
  } finally {
    __setCompleteSimpleForTest(null);
  }
  assert.ok("error" in first, "an aborted chain returns an error, keeping its memo");
  assert.equal(firstCalls.length, 1, "only chunk 1 was sent to the model before the abort");

  // Second run: same span, fresh signal. The memoized chunk 1 must not be re-sent.
  clearLogBuffer();
  const secondCalls = installStub((index) => ({
    text: `RESUMED-CHUNK-2-${index}`,
  }));
  try {
    const second = await summarizeSpanInChunks({
      ctx,
      span,
      logPrefix: "retry-memo-second",
      runCache: cache,
    });
    assert.ok(!("error" in second), `expected a summary, got ${JSON.stringify(second)}`);
    assert.equal(
      secondCalls.length,
      1,
      `the resumed run must send only the uncompleted chunk, got ${secondCalls.length}`,
    );
    assert.equal(
      secondCalls[0].msgs,
      10,
      "only the 10-message second chunk is re-sent; the 60-message chunk is memoized",
    );
    assert.ok(
      secondCalls[0].userText.includes("<running-summary>") &&
        secondCalls[0].userText.includes("CHUNK-ONE-SUMMARY"),
      "the resumed chunk's prompt carries the memoized running summary",
    );
    assert.match(second.summary, /RESUMED-CHUNK-2-/);
    assert.match(logs(), /resuming after 1\/2 memoized chunk summary/);
  } finally {
    resetStubs();
  }
});

test("(7) the range branch lands a deterministic result instead of falling through on a large span", async () => {
  clearLogBuffer();
  resetCompactionRetry();
  resetOverflowRetry();
  const pi = makeFakePi();
  const branch = Array.from({ length: 40 }, (_, i) => ({
    id: `e${i}`,
    type: "message",
    message: makeMsg(i, `msg ${i} about packages/core/src/range-file-${i}.ts`),
  }));
  const ctx = makeCtx({ branch });
  lastCtx = ctx;
  registerBeforeCompactHandler(pi);
  getCmState(ctx).rangeMode = {
    active: true,
    startIndex: 0,
    endIndex: 39,
    topic: "range non-cap failure",
    summary: "ANCHOR-DETERMINISTIC-FALLBACK",
    firstKeptEntryId: "e-kept",
  };
  // No model configured for the chunk call -> chunked path reports a non-cap
  // error WITHOUT aborting the operator signal (an aborted signal is operator
  // Esc and cancels cleanly). The range branch then lands its bounded extract.
  ctx.model = undefined;
  const controller = new AbortController();
  try {
    const result = await pi._emit(
      {
        type: "session_before_compact",
        preparation: {
          messagesToSummarize: [makeMsg(0)],
          turnPrefixMessages: [],
          isSplitTurn: false,
          firstKeptEntryId: "e-kept",
          tokensBefore: 12345,
        },
        customInstructions: "",
        signal: controller.signal,
      },
      ctx,
    );
    assert.ok(
      result?.compaction,
      `a large span must land a deterministic archive result, got ${JSON.stringify(result)}`,
    );
    assert.match(result.compaction.summary, /deterministic extract/);
    assert.match(result.compaction.summary, /range-file-39\.ts/);
    assert.doesNotMatch(logs(), /falling through to pi-core's default summarization/);
    assert.match(logs(), /bounded deterministic archive fallback/);
    assert.ok(
      !pi.thinkingCalls.includes("off"),
      "no pi-core summarizer call is armed on the bounded path",
    );
  } finally {
    clearCompactionWatchdog(ctx);
    resetCompactionRetry();
    resetOverflowRetry();
    resetStubs();
  }
});

// The watchdog timer a before-compact cycle arms would otherwise hold the
// event loop open after the async cases finish.
after(() => {
  if (lastCtx) clearCompactionWatchdog(lastCtx);
});
