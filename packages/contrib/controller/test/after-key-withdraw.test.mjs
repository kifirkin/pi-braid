import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createJevController } from "../controller.mjs";
import { createExecutor } from "../executor.mjs";
import { createControllerLoop } from "../loop.mjs";
import { createAuditLog } from "../audit.mjs";
import { prepareDecisionImage } from "../asset-prepare.mjs";
import { readPending, writeAnswer } from "../confirm-channel.mjs";

function withTempDir(t, prefix = "jev-afterkey-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const STATE = {
  app: "Calculator",
  window_title: "Calculator",
  focused: null,
  elements: [{ id: "e1", role: "textbox", label: "Display", value: "0" }],
};

function typeTextAnswers(extra = {}) {
  return {
    answers: {
      action: {
        type: "choice",
        choice: "type_text",
        probabilities: { type_text: 0.95 },
        confidence: 0.95,
      },
      target: {
        type: "choice",
        choice: "none",
        probabilities: { none: 0.95 },
        confidence: 0.95,
      },
      goal_reached: { type: "noul", noul: 0.02 },
      next_action_safe: { type: "noul", noul: 0.96 },
      ...extra,
    },
    latencyMs: 5,
    model: "jev-latest",
  };
}

function stopAnswers() {
  return {
    answers: {
      action: {
        type: "choice",
        choice: "stop",
        probabilities: { stop: 0.95 },
        confidence: 0.95,
      },
      goal_reached: { type: "noul", noul: 0.95 },
      next_action_safe: { type: "noul", noul: 0.96 },
    },
    latencyMs: 5,
    model: "jev-latest",
  };
}

test("loop runs type_text with afterKey as one executor call and one decision per step", async () => {
  const senderCalls = [];
  const executor = createExecutor({
    sender: (intent) => {
      senderCalls.push(intent);
      return { ok: true, dryRun: true, effect: "none" };
    },
    goal: "calculate 6 times 7",
  });
  const transportCalls = [];
  const results = [typeTextAnswers(), stopAnswers()];
  const transport = (request) => {
    transportCalls.push(request);
    return results[transportCalls.length - 1];
  };
  const controller = createJevController({
    transport,
    stringHelper: {
      typedInput: async () => ({ text: "42", afterKey: "enter" }),
      typedText: async () => "42",
    },
  });
  const states = [
    STATE,
    {
      app: "Calculator",
      window_title: "Done",
      focused: null,
      elements: [{ id: "e1", role: "textbox", label: "Display", value: "" }],
    },
  ];
  let tick = 0;
  const loop = createControllerLoop({
    goal: "calculate 6 times 7",
    perceive: () => ({
      state: states[Math.min(tick, 1)],
      frame: { seq: tick++ },
    }),
    decide: (input) => controller(input),
    executor,
    limits: { maxSteps: 5 },
  });
  const result = await loop.run();
  assert.equal(result.status, "done");
  assert.equal(result.reason, "goal_reached");
  assert.equal(transportCalls.length, 2);
  assert.equal(
    result.steps[0].action,
    "type_text",
    "the first decision already carried type_text",
  );
  assert.equal(result.steps[0].verified, true);
  assert.equal(result.steps[0].verification, "after_key_effect");
  assert.deepEqual(
    senderCalls.map((c) => [c.kind, c.params.chord ?? c.params.afterKey]),
    [
      ["type_text", "enter"],
      ["key", "enter"],
    ],
  );
  assert.equal(senderCalls[0].params.text, "42");
  assert.equal(senderCalls[0].params.afterKey, "enter");
  // The key press happened inside the same step; the next decision call is
  // the stop above, never a second call to decide on enter.
  assert.equal(result.steps.length, 2);
});

function confirmLoop(t, options = {}) {
  const senderCalls = [];
  const decideInputs = [];
  const executor = createExecutor({
    sender: (intent) => {
      senderCalls.push(intent);
      return { ok: true, dryRun: true, effect: "none" };
    },
    goal: "click next",
  });
  let decisionCount = 0;
  const decisions = options.decisions ?? null;
  const decide = (input) => {
    decideInputs.push(input);
    decisionCount++;
    if (decisions) return decisions(decisionCount, input);
    if (decisionCount === 1) {
      return {
        outcome: "confirm",
        action: "ask",
        reason: "safety_floor_forbidden_label",
        proposed: { action: "click_element", target: "e1" },
        question: "Confirm click?",
      };
    }
    return { outcome: "stop", action: "stop", reason: "goal_reached" };
  };
  let tick = 0;
  const loop = createControllerLoop({
    goal: "click next",
    perceive: () => ({
      state: {
        app: "Finder",
        window_title: "Desktop",
        focused: null,
        elements: [{ id: "e1", role: "button", label: "Next" }],
      },
      frame: { seq: tick++ },
    }),
    decide,
    executor,
    limits: options.limits ?? { maxSteps: 5 },
    ...(options.audit ? { audit: options.audit } : {}),
    ...(options.confirmationChannel
      ? { confirmationChannel: options.confirmationChannel }
      : {}),
  });
  return { loop, senderCalls, decideInputs, executor };
}

test("steer withdraws a pending confirmation, drops late allow and steers the next decision", async (t) => {
  const runsDir = join(withTempDir(t), "runs");
  const audit = createAuditLog({ dir: runsDir, runId: "run-steer-withdraw" });
  const { loop, senderCalls, decideInputs } = confirmLoop(t, {
    limits: { maxSteps: 5, maxConsecutiveRefusals: 1 },
    audit,
  });
  const first = await loop.step();
  assert.equal(first.status, "awaiting_confirmation");
  const oldId = first.pending.confirmId;
  const before = loop.result();

  const steered = loop.steer("no, open settings instead");
  assert.equal(steered.ok, true);
  assert.equal(steered.withdrawnConfirmId, oldId);
  assert.equal(loop.status, "running");
  assert.equal(loop.pending, null);
  assert.equal(loop.result().summary.refused, before.summary.refused);
  assert.equal(loop.result().steps[0].refusal, "withdrawn_by_steer");

  const late = loop.confirm(oldId, { ok: true });
  assert.deepEqual(late, {
    ok: false,
    reason: "no_pending_confirmation",
  });
  assert.equal(senderCalls.length, 0);

  const result = await loop.run();
  assert.equal(result.status, "done");
  assert.equal(result.reason, "goal_reached");
  assert.equal(senderCalls.length, 0);
  assert.deepEqual(result.steps[0].refusal, "withdrawn_by_steer");
  assert.equal(result.steps[0].confirmId, oldId);
  assert.ok(
    decideInputs[1].ownerNotes.includes("no, open settings instead"),
    "steering text reaches the next decision context",
  );
  const auditText = readFileSync(audit.path, "utf8");
  assert.equal(auditText.includes("withdrawn_by_steer"), true);
});

test("steer withdraws an armed one-shot confirmation before its step executes", async (t) => {
  const { loop, senderCalls } = confirmLoop(t);
  const first = await loop.step();
  const oldId = first.pending.confirmId;
  const armed = loop.confirm(oldId, { ok: true });
  assert.equal(armed.ok, true);
  assert.equal(armed.confirmed, true);
  assert.equal(loop.pending.confirmed, true);
  const steered = loop.steer("stop, use the menu");
  assert.equal(steered.withdrawnConfirmId, oldId);
  assert.equal(loop.pending, null);
  const result = await loop.run();
  assert.equal(result.status, "done");
  assert.equal(senderCalls.length, 0, "the armed confirmation never executes");
  assert.equal(result.steps[0].refusal, "withdrawn_by_steer");
});

test("steer without a pending confirmation keeps the old shape with withdrawnConfirmId null", async () => {
  const { loop } = confirmLoop(null, {
    decisions: () => ({
      outcome: "stop",
      action: "stop",
      reason: "goal_reached",
    }),
  });
  const steered = loop.steer("keep going");
  assert.deepEqual(steered, {
    ok: true,
    text: "keep going",
    guidance: ["keep going"],
    withdrawnConfirmId: null,
  });
  const result = await loop.run();
  assert.equal(result.status, "done");
  const terminal = loop.steer("too late");
  assert.deepEqual(terminal, {
    ok: false,
    reason: "loop_finished",
    status: "done",
  });
});

test("steer wakes a channel-waiting loop, clears the mailbox and ignores a late answer file", async (t) => {
  const dir = withTempDir(t, "jev-steer-channel-");
  const { loop, senderCalls, decideInputs } = confirmLoop(t, {
    confirmationChannel: { dir, pollMs: 5 },
    limits: { maxSteps: 5, maxConsecutiveRefusals: 1 },
  });
  const running = loop.run();
  const deadline = Date.now() + 3000;
  let pending = null;
  while (Date.now() < deadline) {
    pending = readPending(dir);
    if (pending) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(pending, "pending-confirm.json must be written before steering");
  const oldId = pending.confirmId;
  const steered = loop.steer("нет, сделай другое");
  assert.equal(steered.ok, true);
  assert.equal(steered.withdrawnConfirmId, oldId);
  assert.equal(readPending(dir), null);
  // A late allow for the withdrawn confirmId lands in the mailbox after the
  // withdrawal; the loop must ignore it and never execute the old proposal.
  writeAnswer(dir, { confirmId: oldId, ok: true, at: Date.now() });
  const result = await running;
  assert.equal(result.status, "done");
  assert.equal(result.reason, "goal_reached");
  assert.equal(senderCalls.length, 0);
  assert.equal(result.steps[0].refusal, "withdrawn_by_steer");
  assert.ok(
    decideInputs[1].ownerNotes.includes("нет, сделай другое"),
    "the steering note reaches the decision after the wake",
  );
  assert.equal(
    result.steps.some((step) => step.action === "click_element"),
    false,
  );
});

test("asset-prepare retries the JPEG conversion once smaller and refuses an over-guard image", (t) => {
  const dir = withTempDir(t);
  const cacheDir = join(dir, "cache");
  const target = join(dir, "huge.png");
  writeFileSync(target, Buffer.from("oversized source"));
  const settingsSeen = [];
  const convert = (srcPath, destPath, settings) => {
    settingsSeen.push(settings ?? null);
    const width = settings ? 1280 : 1600;
    const buf = Buffer.alloc(23);
    buf[0] = 0xff;
    buf[1] = 0xd8;
    buf[2] = 0xff;
    buf[3] = 0xc0;
    buf.writeUInt16BE(17, 4);
    buf[6] = 8;
    buf.writeUInt16BE(600, 7);
    buf.writeUInt16BE(width, 9);
    buf[21] = 0xff;
    buf[22] = 0xd9;
    writeFileSync(destPath, buf);
    return destPath;
  };
  let attempts = 0;
  const assetBuilder = () => {
    attempts++;
    if (attempts < 3) throw new Error("asset: over the byte guard");
    return { assets: { screen: { data_base64: "AA==", format: "jpg" } } };
  };
  const prepared = prepareDecisionImage(
    { path: target },
    { baseDir: dir, name: "screen", cacheDir, convert, assetBuilder },
  );
  assert.ok(prepared.image);
  assert.match(prepared.image.path, /-sm\.jpg$/);
  assert.equal(attempts, 3);
  assert.deepEqual(settingsSeen, [null, { maxDimension: 1280, quality: 60 }]);

  const alwaysFail = () => {
    throw new Error("asset: over the byte guard");
  };
  const failed = prepareDecisionImage(
    { path: target },
    {
      baseDir: dir,
      name: "screen",
      cacheDir,
      convert,
      assetBuilder: alwaysFail,
    },
  );
  assert.deepEqual(failed, { image: null, assets: undefined });
});
