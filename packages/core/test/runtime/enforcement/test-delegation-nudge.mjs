/**
 * Delegation nudge handler: turn-end advisory after the direct shell/edit
 * count crosses the delegation threshold with no subagent/orchestrate call.
 *
 * Drives the real registerDelegationNudge wiring through mocked pi handlers
 * and the turn-end coordinator.
 *
 * Run: node test/runtime/enforcement/test-delegation-nudge.mjs
 * (built first: npm run build)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const D = join(ROOT, "dist");

const FAKE_HOME = mkdtempSync(join(tmpdir(), "delegation-nudge-home-"));
process.env.HOME = FAKE_HOME;
mkdirSync(join(FAKE_HOME, ".pi", "agent"), { recursive: true });
writeFileSync(join(FAKE_HOME, ".pi", "agent", "settings.json"), "{}\n");

const {
  registerDelegationNudge,
  DELEGATION_NUDGE_THRESHOLD,
  DELEGATION_NUDGE_MAX_PER_BURST,
  DELEGATION_NUDGE_MAX_PER_HOUR,
  DELEGATION_NUDGE_SOURCE,
  formatDelegationNudge,
} = await import(join(D, "extensions/enforcement/handlers/register-delegation-nudge.js"));
const { dispatchTurnEnd, clearHandlers } = await import(
  join(D, "lib/events/turn-end-coordinator.js")
);
const { getState: getEnforcementState } = await import(
  join(D, "extensions/enforcement/state.js")
);
const { clearExtensionState } = await import(join(D, "lib/state/extension-state.js"));
const { clearAllBuckets, _setReprimeClockForTests, REPRIME_COOLDOWN_MS } = await import(
  join(D, "lib/utils/injection-tracker.js")
);
const { _resetForTests: resetTurnDedup, beginTurn } = await import(
  join(D, "lib/enforcement/turn-dedup.js")
);
const { setCompactionActive } = await import(
  join(D, "extensions/memory/context-manager/handlers/shared.js")
);

function makeWorld() {
  clearHandlers();
  clearAllBuckets();
  resetTurnDedup();
  delete process.env.BRAID_SESSION_ROLE;

  const clock = { now: 1_700_000_000_000 };
  let reprimeTick = 0;
  const handlers = new Map();
  const sent = [];
  const pi = {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    sendMessage(params, options) {
      sent.push({ params, options });
    },
    sendUserMessage() {},
    registerTool() {},
    registerCommand() {},
  };
  const tmp = mkdtempSync(join(tmpdir(), "delegation-nudge-"));
  const sessionFile = join(tmp, "synthetic-session.jsonl");
  const ctx = {
    cwd: tmp,
    isIdle: () => true,
    sessionManager: {
      getSessionFile: () => sessionFile,
      getSessionId: () => sessionFile,
      getBranch: () => [],
      getLabel: () => undefined,
    },
    model: { contextWindow: 200_000 },
  };
  clearExtensionState(ctx, "enforcement");
  clearExtensionState(ctx, "enforcement/delegation-nudge");
  registerDelegationNudge(pi, { now: () => clock.now });
  getEnforcementState(ctx).enforcementActive = true;

  async function fire(eventName, event) {
    for (const handler of handlers.get(eventName) ?? []) {
      await handler(event, ctx);
    }
  }
  async function callTool(toolName, count = 1) {
    for (let i = 0; i < count; i++) {
      await fire("tool_call", { toolName, input: {} });
    }
  }
  async function inputEvent() {
    await fire("input", { text: "new human turn" });
  }
  async function endTurn() {
    beginTurn();
    reprimeTick += REPRIME_COOLDOWN_MS + 1_000;
    _setReprimeClockForTests(clock.now + reprimeTick);
    await dispatchTurnEnd(
      {
        turnIndex: 1,
        message: { role: "assistant", content: [], stopReason: "stop" },
        toolResults: [],
      },
      ctx,
    );
  }
  return {
    ctx,
    sent,
    clock,
    callTool,
    inputEvent,
    endTurn,
    fire,
    cleanup() {
      _setReprimeClockForTests(null);
      setCompactionActive(false, ctx);
      clearHandlers();
      clearAllBuckets();
      clearExtensionState(ctx, "enforcement");
      clearExtensionState(ctx, "enforcement/delegation-nudge");
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}

function textOf(call) {
  return (call.params?.content ?? []).map((part) => part?.text ?? "").join("");
}

test("does not fire at or below the threshold", async () => {
  const w = makeWorld();
  try {
    await w.callTool("bash", DELEGATION_NUDGE_THRESHOLD);
    await w.endTurn();
    assert.equal(w.sent.length, 0);
  } finally {
    w.cleanup();
  }
});

test("fires once after the threshold is crossed and resets the counter", async () => {
  const w = makeWorld();
  try {
    await w.callTool("bash", DELEGATION_NUDGE_THRESHOLD + 1);
    await w.endTurn();
    assert.equal(w.sent.length, 1);
    const call = w.sent[0];
    assert.equal(call.params.details?._braidSource, DELEGATION_NUDGE_SOURCE);
    assert.equal(call.params.customType, "enforcement");
    assert.equal(call.options?.triggerTurn, false, "advisory parks without waking");
    assert.match(textOf(call), /Delegation check: 11 direct shell\/edit calls/);
    assert.ok(textOf(call).length <= 300);

    // Counter was reduced to zero, so the next turn with light work is quiet.
    await w.callTool("edit", 2);
    await w.endTurn();
    assert.equal(w.sent.length, 1);
  } finally {
    w.cleanup();
  }
});

test("delegation calls reset the direct-call counter", async () => {
  for (const delegation of ["subagent", "orchestrate"]) {
    const w = makeWorld();
    try {
      await w.callTool("bash", DELEGATION_NUDGE_THRESHOLD + 3);
      await w.callTool(delegation);
      await w.callTool("write", 1);
      await w.endTurn();
      assert.equal(w.sent.length, 0, `${delegation} must reset the counter`);
    } finally {
      w.cleanup();
    }
  }
});

test("counts every direct shell/edit family and ignores other tools", async () => {
  const w = makeWorld();
  try {
    for (const tool of ["bash", "edit", "write", "run", "filter", "sink"]) {
      await w.callTool(tool, 2);
    }
    await w.callTool("read", 20);
    await w.callTool("grep", 20);
    await w.endTurn();
    assert.equal(w.sent.length, 1);
    assert.match(textOf(w.sent[0]), /12 direct shell\/edit calls/);
  } finally {
    w.cleanup();
  }
});

test("never fires in a delegated role session", async () => {
  const w = makeWorld();
  try {
    process.env.BRAID_SESSION_ROLE = "worker";
    await w.callTool("bash", DELEGATION_NUDGE_THRESHOLD + 5);
    await w.endTurn();
    assert.equal(w.sent.length, 0);
  } finally {
    delete process.env.BRAID_SESSION_ROLE;
    w.cleanup();
  }
});

test("never fires while compaction is active", async () => {
  const w = makeWorld();
  try {
    await w.callTool("bash", DELEGATION_NUDGE_THRESHOLD + 2);
    setCompactionActive(true, w.ctx);
    await w.endTurn();
    assert.equal(w.sent.length, 0);
    setCompactionActive(false, w.ctx);
    await w.endTurn();
    assert.equal(w.sent.length, 1);
  } finally {
    w.cleanup();
  }
});

test("caps nudges per human turn group and resets burst on input", async () => {
  const w = makeWorld();
  try {
    for (let i = 0; i < DELEGATION_NUDGE_MAX_PER_BURST + 2; i++) {
      await w.callTool("bash", DELEGATION_NUDGE_THRESHOLD + 1);
      await w.endTurn();
    }
    assert.equal(w.sent.length, DELEGATION_NUDGE_MAX_PER_BURST);

    await w.inputEvent();
    await w.callTool("bash", DELEGATION_NUDGE_THRESHOLD + 1);
    await w.endTurn();
    assert.equal(w.sent.length, DELEGATION_NUDGE_MAX_PER_BURST + 1);
  } finally {
    w.cleanup();
  }
});

test("caps nudges per hour and re-arms in the next hour", async () => {
  const w = makeWorld();
  try {
    for (let i = 0; i < DELEGATION_NUDGE_MAX_PER_HOUR + 2; i++) {
      await w.inputEvent();
      await w.callTool("bash", DELEGATION_NUDGE_THRESHOLD + 1);
      await w.endTurn();
    }
    assert.equal(w.sent.length, DELEGATION_NUDGE_MAX_PER_HOUR);

    w.clock.now += 60 * 60 * 1000;
    await w.inputEvent();
    await w.callTool("bash", DELEGATION_NUDGE_THRESHOLD + 1);
    await w.endTurn();
    assert.equal(w.sent.length, DELEGATION_NUDGE_MAX_PER_HOUR + 1);
  } finally {
    w.cleanup();
  }
});

test("nudge text carries no em dash or internal labels", () => {
  const text = formatDelegationNudge(11);
  assert.ok(!text.includes("\u2014"), "no em dash");
  assert.ok(!/\bP\d-\d\b/.test(text), "no internal task label");
  assert.ok(!/\bwave\b/i.test(text), "no wave label");
  assert.ok(text.length <= 300);
});
