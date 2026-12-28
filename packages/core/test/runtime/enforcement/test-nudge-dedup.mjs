/**
 * Rotation nudge deduplication, driven through the registered turn_end and
 * tool_result handlers (registerRotationHandlers) instead of a local copy of
 * the decision logic.
 *
 * Pins the real suppression rules:
 * 1. An eligible turn_end emits one size notice and records nudge state.
 * 2. A second turn_end for an already-nudged turn does not emit again.
 * 3. The nudge cooldown suppresses within 50 turns and 5 minutes, and lets
 *    the notice through once the time window has passed.
 * 4. Taking a rotation-resetting action (context_compress) starts a 25-turn
 *    grace period on actionTakenAtTurn; nudges resume at 25 turns.
 * 5. A finalize tool_result with a pending rotation resets the nudge state
 *    and advances rotationCount.
 */

import { describe, it, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// Pin HOME (settings reads) and BRAID_HOME (state/log writes) before any dist
// module evaluates; the rotation nudge path reads both.
const FAKE_HOME = mkdtempSync(join(tmpdir(), "nudge-dedup-home-"));
process.env.HOME = FAKE_HOME;
mkdirSync(join(FAKE_HOME, ".pi", "agent"), { recursive: true });
writeFileSync(join(FAKE_HOME, ".pi", "agent", "settings.json"), "{}\n");
const BRAID_HOME = mkdtempSync(join(tmpdir(), "nudge-dedup-braid-"));
process.env.BRAID_HOME = BRAID_HOME;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const DIST = join(ROOT, "dist");

const { registerRotationHandlers } = await import(
  join(DIST, "extensions/memory/context-manager/handlers/rotation.js")
);
const { getRotationState } = await import(join(DIST, "lib/state/global-state.js"));
const { _resetForTests } = await import(join(DIST, "lib/enforcement/turn-dedup.js"));
const {
  registerInjectionTracker,
  clearAllBuckets,
  _setAdvisoryClockForTests,
  _setReprimeClockForTests,
} = await import(join(DIST, "lib/utils/injection-tracker.js"));
const { MAX_SESSION_AGE_MS, NUDGE_COOLDOWN_MS } = await import(
  join(DIST, "lib/constants/session-thresholds.js")
);

function makeCtx(sessionId) {
  const sm = {
    getSessionFile: () => undefined,
    getBranch: () => [],
    getLabel: () => undefined,
    getSessionId: () => sessionId,
  };
  return {
    sessionManager: sm,
    model: { contextWindow: 200_000 },
    cwd: "/tmp",
    // Streaming session: the nudge is parked (sent immediately, no wake
    // macrotask), so assertions read pi.calls without a timer wait.
    isIdle: () => false,
  };
}

function makeFakePi() {
  const handlers = new Map();
  const calls = [];
  return {
    calls,
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    sendMessage(params, options) {
      calls.push({ params, options });
    },
    sendUserMessage() {},
    async emit(event, ctx) {
      const name = typeof event === "string" ? event : event.type;
      for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
    },
  };
}

function sizeNotices(calls) {
  return calls.filter((call) =>
    (call.params?.content?.[0]?.text ?? "").includes("Session Size Notice"),
  );
}

function resetRotationState() {
  Object.assign(getRotationState(), {
    lastRotationTimestamp: Date.now() - MAX_SESSION_AGE_MS - 60_000,
    turnsSinceRotation: 0,
    rotationCount: 0,
    pendingRotation: false,
    continuationSummary: "",
    lastNudgeTimestamp: 0,
    lastNudgeTurn: 0,
    nudgeCount: 0,
    actionTaken: false,
    actionTakenAtTurn: 0,
    emergencyRotation: false,
    lastDeepBranchWhisperTimestamp: 0,
    lastDeepBranchWhisperTurn: 0,
  });
}

let sessionCounter = 0;
let session;

function turnEndEvent(turnIndex) {
  return {
    type: "turn_end",
    turnIndex,
    message: { role: "assistant", content: [], stopReason: "stop" },
  };
}

function toolResultEvent(toolName) {
  return { type: "tool_result", toolName, toolResult: { ok: true } };
}

beforeEach(() => {
  _resetForTests();
  clearAllBuckets();
  _setAdvisoryClockForTests(null);
  _setReprimeClockForTests(null);
  resetRotationState();
  sessionCounter += 1;
  const pi = makeFakePi();
  const ctx = makeCtx(`rotation-nudge-fixture-${sessionCounter}`);
  registerRotationHandlers(pi);
  registerInjectionTracker(pi);
  session = { pi, ctx };
});

after(() => {
  rmSync(FAKE_HOME, { recursive: true, force: true });
  rmSync(BRAID_HOME, { recursive: true, force: true });
});

describe("Rotation nudge deduplication (real handler)", () => {
  it("emits one notice on the first eligible turn_end and records nudge state", async () => {
    await session.pi.emit(turnEndEvent(1), session.ctx);

    const notices = sizeNotices(session.pi.calls);
    assert.equal(notices.length, 1, `expected one size notice, got ${notices.length}`);
    const state = getRotationState();
    assert.equal(state.nudgeCount, 1);
    assert.equal(state.lastNudgeTurn, 1, "lastNudgeTurn records the current turn");
    assert.ok(state.lastNudgeTimestamp > 0, "lastNudgeTimestamp is stamped");
    assert.equal(state.pendingRotation, true, "an emitted nudge arms pendingRotation");
    assert.ok(
      state.continuationSummary.length > 0,
      "an emitted nudge builds the continuation summary",
    );
  });

  it("suppresses a second nudge in the same turn", async () => {
    const state = getRotationState();
    state.turnsSinceRotation = 10;
    state.lastNudgeTurn = 11; // the turn_end below increments turnsSinceRotation to 11

    await session.pi.emit(turnEndEvent(2), session.ctx);

    assert.equal(
      state.turnsSinceRotation,
      11,
      "precondition: the turn is above the activation floor and eligible",
    );
    assert.equal(sizeNotices(session.pi.calls).length, 0, "same-turn nudge is suppressed");
    assert.equal(state.nudgeCount, 0);
    assert.equal(state.pendingRotation, false);
    assert.equal(state.lastNudgeTimestamp, 0);
  });

  it("suppresses inside the nudge cooldown and fires once the time window closes", async () => {
    const state = getRotationState();
    state.turnsSinceRotation = 10;
    state.lastNudgeTurn = 10;
    state.lastNudgeTimestamp = Date.now() - 1_000;

    await session.pi.emit(turnEndEvent(1), session.ctx);

    assert.equal(sizeNotices(session.pi.calls).length, 0, "cooldown suppresses the nudge");
    assert.equal(state.nudgeCount, 0);
    assert.equal(state.turnsSinceRotation, 11, "a suppressed turn still advances the turn count");

    state.lastNudgeTimestamp = Date.now() - (NUDGE_COOLDOWN_MS + 1_000);
    await session.pi.emit(turnEndEvent(2), session.ctx);

    const notices = sizeNotices(session.pi.calls);
    assert.equal(notices.length, 1, "an expired time cooldown lets the next eligible nudge through");
    assert.equal(state.nudgeCount, 1);
    assert.equal(state.lastNudgeTurn, 12);
  });

  it("honors the 25-turn actionTaken grace period driven by non-compacting context tool_result", async () => {
    const state = getRotationState();
    state.turnsSinceRotation = 100;

    await session.pi.emit(toolResultEvent("memory_store"), session.ctx);
    assert.equal(state.actionTaken, true, "memory_store marks an action taken");
    assert.equal(state.actionTakenAtTurn, 100, "the action turn is recorded");

    await session.pi.emit(turnEndEvent(1), session.ctx);
    assert.equal(sizeNotices(session.pi.calls).length, 0, "nudge suppressed inside the 25-turn grace");
    assert.equal(state.nudgeCount, 0);
    assert.equal(state.turnsSinceRotation, 101);

    state.turnsSinceRotation = 124; // next turn_end makes it 125: 25 turns since the action
    await session.pi.emit(turnEndEvent(2), session.ctx);

    assert.equal(
      sizeNotices(session.pi.calls).length,
      1,
      "the nudge resumes once the grace period reaches 25 turns",
    );
    assert.equal(state.actionTaken, false, "grace expiry clears actionTaken");
    assert.equal(state.nudgeCount, 1);
  });

  it("context_compress resets turnsSinceRotation so an already-counted session does not refire in 25 turns", async () => {
    const state = getRotationState();
    state.turnsSinceRotation = 1086;
    state.lastNudgeTurn = 500;

    await session.pi.emit(toolResultEvent("context_compress"), session.ctx);
    assert.equal(state.turnsSinceRotation, 0, "context_compress resets the turn counter");
    assert.equal(state.pendingRotation, false, "context_compress clears pendingRotation");

    await session.pi.emit(turnEndEvent(1), session.ctx);
    assert.equal(sizeNotices(session.pi.calls).length, 0, "fresh counter far below turn limit emits no size notice");
  });

  it("finalize with pendingRotation resets nudge state and advances rotationCount", async () => {
    const state = getRotationState();
    state.turnsSinceRotation = 600;
    state.lastNudgeTurn = 500;
    state.lastNudgeTimestamp = Date.now();
    state.nudgeCount = 5;
    state.actionTaken = true;
    state.pendingRotation = true;
    state.rotationCount = 2;

    await session.pi.emit(toolResultEvent("finalize"), session.ctx);

    assert.equal(state.pendingRotation, false);
    assert.equal(state.rotationCount, 3, "finalize completes the pending rotation");
    assert.equal(state.turnsSinceRotation, 0, "turn counter resets");
    assert.equal(state.lastNudgeTurn, 0, "lastNudgeTurn resets");
    assert.equal(state.lastNudgeTimestamp, 0, "lastNudgeTimestamp resets");
    assert.equal(state.nudgeCount, 0, "nudgeCount resets");
    assert.equal(state.actionTaken, false, "actionTaken resets");
    const rotated = session.pi.calls.filter((call) =>
      (call.params?.content?.[0]?.text ?? "").includes("Session Rotated"),
    );
    assert.equal(rotated.length, 1, "finalize announces the completed rotation");
  });

  it("finalize without a pending rotation leaves nudge state intact", async () => {
    const state = getRotationState();
    state.turnsSinceRotation = 600;
    state.lastNudgeTurn = 500;
    state.lastNudgeTimestamp = 12345;
    state.nudgeCount = 5;
    state.pendingRotation = false;
    state.rotationCount = 2;

    await session.pi.emit(toolResultEvent("finalize"), session.ctx);

    assert.equal(state.pendingRotation, false);
    assert.equal(state.rotationCount, 2, "no rotation is triggered without pendingRotation");
    assert.equal(state.turnsSinceRotation, 600);
    assert.equal(state.lastNudgeTurn, 500);
    assert.equal(state.lastNudgeTimestamp, 12345);
    assert.equal(state.nudgeCount, 5);
  });
});
