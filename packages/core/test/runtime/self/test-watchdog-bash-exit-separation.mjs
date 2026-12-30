import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HOME = mkdtempSync(join(tmpdir(), "bash-exit-separation-home-"));
process.env.HOME = HOME;
process.env.BRAID_HOME = join(HOME, "braid");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const analyticsExtension = (await import(join(ROOT, "dist/extensions/heartbeat/analytics/index.js"))).default;
const autoRecoveryExtension = (await import(join(ROOT, "dist/extensions/self/auto-recovery/index.js"))).default;
const { classifyToolOutcome } = await import(join(ROOT, "dist/lib/detection/tool-outcome.js"));
const { recordTurnMetrics, resetMetrics, isDegraded, getDegradationReasons, getMetricsSummary } =
  await import(join(ROOT, "dist/lib/detection/degradation-detector.js"));
const { clearAllBuckets } = await import(join(ROOT, "dist/lib/utils/injection-tracker.js"));
const { beginTurn } = await import(join(ROOT, "dist/lib/enforcement/turn-dedup.js"));

function makePi() {
  const handlers = new Map();
  const sent = [];
  return {
    handlers,
    sent,
    on(name, fn) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
    },
    registerCommand() {},
    registerTool() {},
    sendUserMessage() {},
    async emit(name, event, ctx) {
      for (const fn of handlers.get(name) ?? []) await fn(event, ctx);
    },
    sendMessage(params, options) {
      sent.push({ params, options });
    },
  };
}

function makeCtx(sessionId) {
  return {
    cwd: HOME,
    ui: { notify() {}, setStatus() {} },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => join(HOME, `${sessionId}.jsonl`),
      getBranch: () => [],
    },
  };
}

function metricEntry(turn, toolCalls, errors, consecutiveErrors) {
  return {
    turnNumber: turn,
    avgTurnDurationMs: 100,
    toolCalls,
    errors,
    inputTokens: 10,
    outputTokens: 5,
    errorRate: toolCalls > 0 ? errors / toolCalls : 0,
    toolSuccessRate: toolCalls > 0 ? ((toolCalls - errors) / toolCalls) * 100 : 100,
    memoryUsagePercent: 40,
    consecutiveErrors,
    tokenUsage: { input: 10, output: 5 },
  };
}

async function emitToolOutcome(pi, ctx, { id, toolName, isError, text, details, structuredContent }) {
  await pi.emit("tool_execution_start", { toolCallId: id, toolName, args: {} }, ctx);
  await pi.emit(
    "tool_execution_end",
    {
      toolCallId: id,
      toolName,
      isError,
      result: {
        content: [{ type: "text", text }],
        details,
        structuredContent,
      },
    },
    ctx,
  );
}

function autoRecoverySends(pi) {
  return pi.sent.filter(
    (entry) =>
      entry.params?.customType === "auto-recovery" &&
      /System Degradation Detected|External Degradation/.test(entry.params?.content?.[0]?.text ?? ""),
  );
}

test("argv run tool exit codes classify as expected non-zero, harness failures as system errors", () => {
  assert.equal(
    classifyToolOutcome({
      toolName: "run",
      isError: true,
      details: { exit_code: 1 },
      text: "exit 1 · 5ms",
    }),
    "expected_exit_nonzero",
  );
  assert.equal(
    classifyToolOutcome({
      toolName: "run",
      isError: true,
      details: { timed_out: true, exit_code: null },
      text: "timed out after 100ms: killed",
    }),
    "tool_system_error",
  );
  assert.equal(
    classifyToolOutcome({
      toolName: "run",
      isError: true,
      details: { spawn_error: "ENOENT" },
      text: "could not start tool: ENOENT",
    }),
    "tool_system_error",
  );
});

test("five bash exit-1 results produce no degradation reasons and zero recovery whispers", async () => {
  clearAllBuckets();
  beginTurn();
  const pi = makePi();
  const ctx = makeCtx("bash-exit-session");
  analyticsExtension(pi);
  autoRecoveryExtension(pi);
  resetMetrics(ctx);
  recordTurnMetrics(ctx, metricEntry(1, 0, 0, 0));

  for (let i = 0; i < 5; i += 1) {
    await emitToolOutcome(pi, ctx, {
      id: `bash-${i}`,
      toolName: "bash",
      isError: true,
      text: "grep: no matches\n\nCommand exited with code 1",
      details: { exit_code: 1 },
      structuredContent: { exit_code: 1 },
    });
  }
  for (let i = 0; i < 10; i += 1) await pi.emit("turn_start", {}, ctx);

  const summary = getMetricsSummary(ctx);
  assert.equal(summary.commandExitNonzero, 5, "non-zero exits are tallied separately");
  assert.equal(summary.avgErrorRate, 0, "bash exit 1 must not feed errorRate");
  assert.deepEqual(getDegradationReasons(ctx), [], "no degradation reasons from bash exit 1");
  assert.equal(isDegraded(ctx), false);
  assert.equal(autoRecoverySends(pi).length, 0, "no auto-recovery degradation whisper");
});

test("provider-class tool errors still trigger degradation and recovery whisper", async () => {
  clearAllBuckets();
  beginTurn();
  const pi = makePi();
  const ctx = makeCtx("provider-error-session");
  analyticsExtension(pi);
  autoRecoveryExtension(pi);
  resetMetrics(ctx);
  recordTurnMetrics(ctx, metricEntry(1, 0, 0, 0));

  for (let i = 0; i < 5; i += 1) {
    await emitToolOutcome(pi, ctx, {
      id: `read-${i}`,
      toolName: "read",
      isError: true,
      text: "ENOENT: no such file or directory",
      details: {},
      structuredContent: null,
    });
  }
  recordTurnMetrics(ctx, metricEntry(2, 5, 5, 5));
  for (let i = 0; i < 10; i += 1) await pi.emit("turn_start", {}, ctx);

  assert.equal(isDegraded(ctx), true, "genuine system errors still degrade the verdict");
  assert.ok(getDegradationReasons(ctx).length > 0);
  const sends = autoRecoverySends(pi);
  assert.ok(sends.length >= 1, "degradation whisper still triggers for provider-class errors");
  assert.match(sends[0].params.content[0].text, /System Degradation Detected/);
});

test.after(() => {
  rmSync(HOME, { recursive: true, force: true });
});
