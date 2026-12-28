import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const tmpBase = mkdtempSync(join(tmpdir(), "tool-outcome-class-"));
process.env.HOME = tmpBase;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const { classifyToolOutcome, toolOutcomeText } = await import(
  join(ROOT, "dist/lib/detection/tool-outcome.js")
);
const {
  recordTurnMetrics,
  recordCommandExitNonzero,
  getMetricsSummary,
  isDegraded,
  getDegradationReasons,
  resetMetrics,
} = await import(join(ROOT, "dist/lib/detection/degradation-detector.js"));

test("bash non-zero exits via structuredContent.exit_code classify as expected_exit_nonzero", () => {
  assert.equal(
    classifyToolOutcome({ toolName: "bash", isError: true, structuredContent: { exit_code: 1 }, text: "no matches" }),
    "expected_exit_nonzero",
  );
  assert.equal(
    classifyToolOutcome({ toolName: "bash", isError: true, structuredContent: { exit_code: 2 } }),
    "expected_exit_nonzero",
  );
  assert.equal(
    classifyToolOutcome({ toolName: "bash", isError: false, structuredContent: { exit_code: 0 } }),
    "ok",
  );
});

test("bash non-zero exit line fallback works when structuredContent stripped, ignoring cwd trailer", () => {
  const text = "grep: nothing found\n\nCommand exited with code 1\n[cwd /tmp/project]";
  assert.equal(
    classifyToolOutcome({ toolName: "bash", isError: true, text }),
    "expected_exit_nonzero",
  );
});

test("timeout mentioning secondary shell exit code is a harness system error, never expected exit", () => {
  const text =
    "partial output\n\nCommand timed out after 15 seconds. The shell exited with code 0 after 0.1 seconds, but background processes remained.";
  assert.equal(classifyToolOutcome({ toolName: "bash", isError: true, text }), "tool_system_error");
  assert.equal(
    classifyToolOutcome({
      toolName: "bash",
      isError: true,
      text: "Working directory does not exist: /nonexistent\nCommand exited with code 1",
    }),
    "tool_system_error",
  );
});

test("policy denials and non-bash tool errors are separated from expected shell exits", () => {
  assert.equal(
    classifyToolOutcome({ toolName: "bash", isError: true, text: "Command auto-denied: policy block" }),
    "policy_denied",
  );
  assert.equal(
    classifyToolOutcome({ toolName: "read", isError: true, text: "ENOENT: no such file" }),
    "tool_system_error",
  );
  assert.equal(
    classifyToolOutcome({ toolName: "bash", isError: true, text: "" }),
    "tool_system_error",
  );
});

test("toolOutcomeText extracts only text blocks without stringifying objects", () => {
  assert.equal(
    toolOutcomeText([
      { type: "text", text: "hello" },
      { type: "image", data: "BASE64" },
      { type: "text", text: "world" },
    ]),
    "hello\nworld",
  );
  assert.equal(toolOutcomeText(null), "");
});

function metric(turn, toolCalls, errors, consecutiveErrors) {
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

test("session-cumulative deltas with tiny window counts do not trip rate clauses (min 20 window calls)", () => {
  const ctx = { sessionManager: { getSessionId: () => "s1", getSessionFile: () => "/tmp/s1.jsonl" } };
  resetMetrics(ctx);
  recordTurnMetrics(ctx, metric(1, 0, 0, 0));
  recordTurnMetrics(ctx, metric(2, 4, 1, 1));
  recordTurnMetrics(ctx, metric(3, 8, 2, 1));
  // Window errors delta = 2 over 8 calls = 25% rate, but only 8 tool calls in window (< 20).
  assert.equal(isDegraded(ctx), false, "small-denominator window rate is not a degradation verdict");
  assert.deepEqual(getDegradationReasons(ctx), []);
});

test("commandExitNonzero is tracked separately and excluded from errorRate and reasons", () => {
  const ctx = { sessionManager: { getSessionId: () => "s2", getSessionFile: () => "/tmp/s2.jsonl" } };
  resetMetrics(ctx);
  recordTurnMetrics(ctx, metric(1, 0, 0, 0));
  recordTurnMetrics(ctx, metric(2, 25, 0, 0));
  for (let i = 0; i < 8; i += 1) recordCommandExitNonzero(ctx);
  const summary = getMetricsSummary(ctx);
  assert.equal(summary.commandExitNonzero, 8);
  assert.equal(summary.degraded, false);
  assert.equal(isDegraded(ctx), false);
  resetMetrics(ctx);
  assert.equal(getMetricsSummary(ctx).commandExitNonzero, 0, "resetMetrics clears commandExitNonzero");
});

test("clean-interval hysteresis: clean intervals require real tool calls with zero new errors", () => {
  const ctx = { sessionManager: { getSessionId: () => "s3", getSessionFile: () => "/tmp/s3.jsonl" } };
  resetMetrics(ctx);
  // Storm of 2 consecutive errors followed by intervals with real new system errors even when last snapshot ends clean.
  recordTurnMetrics(ctx, metric(1, 0, 0, 0));
  recordTurnMetrics(ctx, metric(2, 20, 2, 2));
  // Interval 2->3: 5 more system errors (errors 2->7) even if consecutiveErrors snapshot field says 0 (reset mid-interval by a success).
  recordTurnMetrics(ctx, metric(3, 40, 7, 0));
  assert.equal(isDegraded(ctx), true, "errors added in interval keep degradation latched despite consecutiveErrors reset");
  // Now two genuine clean intervals with tool calls and zero new system errors:
  recordTurnMetrics(ctx, metric(4, 50, 7, 0));
  assert.equal(isDegraded(ctx), true, "one clean interval not enough");
  recordTurnMetrics(ctx, metric(5, 60, 7, 0));
  assert.equal(isDegraded(ctx), false, "two zero-error-delta intervals with tool activity recover verdict");
  assert.deepEqual(getDegradationReasons(ctx).filter((r) => /error rate/i.test(r)), []);
});
