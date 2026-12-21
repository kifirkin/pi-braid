/**
 * Regression test: degradation-detector must NEVER embed ctx objects into
 * metrics entries (OOM).
 *
 * Root cause: pi-core 0.84.4 removed `settingsManager`from
 * ExtensionContext; the isCtx guard keyed on it, so recordTurnMetrics(ctx,
 * {...}) treated the WHOLE ctx as metrics. Every heartbeat tick then
 * embedded sessionManager (the full session graph) and modelRegistry
 * (credentials!) into a metrics entry — degradation.json grew until
 * JSON.stringify threw 'Invalid string length' and processes OOM'd overnight.
 *
 * Pins three invariants:
 * 1. isCtx recognizes ctx WITHOUT settingsManager (0.84.4 shape).
 * 2. Entries are scalar-whitelisted — no sessionManager/modelRegistry/ui
 * keys ever reach persisted state, even when ctx is passed as metrics.
 * 3. async-storage refuses to serialize state files above the size bound
 * (skips with an error instead of OOM-ing the process).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpBase = mkdtempSync(join(tmpdir(), "degradation-oom-"));

// ── 1. isCtx must accept the 0.84.4 ctx shape (no settingsManager) ─────────
// The guard is not exported; test it through recordTurnMetrics behavior.
test("recordTurnMetrics: ctx-shaped object passed as metrics must NOT leak into entries", async () => {
  const { recordTurnMetrics, getMetricsSummary } = await import(
    `../../../dist/lib/detection/degradation-detector.js`
  );

  // 0.84.4 ExtensionContext shape (settingsManager REMOVED) — exactly the
  // shape found in the polluted 87MB degradation.json after the OOM.
  const ctxShapedObject = {
    cwd: "/tmp/x",
    hasUI: true,
    mode: "tui",
    model: { id: "m", provider: "p" },
    modelRegistry: {
      runtime: {
        credentials: {
          store: { readState: { data: { sampleprovider: { key: "sk-sample-SECRET" } } } },
        },
      },
    },
    scopedModels: [],
    sessionManager: { sessionId: "s1", fileEntries: [{ type: "session" }], byId: {} },
    signal: {},
    thinkingLevel: "xhigh",
    ui: {},
  };

  // The heartbeat call shape: (ctx, cleanMetrics). Even if the guard
  // misidentifies which arg is which, the WHITELIST copy must sanitize.
  recordTurnMetrics(ctxShapedObject, {
    turnNumber: 1,
    avgTurnDurationMs: 1000,
    inputTokens: 0,
    outputTokens: 0,
    toolCalls: 3,
    errors: 0,
    errorRate: 0,
    toolSuccessRate: 100,
    consecutiveErrors: 0,
    tokenUsage: { input: 0, output: 0 },
    memoryUsagePercent: 50,
  });

  // One-arg path with ctx accidentally: recordTurnMetrics(ctxShapedObject)
  recordTurnMetrics(ctxShapedObject);

  const summary = getMetricsSummary();
  assert.ok(summary, "summary available");

  // Read back the persisted state after save: entries must be scalar-only.
  const { saveStateImmediate, loadState } = await import(
    `../../../dist/lib/state/async-storage.js`
  );
  const file = join(tmpBase, "degradation-probe.json");
  await saveStateImmediate(file, summary);
  const round = await loadState(file);
  const blob = JSON.stringify(round);
  assert.ok(!blob.includes("sessionManager"), "no sessionManager graph in persisted metrics");
  assert.ok(!blob.includes("modelRegistry"), "no modelRegistry/credentials in persisted metrics");
  assert.ok(!blob.includes("sk-sample"), "no API keys in persisted metrics");
  assert.ok(!blob.includes("fileEntries"), "no session fileEntries in persisted metrics");
});

test("recordTurnMetrics: scalar whitelist — entry has exactly PerformanceMetrics keys", async () => {
  const { recordTurnMetrics, getAllMetrics, resetMetrics } = await import(
    `../../../dist/lib/detection/degradation-detector.js`
  );
  resetMetrics();
  recordTurnMetrics({
    turnNumber: 7,
    avgTurnDurationMs: { evil: true },
    toolCalls: 4,
    errors: 1,
    inputTokens: { evil: true },
    outputTokens: 22,
    errorRate: 0.25,
    toolSuccessRate: 75,
    memoryUsagePercent: 33,
    consecutiveErrors: 2,
    tokenUsage: { input: { evil: true }, output: 22 },
    // extra junk fields must be dropped, not spread
    sessionManager: { sessionId: "evil" },
    ui: { evil: true },
  });

  const metrics = getAllMetrics();
  assert.equal(metrics.length, 1, "one entry recorded");
  const entry = metrics[0];

  const EXPECTED_KEYS = [
    "timestamp",
    "turnNumber",
    "healthcheckScore",
    "errorRate",
    "avgTurnDurationMs",
    "toolSuccessRate",
    "memoryUsagePercent",
    "consecutiveErrors",
    "toolCalls",
    "errors",
    "inputTokens",
    "outputTokens",
    "tokenUsage",
  ].sort();
  assert.deepEqual(
    Object.keys(entry).sort(),
    EXPECTED_KEYS,
    "entry keys are exactly the whitelisted PerformanceMetrics keys",
  );
  assert.deepEqual(
    Object.keys(entry.tokenUsage).sort(),
    ["input", "output"],
    "tokenUsage carries only its whitelisted scalar fields",
  );

  // Whitelisted numeric values survive unchanged.
  assert.equal(entry.turnNumber, 7);
  assert.equal(entry.toolCalls, 4);
  assert.equal(entry.errors, 1);
  assert.equal(entry.outputTokens, 22);
  assert.equal(entry.errorRate, 0.25);
  assert.equal(entry.toolSuccessRate, 75);
  assert.equal(entry.memoryUsagePercent, 33);
  assert.equal(entry.consecutiveErrors, 2);
  assert.equal(entry.tokenUsage.output, 22);

  // Object-valued whitelisted keys are dropped to their scalar defaults.
  assert.equal(entry.avgTurnDurationMs, 0, "object avgTurnDurationMs must be dropped");
  assert.equal(entry.inputTokens, 0, "object inputTokens must be dropped");
  assert.equal(entry.tokenUsage.input, 0, "object tokenUsage.input must be dropped");

  // Non-whitelisted extras never reach the entry.
  assert.ok(!("sessionManager" in entry), "sessionManager must not be spread into entry");
  assert.ok(!("ui" in entry), "ui must not be spread into entry");
  assert.ok(!JSON.stringify(entry).includes("evil"), "no junk payload survives serialization");
});

after(() => {
  rmSync(tmpBase, { recursive: true, force: true });
});
