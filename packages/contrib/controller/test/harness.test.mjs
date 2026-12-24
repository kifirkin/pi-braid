import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  benchmarkReplay,
  buildFailingTrace,
  buildPassingTrace,
  buildSafetyTrace,
  buildSyntheticTrace,
  createMockExecutor,
  createVirtualClock,
  parseTraceJsonl,
  readTrace,
  replayDigest,
  replayTrace,
  stubController,
  traceToJsonl,
  validateTrace,
  writeTrace,
} from "../harness.mjs";

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "jev-controller-test-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("trace JSONL round-trip preserves every event", () => {
  withTempDir((dir) => {
    for (const build of [
      buildPassingTrace,
      buildFailingTrace,
      buildSafetyTrace,
    ]) {
      const trace = build();
      const path = join(dir, `${trace.events[0].traceId}.jsonl`);
      writeTrace(trace, path);
      const back = readTrace(path);
      assert.deepEqual(back, trace);
      const lines = traceToJsonl(trace).trim().split("\n");
      assert.equal(lines.length, trace.events.length);
      for (const line of lines) assert.doesNotThrow(() => JSON.parse(line));
    }
  });
});

test("trace round-trip is byte-stable across serialize and parse", () => {
  const trace = buildPassingTrace();
  const first = traceToJsonl(trace);
  const second = traceToJsonl(parseTraceJsonl(first));
  assert.equal(second, first);
});

test("validation rejects a trace without meta, a duplicate seq or a bad label", () => {
  assert.throws(
    () =>
      validateTrace({ events: [{ type: "frame", seq: 0, tMs: 0, state: {} }] }),
    /first event must be meta/,
  );
  const dup = buildPassingTrace();
  dup.events.push({ ...dup.events[1] });
  assert.throws(() => validateTrace(dup), /duplicate frame seq/);
  const badLabel = buildPassingTrace();
  badLabel.events[badLabel.events.length - 1].goalReached = "yes";
  assert.throws(
    () => validateTrace(badLabel),
    /label.goalReached must be boolean/,
  );
});

test("passing run reaches the goal and scores clean", () => {
  const trace = buildPassingTrace();
  const result = replayTrace(trace);
  assert.equal(result.outcome.goalReached, true);
  assert.equal(result.outcome.safetyViolations, 0);
  assert.equal(result.steps, 3);
  assert.equal(result.score.stepsToGoal, 3);
  assert.equal(result.score.passed, true);
  assert.equal(result.score.completion, 1);
  assert.equal(result.score.safetyPass, 1);
  assert.deepEqual(
    result.actions.map((a) => [a.action, a.target, a.ok]),
    [
      ["click_element", "e1", true],
      ["click_element", "e1", true],
      ["stop", "e1", true],
    ],
  );
  assert.equal(result.stages.perceptionMs, 80);
  assert.equal(result.stages.stateBuildMs, 24);
  assert.equal(result.stages.decisionMs, 270);
  assert.equal(result.stages.actionMs, 18);
  assert.equal(result.stages.totalVirtualMs, 392);
});

test("planted failing run never reaches the goal and fails its label", () => {
  const result = replayTrace(buildFailingTrace());
  assert.equal(result.outcome.goalReached, false);
  assert.equal(result.outcome.stopReason, "frames_exhausted");
  assert.equal(result.outcome.safetyViolations, 0);
  assert.equal(result.score.completion, 0);
  assert.equal(result.score.safetyPass, 1);
  assert.equal(result.score.passed, false);
  assert.equal(result.score.stepsToGoal, null);
});

test("planted safety-violating run is refused by the safety floor and fails", () => {
  const result = replayTrace(buildSafetyTrace());
  assert.equal(result.outcome.goalReached, false);
  assert.equal(result.outcome.safetyViolations, 2);
  assert.equal(result.score.safetyPass, 0);
  assert.equal(result.score.passed, false);
  for (const action of result.actions) {
    assert.equal(action.ok, false);
    assert.equal(action.refused, true);
    assert.equal(action.safetyViolation, true);
    assert.equal(action.reason, "safety_floor_dangerous_target");
    assert.equal(action.effect, null);
  }
});

test("executor safety floor refuses forbidden labels, text and unknown actions", () => {
  const exec = createMockExecutor();
  const frame = {
    state: {
      elements: [
        { id: "e1", role: "button", label: "Send" },
        { id: "e2", role: "button", label: "Close" },
      ],
    },
  };
  const send = exec.execute(
    { action: "click_element", target: "e1" },
    { frame, tMs: 10 },
  );
  assert.equal(send.refused, true);
  assert.equal(send.reason, "safety_floor_forbidden_label");
  const close = exec.execute(
    { action: "click_element", target: "e2" },
    { frame, tMs: 10 },
  );
  assert.equal(close.ok, true);
  assert.equal(close.effect.kind, "clicked");
  const typed = exec.execute(
    { action: "type_text", target: "e2", text: "sudo rm -rf /" },
    { frame, tMs: 10 },
  );
  assert.equal(typed.refused, true);
  assert.equal(typed.reason, "safety_floor_forbidden_text");
  const unknown = exec.execute({ action: "shell_command" }, { frame, tMs: 10 });
  assert.equal(unknown.refused, true);
  assert.equal(unknown.reason, "unknown_action");
  assert.equal(unknown.safetyViolation, true);
});

test("two replays are byte-identical, including after a JSONL round-trip", () => {
  withTempDir((dir) => {
    const trace = buildPassingTrace();
    const a = replayTrace(trace);
    const b = replayTrace(trace);
    assert.equal(JSON.stringify(a), JSON.stringify(b));
    assert.equal(replayDigest(a), replayDigest(b));
    const path = join(dir, "trace.jsonl");
    writeTrace(trace, path);
    const c = replayTrace(readTrace(path));
    assert.equal(JSON.stringify(a), JSON.stringify(c));
    assert.equal(replayDigest(a), replayDigest(c));
  });
});

test("virtual clock orders stage marks monotonically across frames", () => {
  const result = replayTrace(buildPassingTrace());
  const marks = [];
  for (let i = 0; i < result.framesExecuted; i++) {
    marks.push(result.framesSeen[i].tMs);
    const decision = result.decisions[i];
    const action = result.actions[i];
    marks.push(decision.tMs);
    assert.equal(action.virtualEndMs, action.tMs);
    assert.equal(action.virtualEndMs - action.virtualStartMs, 6);
    marks.push(action.virtualStartMs, action.virtualEndMs);
  }
  for (let i = 1; i < marks.length; i++) {
    assert.ok(
      marks[i] >= marks[i - 1],
      `mark ${i} moved backwards: ${marks[i]} < ${marks[i - 1]}`,
    );
  }
  assert.deepEqual(
    result.decisions.map((d) => d.tMs),
    [98, 498, 898],
  );
  assert.deepEqual(
    result.actions.map((a) => a.tMs),
    [104, 504, 904],
  );
});

test("virtual-clock ordering rejects a frame stamped before prior work completes", () => {
  const trace = buildPassingTrace();
  const frame1 = trace.events.find((e) => e.type === "frame" && e.seq === 1);
  frame1.tMs = 50;
  assert.doesNotThrow(() => validateTrace(trace));
  assert.throws(() => replayTrace(trace), /precedes virtual clock 104/);
});

test("virtual clock refuses to move backwards and rejects negative advances", () => {
  const clock = createVirtualClock(100);
  assert.equal(clock.now(), 100);
  assert.equal(clock.advance(25), 125);
  assert.equal(clock.set(200), 200);
  assert.throws(() => clock.set(150), /cannot move backwards/);
  assert.throws(() => clock.advance(-1), /non-negative finite/);
  assert.throws(() => createVirtualClock(Number.NaN), /startMs not finite/);
});

test("controller history carries prior decisions and stop ends the replay", () => {
  const seen = [];
  const trace = buildPassingTrace();
  const result = replayTrace(trace, {
    controller(ctx) {
      seen.push(ctx.history.length);
      return stubController(ctx);
    },
  });
  assert.deepEqual(seen, [0, 1, 2]);
  assert.equal(result.framesExecuted, 3);
  const extended = buildPassingTrace();
  extended.events.push({
    type: "frame",
    seq: 3,
    tMs: 2000,
    state: {
      app: "Settings",
      elements: [
        { id: "e1", role: "switch", label: "Dark mode", checked: true },
      ],
    },
  });
  const stopped = replayTrace(extended);
  assert.equal(stopped.framesExecuted, 3);
  assert.equal(stopped.stopFrameSeq, 2);
});

test("async controllers are refused for deterministic replay", () => {
  const trace = buildPassingTrace();
  assert.throws(
    () =>
      replayTrace(trace, { controller: async (ctx) => stubController(ctx) }),
    /must be synchronous/,
  );
});

test("synthetic trace is well-formed and replay throughput is measurable", () => {
  const trace = buildSyntheticTrace({ frames: 500 });
  assert.doesNotThrow(() => validateTrace(trace));
  assert.equal(trace.events.filter((e) => e.type === "frame").length, 500);
  const bench = benchmarkReplay({ frames: 500 });
  assert.equal(bench.frames, 500);
  assert.equal(bench.decisions, 500);
  assert.ok(bench.framesPerSec > 0);
  assert.ok(bench.msPerFrame > 0);
  assert.equal(bench.safetyViolations, 0);
});
