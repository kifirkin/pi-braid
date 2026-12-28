/**
 * Usage-driven auto-arm: summarizing compaction, post-cut growth baseline,
 * and completion-anchored cooldown.
 *
 * Pinned here:
 *   1. Auto-arm queues a SUMMARIZING compaction (no SLIDE_MODE), fires at
 *      agent_settled only when idle, and arms auto-resume for after landing.
 *   2. Raw getBranch().length still containing pre-cut ancestors never re-opens
 *      the gate: only +10pp above the measured POST-CUT usage baseline opens it,
 *      and cooldown (120s since completion) must also have elapsed.
 *   3. Cooldown and growth gates do not bank hysteresis credit behind them.
 *   4. No double-arm while already queued; a failed cycle records no baseline
 *      and starts no completion cooldown.
 *   5. First arm of a session requires only usage >= armPercent; explicit
 *      context_compress(action="slide") is not gated by the auto cooldown.
 *
 * Run: node --test test/runtime/memory/test-auto-arm-hysteresis.mjs
 * (also runs standalone: node test/runtime/memory/test-auto-arm-hysteresis.mjs)
 */

import { after, test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "auto-arm-hysteresis-home-"));
process.env.HOME = FAKE_HOME;
process.env.PI_CODING_AGENT_DIR = join(FAKE_HOME, ".pi", "agent");
mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
writeFileSync(
  join(process.env.PI_CODING_AGENT_DIR, "settings.json"),
  JSON.stringify({
    braid: { context: { contextLimitTokens: 200_000, contextAutoCompact: { enabled: true, armPercent: 60, confirmTicks: 2 } } },
  }),
);

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const D = join(ROOT, "dist");

const compressMod = await import(
  join(D, "extensions/memory/context-manager/handlers/tools/context-compress.js")
);
const autoArmMod = await import(
  join(D, "extensions/memory/context-manager/handlers/tools/context-compress/auto-arm.js")
);
const { getCmState } = await import(
  join(D, "extensions/memory/context-manager/handlers/shared.js")
);
const { getState } = await import(join(D, "extensions/enforcement/state.js"));
const { readPendingCompactions } = compressMod;

const WINDOW = 200_000;

let worldSeq = 0;

function makeFakePi() {
  const handlers = new Map();
  const tools = new Map();
  return {
    handlers,
    tools,
    appended: [],
    on(event, handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerTool(def) {
      tools.set(def.name, def);
    },
    sendMessage() {
      return {};
    },
    appendEntry(type, data) {
      this.appended.push({ type, data });
    },
    async _emit(event, ...args) {
      const name = typeof event === "string" ? event : event.type;
      for (const h of handlers.get(name) ?? []) {
        await Promise.resolve(h(event, ...args));
      }
    },
  };
}

/**
 * Fake session whose branch NEVER drops old ancestors on compaction (like
 * pi-core's append-only getBranch()). Post-cut usage is supplied by an
 * assistant usage record after the compaction entry so measureLiveUsage
 * reports an exact post-cut percent while raw branch.length stays large.
 */
function makeWorld(prePercent = 79) {
  const sessionId = `auto-arm-test-${++worldSeq}`;
  const branch = [];
  for (let i = 0; i < 40; i++) {
    branch.push({
      id: `e${i}`,
      type: "message",
      message: {
        role: i % 2 ? "assistant" : "user",
        content: [{ type: "text", text: `msg ${i} ${"x".repeat(4_000)}` }],
        timestamp: 1_000 + i,
      },
    });
  }
  // Usage-backed exact pre-cut meter reading.
  const last = branch[branch.length - 1];
  last.message.role = "assistant";
  last.message.usage = { totalTokens: Math.round((prePercent / 100) * WINDOW) };

  const sessionFile = join(FAKE_HOME, `${sessionId}.jsonl`);
  const pi = makeFakePi();
  compressMod.registerContextCompress(pi);

  const ctx = {
    cwd: "/tmp/test",
    mode: "test",
    hasUI: false,
    isIdle: () => true,
    compactCalls: [],
    compact(options) {
      this.compactCalls.push(options);
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => sessionFile,
      getBranch: () => branch,
      getTree: () => branch.map((e) => ({ entry: e, children: [], label: undefined })),
      getChildren: () => [],
      getLabel: () => undefined,
      appendCustomEntry(type, data) {
        branch.push({ id: `custom-${branch.length}`, type, data });
      },
    },
    model: { contextWindow: WINDOW },
  };
  pi.appendEntry = (type, data) => ctx.sessionManager.appendCustomEntry(type, data);

  async function landWithUsagePercent(postPercent) {
    const entryId = `c-${branch.length}`;
    const firstKeptId = `post-anchor-${branch.length}`;
    branch.push({
      id: firstKeptId,
      type: "message",
      message: { role: "user", content: [{ type: "text", text: "post-cut kept work" }] },
    });
    branch.push({
      id: entryId,
      type: "compaction",
      summary: "auto compaction summary",
      firstKeptEntryId: firstKeptId,
      tokensBefore: Math.round((prePercent / 100) * WINDOW),
      timestamp: Date.now(),
    });
    branch.push({
      id: `a-${branch.length}`,
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "resumed" }],
        usage: { totalTokens: Math.round((postPercent / 100) * WINDOW) },
        timestamp: Date.now() + 1,
      },
    });
    await pi._emit(
      {
        type: "session_compact",
        reason: "manual",
        willRetry: false,
        compactionEntry: branch.find((e) => e.id === entryId),
      },
      ctx,
    );
    return { entryId, firstKeptId, branchLength: branch.length };
  }

  async function appendGrowthTo(percent) {
    branch.push({
      id: `g-${branch.length}`,
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "new work after the cut" }],
        usage: { totalTokens: Math.round((percent / 100) * WINDOW) },
        timestamp: Date.now() + 1,
      },
    });
  }

  return { pi, ctx, branch, landWithUsagePercent, appendGrowthTo };
}

test("auto-arm queues summarizing compaction, fires at idle agent_settled, arms auto-resume", async () => {
  const { pi, ctx } = makeWorld(79);

  const warm = compressMod.maybeArmAutoCompaction(pi, ctx);
  assert.equal(warm.armed, false);
  assert.match(warm.reason, /^warming 1\/2/);
  const armed = compressMod.maybeArmAutoCompaction(pi, ctx);
  assert.equal(armed.armed, true, "second qualifying heartbeat arms summarizing compaction");
  assert.equal(readPendingCompactions(ctx).length, 1);

  const dup = compressMod.maybeArmAutoCompaction(pi, ctx);
  assert.deepEqual(dup, { armed: false, reason: "already-pending" }, "no double-arm while queued");

  await pi._emit({ type: "turn_end", message: { role: "assistant", stopReason: "toolUse" }, toolResults: [] }, ctx);
  assert.equal(ctx.compactCalls.length, 0, "turn_end never fires the queued auto compaction");

  await pi._emit({ type: "agent_settled" }, ctx);
  assert.equal(ctx.compactCalls.length, 1, "agent_settled fires the compaction once");
  assert.deepEqual(ctx.compactCalls[0], {}, "no SLIDE_MODE or keep override: normal summarizing path");
  assert.equal(getState(ctx).autoResumeAfterCompaction, true, "auto-resume flag set for enforcement whisper");
  assert.equal(getCmState(ctx).slideMode ?? null, null, "auto-arm never arms slideMode");
});

test("raw branch with pre-cut ancestors does not re-open gate; +10pp post-cut growth and cooldown do", async () => {
  const { pi, ctx, branch, landWithUsagePercent, appendGrowthTo } = makeWorld(79);
  compressMod.maybeArmAutoCompaction(pi, ctx);
  compressMod.maybeArmAutoCompaction(pi, ctx);
  await pi._emit({ type: "agent_settled" }, ctx);
  assert.equal(ctx.compactCalls.length, 1);

  const landed = await landWithUsagePercent(65);
  assert.ok(
    landed.branchLength > 40,
    `raw getBranch() still holds ${branch.length} entries including all pre-cut ancestors`,
  );

  const t0 = Date.now();
  // Immediate heartbeat on post-cut 65% (still above 60% armPercent): held.
  for (const dt of [0, 1_000, 60_000]) {
    const held = compressMod.maybeArmAutoCompaction(pi, ctx, t0 + dt);
    assert.equal(held.armed, false, `no re-arm at dt=${dt}ms on unchanged post-cut reading`);
  }

  // Cooldown elapsed and usage climbed 5pp (below +10pp): still held, counter stays 0.
  await appendGrowthTo(69.5);
  const lowGrowth = compressMod.maybeArmAutoCompaction(pi, ctx, t0 + autoArmMod.AUTO_ARM_COOLDOWN_MS + 1_000);
  assert.equal(lowGrowth.armed, false, "growth below +10pp above post-cut baseline stays closed");
  assert.match(lowGrowth.reason, /cooling-down/);

  // Growth to +10pp during cooldown: cooldown refuses (and does not bank warming credit).
  await appendGrowthTo(76);
  const stillCooling = compressMod.maybeArmAutoCompaction(pi, ctx, t0 + 60_000);
  assert.equal(stillCooling.armed, false, "cooldown holds even after +10pp growth");
  assert.match(stillCooling.reason, /^cooldown \(/);

  // Cooldown elapsed + real +10pp growth from post-cut 65% baseline (now 76%): opens.
  const afterCooldown = t0 + autoArmMod.AUTO_ARM_COOLDOWN_MS + 2_000;
  const w1 = compressMod.maybeArmAutoCompaction(pi, ctx, afterCooldown);
  assert.equal(w1.armed, false, "first qualifying tick warms");
  assert.match(w1.reason, /^warming 1\/2/);
  const w2 = compressMod.maybeArmAutoCompaction(pi, ctx, afterCooldown + 1_000);
  assert.equal(w2.armed, true, "second qualifying tick after cooldown + growth arms");
});

test("post-cut baseline near or above threshold requires post-cut climb, not pre-cut memory", async () => {
  const { pi, ctx, landWithUsagePercent, appendGrowthTo } = makeWorld(80);
  compressMod.maybeArmAutoCompaction(pi, ctx);
  compressMod.maybeArmAutoCompaction(pi, ctx);
  await pi._emit({ type: "agent_settled" }, ctx);

  // Kept tail alone reads 72% post-cut (above the 60% arm threshold).
  await landWithUsagePercent(72);
  // Simulate baseline recorded long enough ago that cooldown has elapsed.
  const landedAt = Date.now() - autoArmMod.AUTO_ARM_COOLDOWN_MS - 1_000;
  autoArmMod.noteCompactionLandedForAutoArm(ctx, landedAt);
  assert.equal(
    compressMod.maybeArmAutoCompaction(pi, ctx, landedAt + autoArmMod.AUTO_ARM_COOLDOWN_MS + 2_000).armed,
    false,
    "72% post-cut baseline does not re-arm on 72% just because branch is above 60%",
  );
  await appendGrowthTo(82.5); // +10.5pp above post-cut 72%
  const later = landedAt + autoArmMod.AUTO_ARM_COOLDOWN_MS + 5_000;
  assert.equal(compressMod.maybeArmAutoCompaction(pi, ctx, later).armed, false, "warms once");
  assert.equal(compressMod.maybeArmAutoCompaction(pi, ctx, later + 1).armed, true, "arms on second tick");
});

test("a failed auto compaction records neither post-cut baseline nor completion cooldown", async () => {
  const { pi, ctx } = makeWorld(80);
  compressMod.maybeArmAutoCompaction(pi, ctx);
  compressMod.maybeArmAutoCompaction(pi, ctx);
  await pi._emit({ type: "agent_settled" }, ctx);
  assert.equal(ctx.compactCalls.length, 1);

  await pi._emit(
    { type: "session_compact_failed", reason: "manual", aborted: false, errorMessage: "boom", willRetry: false },
    ctx,
  );
  // Next tick (well past nothing - no completed compaction exists): only confirmTicks gate.
  const w1 = compressMod.maybeArmAutoCompaction(pi, ctx);
  assert.equal(w1.armed, false, "failure released latch and counter warms cleanly");
  assert.match(w1.reason, /^warming 1\/2/);
  const w2 = compressMod.maybeArmAutoCompaction(pi, ctx);
  assert.equal(w2.armed, true, "failed first cycle does not start a 120s completion cooldown");
  // Clean up pending queue for this session so it never fires later.
  await pi._emit({ type: "session_shutdown" }, ctx);
});

test("explicit context_compress(action=slide) still arms a raw slide during auto cooldown", async () => {
  const { pi, ctx, landWithUsagePercent } = makeWorld(79);
  compressMod.maybeArmAutoCompaction(pi, ctx);
  compressMod.maybeArmAutoCompaction(pi, ctx);
  await pi._emit({ type: "agent_settled" }, ctx);
  await landWithUsagePercent(65);
  const cooling = compressMod.maybeArmAutoCompaction(pi, ctx);
  assert.equal(cooling.armed, false, "auto-arm is cooling down");

  const tool = pi.tools.get("context_compress");
  const res = await tool.execute("explicit-1", { action: "slide", keep: 2 }, undefined, undefined, ctx);
  assert.equal(res.details?.slideTriggered, true, "explicit slide arms without auto cooldown gate");
  assert.equal(getCmState(ctx).slideMode?.active, true, "explicit slide keeps SLIDE_MODE semantics");
});

after(() => {
  rmSync(FAKE_HOME, { recursive: true, force: true });
});
