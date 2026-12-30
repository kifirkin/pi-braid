/**
 * Context-lifecycle escalation must not call executeAutoCompact while pi-core
 * native compaction owns automatic compaction.
 *
 * Drives the real compiled before_agent_start hook over a fake pi/ctx at 88%
 * usage with the escalation step count met: with compaction.enabled=false the
 * braid auto-compaction notice is sent, with compaction.enabled=true it is not.
 *
 * Run: node test/runtime/lib/test-context-lifecycle-native-compaction-guard.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const W = 200_000;
const FAKE_HOME = mkdtempSync(join(tmpdir(), "native-compact-guard-"));
const FAKE_BRAID = mkdtempSync(join(tmpdir(), "native-compact-guard-braid-"));
const FAKE_AGENT_DIR = join(FAKE_HOME, ".pi", "agent");
process.env.HOME = FAKE_HOME;
process.env.BRAID_HOME = FAKE_BRAID;
process.env.PI_CODING_AGENT_DIR = FAKE_AGENT_DIR;
mkdirSync(FAKE_AGENT_DIR, { recursive: true });
process.on("exit", () => {
  rmSync(FAKE_HOME, { recursive: true, force: true });
  rmSync(FAKE_BRAID, { recursive: true, force: true });
});

const { clearAllBuckets } = await import("../../../dist/lib/utils/injection-tracker.js");
const { _resetForTests } = await import("../../../dist/lib/enforcement/turn-dedup.js");
const { _getState } = await import("../../../dist/extensions/memory/context-lifecycle/state.js");
const { nativeCompactionEnabled } = await import(
  "../../../dist/extensions/memory/context-lifecycle/before-agent-start.js"
);
const { default: contextLifecycleExtension } = await import(
  "../../../dist/extensions/memory/context-lifecycle/index.js"
);

writeSettings(true);

function writeSettings(nativeEnabled) {
  writeFileSync(
    join(FAKE_AGENT_DIR, "settings.json"),
    JSON.stringify({
      compaction: { enabled: nativeEnabled },
      braid: { context: { contextLimitTokens: W } },
    }),
  );
}

let seq = 0;
async function runTurnAtUsage(nativeEnabled) {
  writeSettings(nativeEnabled);
  clearAllBuckets();
  _resetForTests();
  const sent = [];
  const handlers = new Map();
  const pi = {
    handlers,
    on(event, fn) {
      handlers.set(event, [...(handlers.get(event) ?? []), fn]);
    },
    sendMessage(payload) {
      sent.push(payload);
    },
    sendUserMessage(text) {
      sent.push({ content: [{ type: "text", text: String(text) }] });
    },
    registerTool() {},
    setLabel() {},
    appendEntry() {},
  };
  const sessionId = `native-guard-${seq++}`;
  const ctx = {
    cwd: FAKE_HOME,
    sessionManager: {
      getSessionFile: () => `${sessionId}.jsonl`,
      getSessionId: () => sessionId,
      getEntries: () => [],
      getBranch: () => [],
      appendCustomMessageEntry: () => `e${seq++}`,
    },
    getContextUsage: () => ({
      percent: 88,
      tokens: Math.round((W * 88) / 100),
      contextWindow: W,
    }),
  };
  contextLifecycleExtension(pi);
  const turnHandlers = pi.handlers.get("before_agent_start") ?? [];
  assert.ok(turnHandlers.length > 0, "before_agent_start handler registered");
  const s = _getState(ctx);
  s.compactNudgeActive = true;
  s.compactNudgeEscalationSteps = 3;
  s.lastCompactNudgeTurn = 0;
  s.detector.pendingSignals.push({
    id: "sig-guard",
    type: "context_pressure",
    timestamp: Date.now(),
    turn: 1,
    data: {},
    confidence: 0.9,
  });
  for (const handler of turnHandlers) await handler({ prompt: "native guard fixture" }, ctx);
  return sent.map((m) => String(m?.content?.[0]?.text ?? m?.message ?? ""));
}

test("nativeCompactionEnabled reads pi settings and defaults true", () => {
  assert.equal(
    nativeCompactionEnabled({
      cwd: FAKE_HOME,
      sessionManager: { getSessionFile: () => "x.jsonl", getSessionId: () => "x" },
    }),
    true,
  );
  writeSettings(false);
  assert.equal(
    nativeCompactionEnabled({
      cwd: FAKE_HOME,
      sessionManager: { getSessionFile: () => "x.jsonl", getSessionId: () => "x" },
    }),
    false,
  );
});

test("escalation skips braid auto-compaction when native compaction is enabled", async () => {
  const bodies = await runTurnAtUsage(true);
  assert.ok(
    !bodies.some((b) => b.includes("Auto-compacting context")),
    `native compaction must own the loop; got: ${bodies.join("\n---\n")}`,
  );
});

test("escalation still runs braid auto-compaction when native compaction is disabled", async () => {
  const bodies = await runTurnAtUsage(false);
  assert.ok(
    bodies.some((b) => b.includes("Auto-compacting context")),
    `disabled native compaction must let braid escalate; got: ${bodies.join("\n---\n")}`,
  );
});
