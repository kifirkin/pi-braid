/**
 * Single safe non-aborting compaction dispatcher: idle re-check, one pending
 * queue + one latch across timers, and cancellation on tree jump / shutdown.
 *
 * Run: node test/runtime/memory/test-compaction-safe-dispatch.mjs
 * or:  node --test test/runtime/memory/test-compaction-safe-dispatch.mjs
 */

import { after, test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "safe-dispatch-home-"));
process.env.HOME = FAKE_HOME;
process.env.PI_CODING_AGENT_DIR = join(FAKE_HOME, ".pi", "agent");
mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });

const HERE = dirname(fileURLToPath(import.meta.url));
const D = join(HERE, "..", "..", "..", "dist");

const { registerContextCompress } = await import(
  join(D, "extensions/memory/context-manager/handlers/tools/context-compress.js")
);
const { triggerCompactionRetry, triggerFailsafeCompaction } = await import(
  join(D, "extensions/memory/context-manager/handlers/compaction-retry-triggers.js")
);
const { compactionRetryState, resetCompactionRetry } = await import(
  join(D, "extensions/memory/context-manager/handlers/shared.js")
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let worldSeq = 0;
function makeWorld({ idle = false } = {}) {
  const handlers = new Map();
  const tools = new Map();
  const pi = {
    tools,
    on(event, fn) {
      handlers.set(event, [...(handlers.get(event) ?? []), fn]);
    },
    registerTool(def) {
      tools.set(def.name, def);
    },
    sendMessage() {},
    appendEntry() {},
    async _emit(type, event = {}, ctx) {
      for (const fn of handlers.get(type) ?? []) await Promise.resolve(fn({ type, ...event }, ctx));
    },
  };
  const branch = Array.from({ length: 60 }, (_, i) => ({
    id: `e${i}`,
    type: "message",
    message: { role: i % 2 ? "assistant" : "user", content: [{ type: "text", text: `m${i} ${"x".repeat(100)}` }] },
  }));
  let isIdle = idle;
  const id = `sd-${++worldSeq}`;
  const ctx = {
    cwd: "/tmp/test",
    mode: "test",
    hasUI: false,
    isIdle: () => isIdle,
    compactCalls: [],
    compact(options) {
      ctx.compactCalls.push(options);
      return Promise.resolve();
    },
    sessionManager: {
      getSessionId: () => id,
      getSessionFile: () => join(FAKE_HOME, `${id}.jsonl`),
      getBranch: () => branch,
      appendCustomEntry(type, data) {
        branch.push({ id: `${id}-custom-${branch.length}`, type, data });
      },
    },
    model: { contextWindow: 200_000 },
  };
  pi.appendEntry = (type, data) => ctx.sessionManager.appendCustomEntry(type, data);
  registerContextCompress(pi);
  return { pi, ctx, branch, tools, setIdle: (v) => { isIdle = v; } };
}

after(() => {
  resetCompactionRetry();
  rmSync(FAKE_HOME, { recursive: true, force: true });
});

test("non-idle fail-safe and non-idle retry timer never call ctx.compact until idle agent_settled", async () => {
  const { pi, ctx, setIdle } = makeWorld({ idle: false });
  await pi._emit("tool_execution_start", { toolCallId: "t1", toolName: "bash" }, ctx);

  triggerFailsafeCompaction(ctx);
  triggerCompactionRetry(pi, ctx, 1, "test retry"); // 3s backoff
  await sleep(3_200);
  assert.equal(
    ctx.compactCalls.length,
    0,
    "retry timer and fail-safe macrotask both stay silent on a non-idle session",
  );

  // Even an agent_settled event while ctx.isIdle() reports false cannot fire.
  await pi._emit("agent_settled", {}, ctx);
  await sleep(20);
  assert.equal(ctx.compactCalls.length, 0, "dispatcher re-checks ctx.isIdle() at invocation");

  await pi._emit("tool_execution_end", { toolCallId: "t1", toolName: "bash" }, ctx);
  setIdle(true);
  await pi._emit("agent_settled", {}, ctx);
  await sleep(30);
  assert.ok(ctx.compactCalls.length <= 1, "at most one ctx.compact() on the idle settle");
  await pi._emit("session_shutdown", {}, ctx);
  resetCompactionRetry();
});

test("multiple timers and arms share one queue and latch: at most one compact per settle", async () => {
  const { pi, ctx, tools, setIdle } = makeWorld({ idle: false });
  const compactTool = tools.get("context_compress");
  await pi._emit("tool_execution_start", { toolCallId: "cc", toolName: "context_compress" }, ctx);
  await compactTool.execute("cc", { action: "compact" }, undefined, undefined, ctx);
  await pi._emit("tool_execution_end", { toolCallId: "cc", toolName: "context_compress" }, ctx);

  triggerFailsafeCompaction(ctx);
  triggerFailsafeCompaction(ctx);
  await sleep(30);
  assert.equal(ctx.compactCalls.length, 0);

  setIdle(true);
  await pi._emit("agent_settled", {}, ctx);
  await sleep(30);
  assert.equal(ctx.compactCalls.length, 1, "concurrent timers and arms coalesce to one compact call");
  void compactionRetryState;
  await pi._emit("session_shutdown", {}, ctx);
});

for (const treeEvent of ["session_before_tree", "session_tree"]) {
  test(`queued compaction cleared on ${treeEvent}: agent_settled makes zero ctx.compact() calls`, async () => {
    const { pi, ctx, tools, setIdle } = makeWorld({ idle: false });
    setIdle(true);
    const compactTool = tools.get("context_compress");
    // Arm while inside its own tool execution (active tool id parks it).
    await pi._emit("tool_execution_start", { toolCallId: "cc", toolName: "context_compress" }, ctx);
    await compactTool.execute("cc", { action: "slide", keep: 10 }, undefined, undefined, ctx);
    await pi._emit("tool_execution_end", { toolCallId: "cc", toolName: "context_compress" }, ctx);

    // Tree jump to an ancestor before settle.
    await pi._emit(treeEvent, { targetId: "e5", newLeafId: "e5", oldLeafId: "e59" }, ctx);
    setIdle(true);
    await pi._emit("agent_settled", {}, ctx);
    await sleep(30);
    assert.equal(ctx.compactCalls.length, 0, `zero ctx.compact() after ${treeEvent}`);
  });
}

test("session_shutdown cancels pending compactions and drain timers permanently", async () => {
  const { pi, ctx, tools, setIdle } = makeWorld({ idle: false });
  const compactTool = tools.get("context_compress");
  await pi._emit("tool_execution_start", { toolCallId: "cc", toolName: "context_compress" }, ctx);
  await compactTool.execute("cc", { action: "compact" }, undefined, undefined, ctx);
  await pi._emit("tool_execution_end", { toolCallId: "cc", toolName: "context_compress" }, ctx);

  triggerFailsafeCompaction(ctx);
  await pi._emit("session_shutdown", {}, ctx);
  setIdle(true);
  await pi._emit("agent_settled", {}, ctx);
  await sleep(30);
  assert.equal(ctx.compactCalls.length, 0, "nothing fires after session_shutdown");
});
