import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createControllerLoop } from "../loop.mjs";
import { compileSafety, defaultConfig } from "../config.mjs";
import { createExecutor } from "../executor.mjs";
import { answerConfirm, readPending } from "../confirm-channel.mjs";

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeHarness(t, { decisions, channel = true }) {
  const root = tempDir(t, "loop-launch-seq-");
  const chDir = join(root, "confirm");
  const runsDir = join(root, "runs");
  const safety = compileSafety({ ...defaultConfig().safety, mode: "strict" });
  const senderCalls = [];
  const sleeps = [];
  const sender = async (intent) => {
    senderCalls.push(JSON.parse(JSON.stringify(intent)));
    if (intent.kind === "launch_binary" || intent.action === "launch_binary") {
      return { ok: true, launchResult: { ok: true, pid: 4242 } };
    }
    return { ok: true };
  };
  const executor = createExecutor({
    sender,
    safety,
    goal: "test goal",
    confirmationTtlMs: 120000,
    runShell: { enabled: true, timeoutMs: 5000, maxOutputBytes: 4096 },
  });
  let seq = 0;
  const queue = [...decisions];
  const perceive = async () => ({
    state: {
      app: "TestApp",
      elements: [],
      screen: { width: 1440, height: 900 },
    },
    frame: { seq: ++seq },
  });
  const decide = async () =>
    queue.length > 0
      ? queue.shift()
      : { outcome: "stop", action: "stop", reason: "test_done" };
  const loop = createControllerLoop({
    goal: "test goal",
    runId: "run-test-1",
    perceive,
    decide,
    executor,
    audit: { dir: runsDir, runId: "run-test-1" },
    confirmationChannel: channel ? { dir: chDir, pollMs: 15 } : null,
    confirmationTtlMs: 120000,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { loop, senderCalls, sleeps, chDir };
}

async function waitForPending(chDir) {
  const deadline = Date.now() + 3000;
  let p = null;
  while (Date.now() < deadline) {
    p = readPending(chDir);
    if (p) return p;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(p, "pending-confirm.json written");
  return p;
}

function launchCalls(calls) {
  return calls.filter((c) => (c.kind ?? c.action) === "launch_binary");
}

test("launch_binary act writes confirmation with args array and Allow spawns exact binary+args once", async (t) => {
  const { loop, senderCalls, chDir } = makeHarness(t, {
    decisions: [
      {
        outcome: "act",
        action: "launch_binary",
        binary: "/usr/bin/open",
        args: ["-n", "Calculator"],
      },
    ],
  });
  const running = loop.run();
  const pending = await waitForPending(chDir);
  assert.equal(pending.proposed.action, "launch_binary");
  assert.equal(pending.proposed.binary, "/usr/bin/open");
  assert.deepEqual(
    pending.proposed.args,
    ["-n", "Calculator"],
    "args array preserved in pending proposal",
  );
  assert.ok(pending.question.includes("open"), "question names binary");
  assert.equal(loop.pending.confirmId, pending.confirmId);
  assert.equal(
    launchCalls(senderCalls).length,
    0,
    "nothing launched before owner Allow",
  );

  const written = answerConfirm(chDir, {
    confirmId: pending.confirmId,
    ok: true,
    now: Date.now(),
  });
  assert.equal(written.ok, true, JSON.stringify(written));
  const result = await running;
  assert.equal(
    result.status,
    "done",
    `expected done after Allow, got ${result.status} (${result.reason})`,
  );
  assert.equal(
    launchCalls(senderCalls).length,
    1,
    "exactly one launch after Allow",
  );
  assert.equal(launchCalls(senderCalls)[0].params.binary, "/usr/bin/open");
  assert.deepEqual(launchCalls(senderCalls)[0].params.args, [
    "-n",
    "Calculator",
  ]);
});

test("launch_binary Deny spawns zero processes and resumes cleanly", async (t) => {
  const { loop, senderCalls, chDir } = makeHarness(t, {
    decisions: [
      {
        outcome: "act",
        action: "launch_binary",
        binary: "Calculator",
        args: ["--demo"],
      },
    ],
  });
  const running = loop.run();
  const pending = await waitForPending(chDir);
  answerConfirm(chDir, {
    confirmId: pending.confirmId,
    ok: false,
    now: Date.now(),
  });
  const res = await running;
  assert.equal(res.status, "done");
  assert.equal(
    launchCalls(senderCalls).length,
    0,
    "Deny launches zero binaries",
  );
});

test("launch_binary without confirmation channel is refused and never spawned", async (t) => {
  const { loop, senderCalls } = makeHarness(t, {
    channel: false,
    decisions: [
      {
        outcome: "act",
        action: "launch_binary",
        binary: "/usr/bin/open",
        args: ["Notes"],
      },
      { outcome: "stop", action: "stop", reason: "after_refusal" },
    ],
  });
  const res = await loop.run();
  assert.equal(launchCalls(senderCalls).length, 0, "no channel -> zero spawns");
  assert.ok(
    res.steps.some((s) => s.refusal === "launch_confirmation_unavailable"),
    "records launch_confirmation_unavailable refusal",
  );
});

test("launch_binary hard floor refuses shells like sh even after owner Allow", async (t) => {
  const { loop, senderCalls, chDir } = makeHarness(t, {
    decisions: [
      {
        outcome: "act",
        action: "launch_binary",
        binary: "sh",
        args: ["-c", "echo hi"],
      },
    ],
  });
  const running = loop.run();
  const pending = await waitForPending(chDir);
  assert.ok(pending, "sh prompt still confirms rather than silently running");
  answerConfirm(chDir, {
    confirmId: pending.confirmId,
    ok: true,
    now: Date.now(),
  });
  const res = await running;
  assert.equal(
    launchCalls(senderCalls).length,
    0,
    "hard floor prevents shell spawn even after Allow",
  );
  assert.ok(
    ["done", "stopped_by_owner", "max_steps", "needs_owner", "error"].includes(
      res.status,
    ),
  );
});

test("sequence action runs key/type_text sub-steps through executor and abort-sliced wait", async (t) => {
  const { loop, senderCalls, sleeps } = makeHarness(t, {
    decisions: [
      {
        outcome: "act",
        action: "sequence",
        steps: [
          { kind: "key", key: "cmd+a", holdMs: 30 },
          { kind: "type_text", text: "Привет" },
          { kind: "wait", ms: 120 },
          { kind: "key", key: "enter" },
        ],
      },
    ],
  });
  const res = await loop.run();
  assert.equal(res.status, "done");
  const kinds = senderCalls.map((c) => c.kind ?? c.action);
  assert.ok(kinds.includes("key"), "key sub-step sent via executor");
  assert.ok(
    kinds.includes("type_text"),
    "type_text sub-step sent via executor",
  );
  assert.ok(
    kinds.indexOf("key") < kinds.indexOf("type_text"),
    "sub-step execution order preserved",
  );
  assert.equal(
    sleeps.reduce((a, b) => a + b, 0) >= 120,
    true,
    "wait step slept at least 120ms in slices",
  );
  const headerIndex = res.steps.findIndex((s) => s.action === "sequence");
  assert.equal(
    res.steps[headerIndex]?.executed,
    true,
    "sequence header marked executed when sub-steps executed",
  );
  const substepEntries = res.steps
    .slice(headerIndex + 1)
    .filter((s) => s.outcome === "act");
  assert.ok(substepEntries.length >= 3, "sub-step entries recorded");
  assert.ok(
    substepEntries.every((s) => s.verified == null),
    "sub-steps carry no individual verification entries",
  );
});

test("hard-floor escalate with no proposed reaches needs_owner with its question", async (t) => {
  const { loop, senderCalls } = makeHarness(t, {
    channel: false,
    decisions: [
      {
        outcome: "escalate",
        action: "ask",
        reason: "safety_floor_forbidden_text",
        question: "Blocked by the safety floor. What safer alternative?",
      },
    ],
  });
  const res = await loop.run();
  assert.equal(res.status, "needs_owner");
  assert.equal(res.reason, "safety_floor_forbidden_text");
  assert.match(res.question, /safety floor/i);
  assert.equal(senderCalls.length, 0, "nothing sent on escalate");
  assert.equal(res.pending, null, "no confirmation offer was created");
});

test("wait action sleeps bounded delay without sending input intents", async (t) => {
  const { loop, senderCalls, sleeps } = makeHarness(t, {
    decisions: [{ outcome: "act", action: "wait", delayMs: 150 }],
  });
  const res = await loop.run();
  assert.equal(res.status, "done");
  assert.equal(senderCalls.length, 0, "wait sends no input intents");
  assert.ok(
    sleeps.reduce((a, b) => a + b, 0) >= 150,
    "wait slept at least delayMs",
  );
  assert.ok(
    res.steps.find((s) => s.action === "wait"),
    "wait step recorded",
  );
});
