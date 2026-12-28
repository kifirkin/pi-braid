import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// Hermetic isolation BEFORE importing any dist modules (old hand-rolled tests do
// the same). Global pi settings.json carries compaction.enabled so project
// trust rules cannot change the mode the test intends to exercise.
const ROOT_HOME = mkdtempSync(join(tmpdir(), "hygiene-root-home-"));
const ROOT_BRAID = mkdtempSync(join(tmpdir(), "hygiene-root-braid-"));
process.env.HOME = ROOT_HOME;
process.env.BRAID_HOME = ROOT_BRAID;
mkdirSync(join(ROOT_HOME, ".pi", "agent"), { recursive: true });

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const D = join(ROOT, "dist");

const { registerTurnEndHygiene } = await import(
  join(D, "extensions/enforcement/handlers/register-turn-end-hygiene.js")
);
const { dispatchTurnEnd, clearHandlers } = await import(
  join(D, "lib/events/turn-end-coordinator.js")
);
const { getState } = await import(join(D, "extensions/enforcement/state.js"));
const { clearAllBuckets } = await import(join(D, "lib/utils/injection-tracker.js"));
const { _resetForTests: resetTurnDedup, beginTurn } = await import(
  join(D, "lib/enforcement/turn-dedup.js")
);
const {
  firePendingCompactionsIfSettled,
  getBatchSettleState,
  readPendingCompactions,
  clearPendingCompactions,
} = await import(
  join(D, "extensions/memory/context-manager/handlers/tools/context-compress/batch-settle.js")
);

function makeBranch(count = 300, tokensPerEntry = 500) {
  const text = "x".repeat(tokensPerEntry * 4);
  return Array.from({ length: count }, (_, i) => ({
    id: `m${i}`,
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text }] },
  }));
}

function makeWorld({ enabled, isIdle = true }) {
  clearHandlers();
  clearAllBuckets();
  resetTurnDedup();
  writeFileSync(
    join(ROOT_HOME, ".pi", "agent", "settings.json"),
    JSON.stringify({ compaction: { enabled } }),
  );
  const cwd = mkdtempSync(join(tmpdir(), "hygiene-safe-cwd-"));
  const branch = makeBranch();
  const compactCalls = [];
  const injections = [];
  const pi = {
    on: () => {},
    registerTool: () => {},
    sendMessage: (params, opts) => injections.push({ params, opts }),
    sendUserMessage: () => {},
  };
  let idleNow = isIdle;
  const ctx = {
    cwd,
    isIdle: () => idleNow,
    compact: (opts) => {
      compactCalls.push(opts);
      return Promise.resolve();
    },
    sessionManager: {
      getSessionId: () => `hygiene-${cwd}`,
      getSessionFile: () => join(cwd, "synthetic.jsonl"),
      getBranch: () => branch,
      getLabel: () => undefined,
    },
    model: { contextWindow: 200_000 },
    getContextUsage: () => ({
      tokens: branch.length * 500,
      contextWindow: 200_000,
      percent: ((branch.length * 500) / 200_000) * 100,
    }),
  };
  const state = getState(ctx);
  state.enforcementActive = true;
  state.lastCompactionTurn = -100;
  registerTurnEndHygiene(pi);
  return {
    ctx,
    compactCalls,
    injections,
    setIdle(v) { idleNow = v; },
    cleanup() {
      clearPendingCompactions(ctx);
      clearHandlers();
      clearAllBuckets();
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

async function endTurn(ctx, turnIndex, stopReason = "stop") {
  beginTurn();
  await dispatchTurnEnd(
    {
      turnIndex,
      message: { role: "assistant", content: [], stopReason },
      ctx: {
        getContextUsage: () => ctx.getContextUsage(),
      },
    },
    ctx,
  );
}

test("turn_end never calls ctx.compact when native compaction is enabled (nudge-only)", async () => {
  const w = makeWorld({ enabled: true, isIdle: false });
  try {
    await endTurn(w.ctx, 7, "stop");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(w.compactCalls.length, 0);
    assert.equal(getState(w.ctx).contextHygieneActs.total, 0);
  } finally {
    w.cleanup();
  }
});

test("when compaction.enabled=false, act queues via idle-safe scheduler and never fires on turn_end while non-idle", async () => {
  const w = makeWorld({ enabled: false, isIdle: false });
  try {
    await endTurn(w.ctx, 7, "stop");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(w.compactCalls.length, 0, "no ctx.compact while ctx.isIdle() is false");
    assert.equal(getState(w.ctx).contextHygieneActs.byKind.summarize, 1);
    assert.equal(getState(w.ctx).contextHygieneActs.byKind.slide ?? 0, 0);
    assert.ok(readPendingCompactions(w.ctx).length >= 1, "queued work retained for idle drain");

    w.setIdle(true);
    const st = getBatchSettleState(w.ctx);
    const fired = firePendingCompactionsIfSettled(w.ctx, st);
    assert.equal(fired, true, "idle drain fires the queued compaction once");
    await Promise.resolve();
    assert.equal(w.compactCalls.length, 1);
    const instructions = String(w.compactCalls[0]?.customInstructions ?? "");
    assert.ok(!instructions.includes("SLIDE_MODE"), "hygiene act must never use SLIDE_MODE");
  } finally {
    w.cleanup();
  }
});

test("toolUse loop boundary below backstop never queues a turn_end compaction", async () => {
  const w = makeWorld({ enabled: false, isIdle: false });
  try {
    await endTurn(w.ctx, 7, "toolUse");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(w.compactCalls.length, 0);
    assert.equal(readPendingCompactions(w.ctx).length, 0);
  } finally {
    w.cleanup();
  }
});
