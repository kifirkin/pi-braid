import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HOME = mkdtempSync(join(tmpdir(), "error-notice-latch-home-"));
process.env.HOME = HOME;
process.env.BRAID_HOME = join(HOME, "braid");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const {
  ERROR_NOTICE_BASE_BACKOFF_MS,
  ERROR_NOTICE_MAX_BACKOFF_MS,
  createErrorNoticeLatchState,
  evaluateErrorNotice,
  clearErrorNoticeLatches,
  formatErrorNotice,
  isSuccessfulAssistantTurn,
} = await import(join(ROOT, "dist/lib/detection/error-notice-latch.js"));
const { registerAgentEndApiErrorHandler } = await import(
  join(ROOT, "dist/extensions/enforcement/handlers/register-agent-end-api-error.js")
);
const { getState } = await import(join(ROOT, "dist/extensions/enforcement/state.js"));
const { beginTurn } = await import(join(ROOT, "dist/lib/enforcement/turn-dedup.js"));
const { clearAllBuckets } = await import(join(ROOT, "dist/lib/utils/injection-tracker.js"));

const realNow = Date.now;

function makeCtx(sessionId) {
  return {
    cwd: HOME,
    ui: { notify() {}, setStatus() {} },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => join(HOME, `${sessionId}.jsonl`),
    },
  };
}

function makePi() {
  const handlers = [];
  const sent = [];
  return {
    handlers,
    sent,
    on(_event, handler) {
      handlers.push(handler);
    },
    sendMessage(params, options) {
      sent.push({ params, options });
    },
  };
}

async function emitRunEndingError(pi, ctx, errorMessage, stopReason = "error") {
  const assistant =
    stopReason === "error"
      ? { role: "assistant", stopReason: "error", errorMessage }
      : { role: "assistant", stopReason, content: [{ type: "text", text: "done" }] };
  for (const handler of pi.handlers) {
    await handler({ messages: [{ role: "user", content: "work" }, assistant] }, ctx);
  }
}

function resetTurn() {
  beginTurn();
  clearAllBuckets();
}

test("latch backoff starts at five minutes, doubles and caps", () => {
  const state = createErrorNoticeLatchState();
  let now = 1_000;
  let decision = evaluateErrorNotice(state, "network", now);
  assert.equal(decision.emit, true);
  assert.equal(decision.suppressedCount, 0);
  assert.equal(state.entries.network.backoffMs, ERROR_NOTICE_BASE_BACKOFF_MS);

  decision = evaluateErrorNotice(state, "network", now + ERROR_NOTICE_BASE_BACKOFF_MS - 1);
  assert.equal(decision.emit, false);

  now += ERROR_NOTICE_BASE_BACKOFF_MS;
  decision = evaluateErrorNotice(state, "network", now);
  assert.equal(decision.emit, true);
  assert.equal(decision.suppressedCount, 1);
  assert.equal(state.entries.network.backoffMs, ERROR_NOTICE_BASE_BACKOFF_MS * 2);

  for (let i = 0; i < 6; i += 1) {
    now += state.entries.network.backoffMs;
    decision = evaluateErrorNotice(state, "network", now);
    assert.equal(decision.emit, true);
  }
  assert.equal(state.entries.network.backoffMs, ERROR_NOTICE_MAX_BACKOFF_MS);
  clearErrorNoticeLatches(state);
  assert.equal(Object.keys(state.entries).length, 0);
});

test("successful assistant turn predicate excludes error and aborted", () => {
  assert.equal(isSuccessfulAssistantTurn({ stopReason: "stop" }), true);
  assert.equal(isSuccessfulAssistantTurn({ stopReason: "toolUse" }), true);
  assert.equal(isSuccessfulAssistantTurn({ stopReason: "error" }), false);
  assert.equal(isSuccessfulAssistantTurn({ stopReason: "aborted" }), false);
  assert.equal(isSuccessfulAssistantTurn(null), false);
});

test("notice text is bounded to 400 chars and carries class plus suppressed count", () => {
  for (const clazz of ["network", "rate_limit", "server_error", "auth", "api"]) {
    const text = formatErrorNotice(clazz, "x".repeat(500), 12);
    assert.ok(text.length <= 400, `${clazz} notice must stay under 400 chars`);
    assert.ok(!text.includes("\u2014"), "notice avoids em dash");
    assert.ok(text.includes("12 similar notices suppressed"));
  }
});

test("ten consecutive network errors in ten minutes emit at most two notices", async () => {
  const pi = makePi();
  registerAgentEndApiErrorHandler(pi);
  const ctx = makeCtx("outage-network");
  getState(ctx).enforcementActive = true;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    for (let i = 0; i < 10; i += 1) {
      resetTurn();
      await emitRunEndingError(pi, ctx, "Connection error: fetch failed");
      now += 60_000;
    }
  } finally {
    Date.now = realNow;
  }
  assert.ok(pi.sent.length >= 1 && pi.sent.length <= 2, `expected 1-2 notices, got ${pi.sent.length}`);
  const texts = pi.sent.map((s) => s.params.content[0].text);
  assert.equal(texts.length, 2, "first immediate, next only after the five minute backoff");
  assert.match(texts[0], /Network error ended the run/);
  assert.match(texts[1], /similar notices? suppressed/);
  assert.ok(texts.every((text) => text.length <= 400));
});

test("rate-limit and network classes latch independently", async () => {
  const pi = makePi();
  registerAgentEndApiErrorHandler(pi);
  const ctx = makeCtx("outage-classes");
  getState(ctx).enforcementActive = true;
  let now = 2_000_000;
  Date.now = () => now;
  try {
    resetTurn();
    await emitRunEndingError(pi, ctx, "Connection error: socket hang up");
    now += 1_000;
    resetTurn();
    await emitRunEndingError(pi, ctx, "429 rate limit exceeded");
    now += 1_000;
    resetTurn();
    await emitRunEndingError(pi, ctx, "429 rate limit exceeded");
  } finally {
    Date.now = realNow;
  }
  assert.equal(pi.sent.length, 2, "network emits once, rate-limit emits once on its own latch");
  assert.match(pi.sent[0].params.content[0].text, /Network error ended the run/);
  assert.match(pi.sent[1].params.content[0].text, /Rate limit ended the run/);
});

test("a successful assistant turn clears every error notice latch", async () => {
  const pi = makePi();
  registerAgentEndApiErrorHandler(pi);
  const ctx = makeCtx("outage-recovery");
  getState(ctx).enforcementActive = true;
  let now = 3_000_000;
  Date.now = () => now;
  try {
    resetTurn();
    await emitRunEndingError(pi, ctx, "Connection error: fetch failed");
    assert.equal(pi.sent.length, 1);
    resetTurn();
    await emitRunEndingError(pi, ctx, "", "stop");
    assert.equal(pi.sent.length, 1, "successful turn itself emits no notice");
    now += 1_000;
    resetTurn();
    await emitRunEndingError(pi, ctx, "Connection error: fetch failed");
  } finally {
    Date.now = realNow;
  }
  assert.equal(pi.sent.length, 2, "cleared latch emits immediately after recovery");
});

test.after(() => {
  rmSync(HOME, { recursive: true, force: true });
});
