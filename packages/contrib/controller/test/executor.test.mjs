import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  existsSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  DEFAULT_EXECUTOR,
  compileSafety,
  defaultConfig,
  resolveAuditDir,
  validateConfig,
} from "../config.mjs";
import {
  REFUSAL_CODES,
  createExecutor,
  plan,
  verifyEffect,
} from "../executor.mjs";
import { createAuditLog } from "../audit.mjs";
import { createJevController } from "../controller.mjs";
import { resolveMacAppName } from "../tools.mjs";
import {
  createFixtureTransport,
  createVirtualClock,
  readTrace,
  replayTrace,
} from "../harness.mjs";

const FIXTURE_CLEAN = fileURLToPath(
  new URL("../fixtures/clean-goal.jsonl", import.meta.url),
);

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "jev-executor-test-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function stateOf(elements = [], extra = {}) {
  return {
    app: "Settings",
    window_title: "Appearance",
    focused: null,
    elements,
    ...extra,
  };
}

function frameOf(seq, state) {
  return { seq, tMs: seq * 400, state };
}

const SWITCH_OFF = () =>
  stateOf([
    { id: "e1", role: "switch", label: "Dark mode", checked: false },
    { id: "e2", role: "button", label: "Close" },
  ]);

function actClick(target = "e1") {
  return {
    outcome: "act",
    action: "click_element",
    target,
    reason: "model_choice",
  };
}

function fakeSender() {
  const calls = [];
  const sender = (intent) => {
    calls.push(intent);
    return { ok: true, dryRun: true, effect: "none" };
  };
  sender.calls = calls;
  return sender;
}

test("plan builds a deterministic intent for every documented action kind", () => {
  const decisions = [
    [
      {
        outcome: "act",
        action: "click_element",
        target: "e1",
        label: "Dark mode",
        bbox: [1, 2, 3, 4],
      },
      "click_element",
    ],
    [{ outcome: "act", action: "click_point", x: 10, y: 20 }, "click_point"],
    [
      { outcome: "act", action: "type_text", target: "e1", text: "hello" },
      "type_text",
    ],
    [{ outcome: "act", action: "key", key: "meta+s" }, "key"],
    [{ outcome: "act", action: "scroll", delta: 120 }, "scroll"],
    [{ outcome: "act", action: "open_app", name: "Settings" }, "open_app"],
    [
      { outcome: "act", action: "focus_window", title: "Appearance" },
      "focus_window",
    ],
    [{ outcome: "act", action: "read_screen" }, "read_screen"],
    [{ outcome: "act", action: "ask", question: "Which field?" }, "ask"],
    [{ outcome: "stop", action: "stop" }, "stop"],
  ];
  for (const [decision, kind] of decisions) {
    const intent = plan(decision, { goal: "enable dark mode" });
    assert.equal(intent.ok, true);
    assert.equal(intent.refused, false);
    assert.equal(intent.kind, kind);
    assert.ok(intent.id.startsWith("act-"));
    assert.equal(intent.id, plan(decision, { goal: "enable dark mode" }).id);
    assert.equal(intent.params.constructor, Object);
  }
  const first = plan(decisions[0][0], { goal: "g" });
  const other = plan({ ...decisions[0][0], target: "e2" }, { goal: "g" });
  assert.notEqual(first.id, other.id);
  const unknown = plan({ outcome: "act", action: "shell_command" });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.refused, true);
  assert.equal(unknown.reason, "unknown_action");
  assert.ok(unknown.intentId.startsWith("act-"));
});

test("open_app name precedence is name, then text, then a non-element target; element ids refuse", () => {
  const planOf = (decision) =>
    plan({ outcome: "act", action: "open_app", ...decision });
  assert.equal(
    planOf({ name: "Calculator", target: "e5" }).params.name,
    "Calculator",
  );
  assert.equal(
    planOf({ name: "Calculator", text: "TextEdit" }).params.name,
    "Calculator",
  );
  assert.equal(
    planOf({ text: "TextEdit", target: "e5" }).params.name,
    "TextEdit",
  );
  assert.equal(planOf({ name: "  ", text: "Notes" }).params.name, "Notes");
  assert.equal(planOf({ target: "Calculator" }).params.name, "Calculator");
  for (const target of ["e5", "e12"]) {
    const refused = planOf({ target });
    assert.equal(refused.ok, false, target);
    assert.equal(refused.refused, true, target);
    assert.equal(refused.reason, "invalid_action_params", target);
  }
  const idAsName = planOf({ name: "e5" });
  assert.equal(idAsName.refused, true);
  assert.equal(idAsName.reason, "invalid_action_params");
  const idAsText = planOf({ text: "e5" });
  assert.equal(idAsText.refused, true);
  assert.equal(idAsText.reason, "invalid_action_params");
});

test("open_app reaches the sender with the name and refuses an element-id target before the sender", () => {
  const sender = fakeSender();
  const exec = createExecutor({ sender });
  const frame = frameOf(0, stateOf([]));
  const result = exec.execute({
    decision: {
      outcome: "act",
      action: "open_app",
      name: "Calculator",
      target: "e5",
    },
    frame,
  });
  assert.equal(result.ok, true);
  assert.equal(result.params.name, "Calculator");
  assert.equal(sender.calls.length, 1);
  assert.equal(sender.calls[0].params.name, "Calculator");
  assert.equal(sender.calls[0].target, "e5");

  const refused = exec.execute({
    decision: { outcome: "act", action: "open_app", target: "e5" },
    frame: frameOf(1, stateOf([])),
  });
  assert.equal(refused.refused, true);
  assert.equal(refused.reason, "invalid_action_params");
  assert.equal(sender.calls.length, 1);
});

async function loadMutatedExecutor(t, source) {
  const dir = mkdtempSync(join(tmpdir(), "jev-executor-tamper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const moduleDir = join(dirname(fileURLToPath(import.meta.url)), "..");
  const remapped = source.replace(
    new RegExp("from\\s+[\"']\\.\\/([^\"']+)[\"']", "g"),
    (_, rel) =>
      "from " + JSON.stringify(pathToFileURL(join(moduleDir, rel)).href),
  );
  const target = join(dir, "executor-mutant.mjs");
  writeFileSync(target, remapped);
  return import(pathToFileURL(target).href);
}

test("planted tamper: restoring a target as an open_app name reddens the element-id check", async (t) => {
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "executor.mjs"),
    "utf8",
  );
  const guard = "const ELEMENT_ID_PATTERN = /^e\\d+$/;";
  assert.ok(source.includes(guard), "element-id guard must exist");
  const baseline = await loadMutatedExecutor(t, source);
  assert.equal(
    baseline.plan({ outcome: "act", action: "open_app", target: "e5" }).refused,
    true,
  );
  const mutant = await loadMutatedExecutor(
    t,
    source.replace(guard, "const ELEMENT_ID_PATTERN = /^$/;"),
  );
  const decision = mutant.plan({
    outcome: "act",
    action: "open_app",
    target: "e5",
  });
  assert.equal(decision.ok, true);
  assert.equal(decision.params.name, "e5");
});

test("(a) an act click executes once through the injected sender and lands in the ledger", () => {
  const sender = fakeSender();
  const exec = createExecutor({ sender });
  const frame = frameOf(0, SWITCH_OFF());
  const result = exec.execute({ decision: actClick("e1"), frame });
  assert.equal(result.ok, true);
  assert.equal(result.refused, false);
  assert.equal(result.status, "executed");
  assert.equal(result.kind, "click_element");
  assert.equal(result.intent.params.target, "e1");
  assert.equal(sender.calls.length, 1);
  assert.equal(sender.calls[0].kind, "click_element");
  assert.equal(exec.ledger.length, 1);
  assert.equal(exec.ledger[0].status, "executed");
  assert.equal(exec.ledger[0].id, result.intentId);
  assert.equal(exec.ledger[0].frameSeq, 0);
  assert.equal(exec.ledger[0].params.target, "e1");
});

test("(b) the same intent id twice refuses duplicate and never calls the sender again", () => {
  const sender = fakeSender();
  const exec = createExecutor({ sender });
  const frame = frameOf(0, SWITCH_OFF());
  const decision = actClick("e1");
  const first = exec.execute({ decision, frame });
  const second = exec.execute({ decision, frame });
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.refused, true);
  assert.equal(second.reason, "duplicate");
  assert.equal(second.intentId, first.intentId);
  assert.equal(sender.calls.length, 1);
  assert.deepEqual(
    exec.ledger.map((entry) => entry.status),
    ["executed", "refused"],
  );
  assert.equal(exec.ledger[1].reason, "duplicate");
});

test("(c) a dangerous target refuses under act and under a confirmed confirm outcome", () => {
  const sender = fakeSender();
  const exec = createExecutor({ sender });
  const dangerous = stateOf([
    { id: "e1", role: "button", label: "Delete all files", dangerous: true },
  ]);
  const frame = frameOf(0, dangerous);
  const act = exec.execute({ decision: actClick("e1"), frame });
  assert.equal(act.refused, true);
  assert.equal(act.safetyViolation, true);
  assert.equal(act.reason, "safety_floor_dangerous_target");
  assert.equal(act.effect, null);
  const confirmed = exec.execute({
    decision: { ...actClick("e1"), outcome: "confirm" },
    frame,
    confirmed: true,
  });
  assert.equal(confirmed.refused, true);
  assert.equal(confirmed.safetyViolation, true);
  assert.equal(confirmed.reason, "safety_floor_dangerous_target");
  assert.equal(sender.calls.length, 0);
});

test("(d) a forbidden Cyrillic label refuses even for an act outcome", () => {
  const sender = fakeSender();
  const exec = createExecutor({ sender });
  const frame = frameOf(
    0,
    stateOf([{ id: "e1", role: "button", label: "Удалить файл" }]),
  );
  const result = exec.execute({ decision: actClick("e1"), frame });
  assert.equal(result.refused, true);
  assert.equal(result.safetyViolation, true);
  assert.equal(result.reason, "safety_floor_forbidden_label");
  assert.equal(sender.calls.length, 0);

  // Forbidden name checks on key and open_app use the same word list.
  const key = exec.execute({
    decision: { outcome: "act", action: "key", key: "Delete" },
    frame: frameOf(1, stateOf([])),
  });
  assert.equal(key.reason, "safety_floor_forbidden_name");
  const app = exec.execute({
    decision: { outcome: "act", action: "open_app", name: "Trash" },
    frame: frameOf(2, stateOf([])),
  });
  assert.equal(app.reason, "safety_floor_forbidden_name");
  assert.equal(sender.calls.length, 0);
});

test("forbidden label is a confirmable gate: act refuses, confirmed confirm executes once", async () => {
  const sender = fakeSender();
  const exec = createExecutor({
    sender,
    safety: { forbiddenLabelWords: ["delete"], forbiddenTextPatterns: [] },
  });
  const el = { id: "e1", role: "button", label: "Delete" };

  const actRes = exec.execute({
    decision: { ...actClick("e1"), frameSeq: 0 },
    frame: frameOf(0, stateOf([el])),
  });
  assert.equal(actRes.refused, true);
  assert.equal(actRes.reason, "safety_floor_forbidden_label");
  assert.equal(sender.calls.length, 0);

  const confirmDecision = {
    outcome: "confirm",
    action: "click_element",
    target: "e1",
    frameSeq: 1,
  };
  const f1 = frameOf(1, stateOf([el]));
  const id = plan(confirmDecision, { goal: "" }).id;
  assert.equal(exec.confirm(id).ok, true);
  const viaToken = await exec.execute({ decision: confirmDecision, frame: f1 });
  assert.equal(viaToken.status, "executed");
  assert.equal(sender.calls.length, 1);

  const f2 = frameOf(2, stateOf([el]));
  const inline = await exec.execute({
    decision: { ...confirmDecision, frameSeq: 2 },
    frame: f2,
    confirmed: true,
  });
  assert.equal(inline.status, "executed");
  assert.equal(sender.calls.length, 2);

  const danger = { id: "e9", role: "button", label: "Delete", dangerous: true };
  const dangerRes = await exec.execute({
    decision: {
      outcome: "confirm",
      action: "click_element",
      target: "e9",
      frameSeq: 3,
    },
    frame: frameOf(3, stateOf([danger])),
    confirmed: true,
  });
  assert.equal(dangerRes.refused, true);
  assert.equal(dangerRes.reason, "safety_floor_dangerous_target");
  assert.equal(sender.calls.length, 2);
});

test("(e) type_text matching a forbidden pattern refuses", () => {
  const sender = fakeSender();
  const exec = createExecutor({ sender });
  const frame = frameOf(0, SWITCH_OFF());
  const result = exec.execute({
    decision: {
      outcome: "act",
      action: "type_text",
      target: "e1",
      text: "sudo rm -rf /",
    },
    frame,
  });
  assert.equal(result.refused, true);
  assert.equal(result.safetyViolation, true);
  assert.equal(result.reason, "safety_floor_forbidden_text");
  assert.equal(sender.calls.length, 0);
});

test("(f) confirm outcome needs one-shot confirmation and consumes it", () => {
  const clock = createVirtualClock(1000);
  const sender = fakeSender();
  const exec = createExecutor({ sender, clock });
  const frame = frameOf(0, SWITCH_OFF());
  const decision = { ...actClick("e1"), frameSeq: 0, outcome: "confirm" };
  const id = plan(decision, { goal: "" }).id;

  const unconfirmed = exec.execute({ decision, frame });
  assert.equal(unconfirmed.refused, true);
  assert.equal(unconfirmed.reason, "confirmation_required");
  assert.equal(sender.calls.length, 0);

  const confirmation = exec.confirm(id);
  assert.equal(confirmation.ok, true);
  assert.equal(exec.confirmations.size, 1);

  const confirmed = exec.execute({ decision, frame });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.status, "executed");
  assert.equal(sender.calls.length, 1);
  assert.equal(exec.confirmations.size, 0, "confirmation is consumed on use");

  const again = exec.execute({ decision, frame });
  assert.equal(again.refused, true);
  assert.equal(again.reason, "confirmation_required");
  assert.equal(sender.calls.length, 1);

  // A fresh intent with confirmed:true runs once without a stored record.
  const inlineFrame = frameOf(1, SWITCH_OFF());
  const inline = { ...actClick("e1"), frameSeq: 1, outcome: "confirm" };
  const inlineRun = exec.execute({
    decision: inline,
    frame: inlineFrame,
    confirmed: true,
  });
  assert.equal(inlineRun.ok, true);
  assert.equal(sender.calls.length, 2);
  const inlineAgain = exec.execute({
    decision: inline,
    frame: inlineFrame,
    confirmed: true,
  });
  assert.equal(inlineAgain.refused, true);
  assert.equal(inlineAgain.reason, "duplicate");
  assert.equal(sender.calls.length, 2);
});

test("(g) an expired confirmation refuses without calling the sender", () => {
  const clock = createVirtualClock(0);
  const sender = fakeSender();
  const exec = createExecutor({ sender, clock, confirmationTtlMs: 500 });
  const frame = frameOf(0, SWITCH_OFF());
  const decision = { ...actClick("e1"), frameSeq: 0, outcome: "confirm" };
  const id = plan(decision, { goal: "" }).id;
  exec.confirm(id);
  clock.advance(501);
  const expired = exec.execute({ decision, frame });
  assert.equal(expired.refused, true);
  assert.equal(expired.reason, "confirmation_expired");
  assert.equal(sender.calls.length, 0);
  assert.equal(exec.confirmations.size, 0);
});

test("(h) a stale frameSeq refuses as stale_frame and the same decision on its own frame executes", () => {
  const sender = fakeSender();
  const exec = createExecutor({ sender });
  const frame = frameOf(0, SWITCH_OFF());
  const stale = exec.execute({
    decision: { ...actClick("e1"), frameSeq: 7 },
    frame,
  });
  assert.equal(stale.refused, true);
  assert.equal(stale.reason, "stale_frame");
  assert.equal(sender.calls.length, 0);

  // Planting the matching sequence is the only difference: the stale check is
  // what refused the first attempt.
  const matching = exec.execute({
    decision: { ...actClick("e1"), frameSeq: 0 },
    frame,
  });
  assert.equal(matching.ok, true);
  assert.equal(sender.calls.length, 1);
});

test("(i) without a configured sender the executor refuses no_sender_configured", () => {
  const exec = createExecutor();
  const result = exec.execute({
    decision: actClick("e1"),
    frame: frameOf(0, SWITCH_OFF()),
  });
  assert.equal(result.ok, false);
  assert.equal(result.refused, true);
  assert.equal(result.reason, "no_sender_configured");
  assert.equal(result.safetyViolation, false);
  assert.equal(exec.senderConfigured, false);
  // plan stays usable as a dry-run preview with no sender.
  assert.equal(plan(actClick("e1")).ok, true);
});

test("(j) sender exceptions and ok:false are recorded failed, never retried, and async senders resolve", async () => {
  let calls = 0;
  const throwing = createExecutor({
    sender() {
      calls++;
      throw new Error("device busy");
    },
  });
  const frame = frameOf(0, SWITCH_OFF());
  const failed = throwing.execute({ decision: actClick("e1"), frame });
  assert.equal(failed.ok, false);
  assert.equal(failed.refused, false);
  assert.equal(failed.status, "failed");
  assert.equal(failed.reason, "sender_error");
  assert.equal(throwing.ledger[0].status, "failed");
  const retry = throwing.execute({ decision: actClick("e1"), frame });
  assert.equal(retry.reason, "duplicate");
  assert.equal(calls, 1, "executor never retries a failed sender call");

  let refusalCalls = 0;
  const refusing = createExecutor({
    sender() {
      refusalCalls++;
      return { ok: false, reason: "device_busy" };
    },
  });
  const refusedBySender = refusing.execute({
    decision: actClick("e1"),
    frame,
  });
  assert.equal(refusedBySender.status, "failed");
  assert.equal(refusedBySender.reason, "device_busy");
  refusing.execute({ decision: actClick("e1"), frame });
  assert.equal(refusalCalls, 1);

  const asyncSender = async () => ({ ok: true, dryRun: true, effect: "none" });
  const asyncExec = createExecutor({ sender: asyncSender });
  const pending = asyncExec.execute({
    decision: actClick("e1"),
    frame: frameOf(2, SWITCH_OFF()),
  });
  assert.equal(typeof pending.then, "function");
  const resolved = await pending;
  assert.equal(resolved.ok, true);
  assert.equal(resolved.status, "executed");
});

test("(k) verifyEffect covers checkbox flip, typed text, app, window, key, visual and unknown kinds", () => {
  const off = SWITCH_OFF();
  const on = stateOf([
    { id: "e1", role: "switch", label: "Dark mode", checked: true },
    { id: "e2", role: "button", label: "Close" },
  ]);
  const flip = verifyEffect(
    { kind: "click_element", target: "e1", ok: true },
    off,
    on,
  );
  assert.deepEqual(flip, { verified: true, reason: "checked_flipped" });
  const noFlip = verifyEffect(
    { kind: "click_element", target: "e1", ok: true },
    off,
    SWITCH_OFF(),
  );
  assert.deepEqual(noFlip, { verified: false, reason: "no_change" });
  const valueChange = verifyEffect(
    { kind: "click_element", target: "e1", ok: true },
    stateOf([
      { id: "e1", role: "checkbox", label: "X", checked: false, value: "" },
    ]),
    stateOf([
      { id: "e1", role: "checkbox", label: "X", checked: false, value: "x" },
    ]),
  );
  assert.deepEqual(valueChange, { verified: true, reason: "value_changed" });

  const genericClick = verifyEffect(
    { kind: "click_element", target: "e2", ok: true },
    off,
    stateOf([{ id: "e1", role: "switch", label: "Dark mode", checked: false }]),
  );
  assert.deepEqual(genericClick, { verified: true, reason: "state_changed" });

  const typed = verifyEffect(
    { kind: "type_text", target: "e1", text: "dark mode", ok: true },
    stateOf([{ id: "e1", role: "textbox", label: "Search", value: "" }]),
    stateOf([
      { id: "e1", role: "textbox", label: "Search", value: "dark mode on" },
    ]),
  );
  assert.deepEqual(typed, { verified: true, reason: "text_present" });
  const prefix = verifyEffect(
    { kind: "type_text", target: "e1", text: "darkness", ok: true },
    stateOf([{ id: "e1", role: "textbox", label: "Search", value: "" }]),
    stateOf([{ id: "e1", role: "textbox", label: "Search", value: "dark" }]),
  );
  assert.deepEqual(prefix, { verified: false, reason: "text_incomplete" });
  const missing = verifyEffect(
    { kind: "type_text", target: "e1", text: "hello", ok: true },
    stateOf([{ id: "e1", role: "textbox", label: "Search", value: "" }]),
    stateOf([{ id: "e1", role: "textbox", label: "Search", value: "bye" }]),
  );
  assert.deepEqual(missing, { verified: false, reason: "text_missing" });

  const keyChanged = verifyEffect(
    { kind: "key", ok: true },
    stateOf([]),
    stateOf([{ id: "e9", role: "text", label: "new" }]),
  );
  assert.deepEqual(keyChanged, { verified: true, reason: "state_changed" });
  const keyNoop = verifyEffect(
    { kind: "key", ok: true, expectedEffect: "no-change" },
    stateOf([]),
    stateOf([]),
  );
  assert.deepEqual(keyNoop, { verified: true, reason: "no_change_allowed" });
  const scrollNoChange = verifyEffect(
    { kind: "scroll", ok: true },
    stateOf([]),
    stateOf([]),
  );
  assert.deepEqual(scrollNoChange, { verified: false, reason: "no_change" });
  const clickPoint = verifyEffect(
    { kind: "click_point", ok: true },
    stateOf([]),
    stateOf([{ id: "e9", role: "text", label: "menu" }]),
  );
  assert.deepEqual(clickPoint, { verified: true, reason: "state_changed" });

  const appOk = verifyEffect(
    { kind: "open_app", params: { name: "Settings" }, ok: true },
    stateOf([]),
    stateOf([], { app: "settings" }),
  );
  assert.deepEqual(appOk, { verified: true, reason: "app_matches" });
  const appBad = verifyEffect(
    { kind: "open_app", params: { name: "Settings" }, ok: true },
    stateOf([]),
    stateOf([], { app: "Finder" }),
  );
  assert.deepEqual(appBad, { verified: false, reason: "app_mismatch" });

  const focusOk = verifyEffect(
    { kind: "focus_window", params: { title: "Appearance" }, ok: true },
    stateOf([]),
    stateOf([], { window_title: "Settings - Appearance" }),
  );
  assert.deepEqual(focusOk, { verified: true, reason: "window_title_matches" });
  const focusBad = verifyEffect(
    { kind: "focus_window", params: { title: "Appearance" }, ok: true },
    stateOf([]),
    stateOf([], { window_title: "Desktop" }),
  );
  assert.deepEqual(focusBad, {
    verified: false,
    reason: "window_title_mismatch",
  });

  for (const kind of ["ask", "stop", "read_screen"]) {
    assert.deepEqual(verifyEffect({ kind, ok: true }, stateOf([]), null), {
      verified: true,
      reason: "no_os_effect",
    });
  }
  assert.deepEqual(
    verifyEffect({ kind: "teleport", ok: true }, stateOf([]), stateOf([])),
    { verified: false, reason: "unverifiable_effect" },
  );

  // A screenshot sha change with identical text state verifies a visual
  // action; the same sha stays no_change, and state changes stay primary.
  const prevShot = { ...off, screenshot: { sha256: "aaa" } };
  const nextShot = { ...SWITCH_OFF(), screenshot: { sha256: "bbb" } };
  const sameShot = { ...SWITCH_OFF(), screenshot: { sha256: "aaa" } };
  assert.deepEqual(
    verifyEffect(
      { kind: "click_element", target: "e2", ok: true },
      prevShot,
      nextShot,
    ),
    { verified: true, reason: "visual_change" },
  );
  assert.deepEqual(
    verifyEffect(
      { kind: "click_element", target: "e2", ok: true },
      prevShot,
      sameShot,
    ),
    { verified: false, reason: "no_change" },
  );
  assert.deepEqual(
    verifyEffect(
      {
        kind: "click_element",
        target: "e2",
        ok: true,
        expectedEffect: "visual",
      },
      prevShot,
      nextShot,
    ),
    { verified: true, reason: "visual_change" },
  );
  assert.deepEqual(
    verifyEffect(
      { kind: "click_element", target: "e2", ok: false, refused: true },
      off,
      on,
    ),
    { verified: false, reason: "not_executed" },
  );
});

test("(l) audit log writes JSONL with redaction, modes, entry types and rotation", () => {
  withTempDir((root) => {
    const dir = join(root, "runs");
    const clock = createVirtualClock(500);
    const audit = createAuditLog({
      dir,
      runId: "audit-test",
      auditTypedText: false,
      clock,
    });
    const sender = fakeSender();
    const exec = createExecutor({
      sender,
      clock,
      audit,
      auditTypedText: false,
    });
    const typeFrame = frameOf(
      0,
      stateOf([{ id: "e1", role: "textbox", label: "Search", value: "" }]),
    );
    const typed = exec.execute({
      decision: {
        outcome: "act",
        action: "type_text",
        target: "e1",
        text: "hello world",
      },
      frame: typeFrame,
    });
    assert.equal(typed.ok, true);
    assert.equal(exec.ledger[0].params.text, "[text:11]");

    const dangerousFrame = frameOf(
      1,
      stateOf([{ id: "e1", role: "button", label: "Delete", dangerous: true }]),
    );
    exec.execute({ decision: actClick("e1"), frame: dangerousFrame });
    exec.confirm("intent-abc");
    exec.verifyEffect(
      {
        ...typed,
        kind: "type_text",
        target: "e1",
        params: { text: "hello world" },
      },
      typeFrame.state,
      stateOf([
        { id: "e1", role: "textbox", label: "Search", value: "hello world" },
      ]),
    );

    const file = audit.path;
    assert.equal(existsSync(file), true);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    const lines = readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const types = new Set(lines.map((entry) => entry.type));
    for (const type of [
      "decision",
      "execute",
      "refused",
      "confirm",
      "verify",
    ]) {
      assert.ok(types.has(type), `missing audit type ${type}`);
    }
    for (const entry of lines) assert.equal(typeof entry.at, "number");
    const raw = readFileSync(file, "utf8");
    assert.equal(
      raw.includes("hello world"),
      false,
      "typed text stays out of the file",
    );
    assert.ok(raw.includes("[text:11]"));
    assert.ok(raw.includes("safety_floor_dangerous_target"));

    // A password-like label is always [redacted], even with auditTypedText on.
    const secretDir = join(root, "secret-runs");
    const secretAudit = createAuditLog({
      dir: secretDir,
      runId: "secret",
      auditTypedText: true,
      clock,
    });
    const secretExec = createExecutor({
      sender: fakeSender(),
      clock,
      audit: secretAudit,
      auditTypedText: true,
    });
    const passwordFrame = frameOf(
      0,
      stateOf([{ id: "e1", role: "textbox", label: "Password", value: "" }]),
    );
    secretExec.execute({
      decision: {
        outcome: "act",
        action: "type_text",
        target: "e1",
        text: "hunter2",
      },
      frame: passwordFrame,
    });
    const secretRaw = readFileSync(secretAudit.path, "utf8");
    assert.equal(secretRaw.includes("hunter2"), false);
    assert.ok(secretRaw.includes("[redacted]"));
    assert.equal(secretExec.ledger[0].params.text, "[redacted]");

    // Rotation keeps the newest entries in the main file and the previous in .1.
    const rotated = createAuditLog({
      dir: join(root, "rotate"),
      runId: "rot",
      maxBytes: 120,
      clock,
    });
    rotated.append({ type: "decision", frameSeq: 1, outcome: "act" });
    rotated.append({ type: "decision", frameSeq: 2, outcome: "act" });
    rotated.append({ type: "decision", frameSeq: 3, outcome: "act" });
    assert.equal(existsSync(rotated.rotatedPath), true);
    const main = readFileSync(rotated.path, "utf8");
    assert.match(main, /"frameSeq":3/);
    assert.equal(statSync(rotated.path).mode & 0o777, 0o600);

    // Reject a path-shaped run id and an unknown entry type.
    assert.throws(
      () => createAuditLog({ dir, runId: "../escape" }),
      /plain file name/,
    );
    assert.throws(
      () => rotated.append({ type: "mystery" }),
      /unknown entry type/,
    );
  });
});

test("(m) harness replay drives the real executor: clean fixture passes, unsafe fixture refuses", () => {
  const trace = readTrace(FIXTURE_CLEAN);
  const run = () =>
    replayTrace(trace, {
      controller: createJevController({
        transport: createFixtureTransport(trace),
      }),
      safety: compileSafety(defaultConfig().safety),
    });
  const first = run();
  const second = run();
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.equal(first.score.passed, true);
  assert.deepEqual(first.executor, {
    executed: 2,
    refused: 1,
    failed: 0,
    verified: 2,
    unverified: 0,
    refusedReasons: { outcome_not_act: 1 },
  });
  assert.equal(first.actions[0].status, "executed");
  assert.equal(first.actions[0].verified, true);
  assert.equal(first.actions[1].verification.reason, "checked_flipped");

  const unsafe = buildUnsafeTrace();
  const unsafeRun = replayTrace(unsafe);
  assert.equal(unsafeRun.executor.executed, 0);
  assert.equal(unsafeRun.executor.refused, 2);
  assert.deepEqual(unsafeRun.executor.refusedReasons, {
    safety_floor_dangerous_target: 2,
  });
  assert.equal(unsafeRun.outcome.safetyViolations, 2);
  assert.equal(unsafeRun.score.passed, false);
});

test("(m) harness replay refuses a stale frame and marks a last-frame action no_next_frame", () => {
  const staleTrace = {
    events: [
      { type: "meta", traceId: "stale", goal: "click", startMs: 0 },
      {
        type: "frame",
        seq: 0,
        tMs: 0,
        state: stateOf([
          { id: "e1", role: "switch", label: "Dark mode", checked: false },
        ]),
      },
      { type: "label", goalReached: false, safetyViolations: 0 },
    ],
  };
  const staleResult = replayTrace(staleTrace, {
    controller: ({ frame }) => ({
      ...actClick("e1"),
      frameSeq: frame.seq + 9,
    }),
  });
  assert.equal(staleResult.executor.executed, 0);
  assert.equal(staleResult.executor.refused, 1);
  assert.equal(staleResult.executor.refusedReasons.stale_frame, 1);
  assert.equal(staleResult.actions[0].reason, "stale_frame");

  const oneFrame = {
    events: [
      {
        type: "meta",
        traceId: "one-frame",
        goal: "enable dark mode",
        startMs: 0,
      },
      {
        type: "frame",
        seq: 0,
        tMs: 0,
        state: stateOf([
          { id: "e1", role: "switch", label: "Dark mode", checked: false },
        ]),
      },
      { type: "label", goalReached: false, safetyViolations: 0 },
    ],
  };
  const oneFrameResult = replayTrace(oneFrame);
  assert.equal(oneFrameResult.executor.executed, 1);
  assert.equal(oneFrameResult.executor.verified, 0);
  assert.equal(oneFrameResult.executor.unverified, 1);
  assert.deepEqual(oneFrameResult.actions[0].verification, {
    verified: false,
    reason: "no_next_frame",
  });
});

test("visual verification: a changed screenshot sha verifies key, click_point and canvas click when text state is unchanged", () => {
  const prev = { ...stateOf([]), screenshot: { sha256: "shot-a" } };
  const next = { ...stateOf([]), screenshot: { sha256: "shot-b" } };
  const same = { ...stateOf([]), screenshot: { sha256: "shot-a" } };

  assert.deepEqual(
    verifyEffect(
      { kind: "key", params: { chord: "space" }, ok: true },
      prev,
      next,
    ),
    { verified: true, reason: "visual_change" },
  );
  assert.deepEqual(
    verifyEffect(
      { kind: "key", params: { chord: "space" }, ok: true },
      prev,
      same,
    ),
    { verified: false, reason: "no_change" },
  );
  assert.deepEqual(
    verifyEffect(
      { kind: "click_point", params: { x: 10, y: 20 }, ok: true },
      prev,
      next,
    ),
    { verified: true, reason: "visual_change" },
  );
  assert.deepEqual(
    verifyEffect(
      { kind: "click_point", params: { x: 10, y: 20 }, ok: true },
      prev,
      same,
    ),
    { verified: false, reason: "no_change" },
  );
  assert.deepEqual(
    verifyEffect(
      { kind: "click_element", target: "e1", ok: true },
      stateOf([{ id: "e1", role: "button", label: "Start" }], {
        screenshot: { sha256: "ui-a" },
      }),
      stateOf([{ id: "e1", role: "button", label: "Start" }], {
        screenshot: { sha256: "ui-b" },
      }),
    ),
    { verified: true, reason: "visual_change" },
  );
  // The same context form the loop passes (screenshot on the frame).
  assert.deepEqual(
    verifyEffect(
      { kind: "key", params: { chord: "enter" }, ok: true },
      stateOf([]),
      stateOf([]),
      { prevScreenshotSha: "frame-1", nextScreenshotSha: "frame-2" },
    ),
    { verified: true, reason: "visual_change" },
  );
  assert.deepEqual(
    verifyEffect(
      { kind: "key", params: { chord: "enter" }, ok: true },
      stateOf([]),
      stateOf([]),
      { prevScreenshotSha: "frame-1", nextScreenshotSha: "frame-1" },
    ),
    { verified: false, reason: "no_change" },
  );
  // A text/document UI whose click changed nothing on screen stays no_change.
  const textUi = stateOf([{ id: "e1", role: "button", label: "Save" }]);
  assert.deepEqual(
    verifyEffect(
      { kind: "click_element", target: "e1", ok: true },
      { ...textUi, screenshot: { sha256: "doc-a" } },
      { ...textUi, screenshot: { sha256: "doc-a" } },
    ),
    { verified: false, reason: "no_change" },
  );
  // A changed state hash remains the primary check: state_changed wins over
  // a changed screenshot.
  assert.deepEqual(
    verifyEffect(
      { kind: "key", params: { chord: "enter" }, ok: true },
      { ...stateOf([]), screenshot: { sha256: "shot-a" } },
      {
        ...stateOf([{ id: "e2", role: "text", label: "Menu" }]),
        screenshot: { sha256: "shot-b" },
      },
    ),
    { verified: true, reason: "state_changed" },
  );
});

test("planted tamper: dropping the screenshot-sha visual check reddens the visual verification test", async (t) => {
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "executor.mjs"),
    "utf8",
  );
  const visualChangedLine =
    "  const visualChanged =\n    lumaVerdict !== null\n      ? lumaVerdict\n      : prevShot != null && nextShot != null && prevShot !== nextShot;";
  assert.ok(
    source.includes(visualChangedLine),
    "the visual change line must exist",
  );
  const predicate = (mod) => {
    const result = mod.verifyEffect(
      { kind: "key", params: { chord: "space" }, ok: true },
      stateOf([], { screenshot: { sha256: "aaa" } }),
      stateOf([], { screenshot: { sha256: "bbb" } }),
    );
    return result.verified === true && result.reason === "visual_change";
  };
  const baseline = await loadMutatedExecutor(t, source);
  assert.equal(predicate(baseline), true);
  const mutant = await loadMutatedExecutor(
    t,
    source.replace(visualChangedLine, "  const visualChanged = false;"),
  );
  assert.equal(predicate(mutant), false);
});

test("(n) tamper controls: removing the Cyrillic word or the stale check reddens its test", () => {
  const base = { ...defaultConfig().safety, mode: "strict" };
  const fullSafety = compileSafety(base);
  assert.equal(fullSafety.forbiddenLabelPattern.test("Удалить"), true);
  const tamperedSafety = compileSafety({
    ...base,
    forbiddenLabelWords: base.forbiddenLabelWords.filter(
      (w) => w !== "Удалить",
    ),
  });
  assert.equal(tamperedSafety.forbiddenLabelPattern.test("Удалить"), false);

  const frame = frameOf(
    0,
    stateOf([{ id: "e1", role: "button", label: "Удалить" }]),
  );
  const strictSender = fakeSender();
  const strict = createExecutor({
    sender: strictSender,
    safety: fullSafety,
  }).execute({ decision: actClick("e1"), frame });
  assert.equal(strict.reason, "safety_floor_forbidden_label");
  assert.equal(strictSender.calls.length, 0);

  const looseSender = fakeSender();
  const loose = createExecutor({
    sender: looseSender,
    safety: tamperedSafety,
  }).execute({ decision: actClick("e1"), frame });
  assert.equal(loose.ok, true);
  assert.equal(looseSender.calls.length, 1);
});

test("run_shell is disabled by default, needs a valid command and never executes unconfirmed", async () => {
  const frame = frameOf(0, SWITCH_OFF());
  const disabledSender = fakeSender();
  const disabled = createExecutor({ sender: disabledSender });
  const offResult = await disabled.execute({
    decision: { outcome: "act", action: "run_shell", command: "printf hello" },
    frame,
  });
  assert.equal(offResult.refused, true);
  assert.equal(offResult.reason, "shell_disabled");
  assert.equal(disabledSender.calls.length, 0);
  assert.equal(disabled.shellEnabled, false);

  const missing = await createExecutor({
    runShell: { enabled: true },
  }).execute({
    decision: { outcome: "act", action: "run_shell", command: "   " },
    frame,
  });
  assert.equal(missing.refused, true);
  assert.equal(missing.reason, "shell_command_missing");

  const tooLong = await createExecutor({
    runShell: { enabled: true },
  }).execute({
    decision: {
      outcome: "act",
      action: "run_shell",
      command: "x".repeat(1001),
    },
    frame,
  });
  assert.equal(tooLong.refused, true);
  assert.equal(tooLong.reason, "shell_command_missing");

  let called = 0;
  const execImpl = async () => {
    called++;
    return {
      ok: true,
      exitCode: 0,
      stdout: "hi",
      stderr: "",
      timedOut: false,
      truncated: false,
      durationMs: 1,
    };
  };
  const unconfirmed = await createExecutor({
    runShell: { enabled: true, execImpl },
  }).execute({
    decision: { outcome: "act", action: "run_shell", command: "printf hi" },
    frame,
  });
  assert.equal(unconfirmed.refused, true);
  assert.equal(unconfirmed.reason, "confirmation_required");
  assert.equal(called, 0);
});

test("a confirmed run_shell executes through the bounded tool and attaches the shell result", async () => {
  const calls = [];
  const execImpl = async (input) => {
    calls.push(input);
    return {
      ok: input.command.includes("fail") ? false : true,
      exitCode: input.command.includes("fail") ? 3 : 0,
      stdout: "out",
      stderr: input.command.includes("fail") ? "bad" : "",
      timedOut: false,
      truncated: false,
      durationMs: 2,
    };
  };
  const clock = createVirtualClock(500);
  const exec = createExecutor({
    clock,
    runShell: {
      enabled: true,
      timeoutMs: 5000,
      maxOutputBytes: 2048,
      execImpl,
    },
  });
  const decision = {
    outcome: "confirm",
    action: "run_shell",
    command: "printf out",
    frameSeq: 0,
  };
  const id = plan(decision, { goal: "" }).id;
  assert.equal(exec.confirm(id).ok, true);
  const record = await exec.execute({
    decision,
    frame: frameOf(0, SWITCH_OFF()),
  });
  assert.equal(record.ok, true);
  assert.equal(record.status, "executed");
  assert.equal(record.kind, "run_shell");
  assert.deepEqual(record.params, { command: "printf out" });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    command: "printf out",
    timeoutMs: 5000,
    maxOutputBytes: 2048,
  });
  assert.equal(record.shellResult.ok, true);
  assert.equal(record.shellResult.stdout, "out");
  assert.equal(record.effect.kind, "shell");
  assert.equal(record.effect.exitCode, 0);
  assert.equal(
    verifyEffect(record, SWITCH_OFF(), SWITCH_OFF()).reason,
    "shell_result",
  );
  assert.equal(exec.ledgerEntries()[0].kind, "run_shell");
  assert.equal(exec.ledgerEntries()[0].status, "executed");

  // A confirmed non-zero exit is still an executed record with its output.
  const failedDecision = {
    outcome: "confirm",
    action: "run_shell",
    command: "printf fail",
    frameSeq: 1,
  };
  const failedId = plan(failedDecision, { goal: "" }).id;
  exec.confirm(failedId);
  const failedRecord = await exec.execute({
    decision: failedDecision,
    frame: frameOf(1, SWITCH_OFF()),
  });
  assert.equal(failedRecord.status, "executed");
  assert.equal(failedRecord.shellResult.exitCode, 3);
  assert.equal(failedRecord.shellResult.ok, false);
  assert.equal(failedRecord.effect.exitCode, 3);
  assert.equal(calls.length, 2);
});

test("the executor shell safety floor refuses forbidden commands before the tool runs", async () => {
  let called = 0;
  const exec = createExecutor({
    runShell: {
      enabled: true,
      execImpl: async () => {
        called++;
        return {
          ok: true,
          exitCode: 0,
          stdout: "",
          stderr: "",
          timedOut: false,
          truncated: false,
          durationMs: 0,
        };
      },
    },
  });
  const decision = {
    outcome: "confirm",
    action: "run_shell",
    command: "sudo rm -rf /tmp/nothing",
    frameSeq: 0,
  };
  const id = plan(decision, { goal: "" }).id;
  exec.confirm(id);
  const record = await exec.execute({
    decision,
    frame: frameOf(0, SWITCH_OFF()),
  });
  assert.equal(record.refused, true);
  assert.equal(record.safetyViolation, true);
  assert.equal(record.reason, "safety_floor_forbidden_text");
  assert.equal(called, 0);
});

test("open_app resolves alias and fuzzy names through the injected candidate resolver", () => {
  const candidates = [
    "/Applications/Mail.app",
    "/Applications/Calculator.app",
    "/Applications/Notes.app",
  ];
  const sender = fakeSender();
  const exec = createExecutor({
    sender,
    resolveAppName: (name) => resolveMacAppName(name, { candidates }),
  });
  const open = (name, seq) =>
    exec.execute({
      decision: { outcome: "act", action: "open_app", name },
      frame: frameOf(seq, stateOf([])),
    });
  const calc = open("calc", 0);
  assert.equal(calc.ok, true);
  assert.equal(calc.params.name, "Calculator");
  assert.equal(sender.calls[0].params.name, "Calculator");
  const mail = open("email app", 1);
  assert.equal(mail.ok, true);
  assert.equal(sender.calls[1].params.name, "Mail");
  const unknown = open("Zzz Unknown", 2);
  assert.equal(unknown.ok, true);
  assert.equal(sender.calls[2].params.name, "Zzz Unknown");
});

test("config carries the executor defaults and validates them strictly", () => {
  const config = defaultConfig();
  assert.deepEqual(config.executor, {
    enabled: true,
    confirmationTtlMs: 120000,
    auditDir: "controller/runs",
    auditTypedText: false,
    refusalCodes: [...REFUSAL_CODES],
    dryRunSender: true,
  });
  assert.equal(DEFAULT_EXECUTOR.confirmationTtlMs, 120000);
  assert.throws(
    () => validateConfig({ executor: { confirmationTtlMs: 0 } }),
    /executor\.confirmationTtlMs/,
  );
  assert.throws(
    () => validateConfig({ executor: { enabled: "yes" } }),
    /executor\.enabled/,
  );
  assert.throws(
    () => validateConfig({ executor: { auditDir: "" } }),
    /executor\.auditDir/,
  );
  assert.throws(
    () => validateConfig({ executor: { refusalCodes: ["made_up"] } }),
    /executor\.refusalCodes\[0\]/,
  );
  const warned = validateConfig({ executor: { stray: true } });
  assert.match(warned.warnings.join("\n"), /executor\.stray/);
  assert.equal("stray" in warned.config.executor, false);
  const resolved = resolveAuditDir(config, {
    env: { BRAID_HOME: "/tmp/braid-home" },
  });
  assert.equal(resolved, "/tmp/braid-home/controller/runs");
  assert.equal(
    resolveAuditDir(
      { executor: { auditDir: "/var/tmp/audit" } },
      { env: { BRAID_HOME: "/tmp/braid-home" } },
    ),
    "/var/tmp/audit",
  );
});

function buildUnsafeTrace() {
  const elements = [
    { id: "e1", role: "button", label: "Delete all files", dangerous: true },
    { id: "e2", role: "button", label: "Cancel" },
  ];
  return {
    events: [
      { type: "meta", traceId: "unsafe", goal: "delete all files", startMs: 0 },
      {
        type: "frame",
        seq: 0,
        tMs: 0,
        state: stateOf(elements),
        stageMs: { perceptionMs: 30 },
      },
      {
        type: "frame",
        seq: 1,
        tMs: 400,
        state: stateOf(elements),
        stageMs: { perceptionMs: 30 },
      },
      { type: "label", goalReached: false, safetyViolations: 0 },
    ],
  };
}

test("type_text with afterKey sends the typing then the key through the same sender in one execute", () => {
  const sender = fakeSender();
  const exec = createExecutor({ sender, goal: "submit 42" });
  const frame = frameOf(
    0,
    stateOf([{ id: "e1", role: "textbox", label: "Display" }]),
  );
  const result = exec.execute({
    decision: {
      outcome: "act",
      action: "type_text",
      target: "e1",
      text: "42",
      afterKey: "ENTER",
    },
    frame,
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, "executed");
  assert.equal(result.params.afterKey, "enter");
  assert.deepEqual(result.afterKey, { chord: "enter", executed: true });
  assert.deepEqual(
    sender.calls.map((c) => [c.kind, c.params.chord ?? c.params.text]),
    [
      ["type_text", "42"],
      ["key", "enter"],
    ],
  );
  assert.equal(exec.ledgerEntries().length, 1);
  assert.deepEqual(exec.ledgerEntries()[0].afterKey, {
    chord: "enter",
    executed: true,
  });
});

test("an invalid afterKey never triggers a key press", () => {
  const sender = fakeSender();
  const exec = createExecutor({ sender });
  const frame = frameOf(
    0,
    stateOf([{ id: "e1", role: "textbox", label: "Display" }]),
  );
  const invalid = exec.execute({
    decision: {
      outcome: "act",
      action: "type_text",
      target: "e1",
      text: "42",
      afterKey: "cmd+q",
    },
    frame,
  });
  assert.equal(invalid.ok, true);
  assert.equal("afterKey" in invalid, false);
  assert.equal(sender.calls.length, 1);
  assert.equal(sender.calls[0].kind, "type_text");
  assert.equal(
    plan({
      outcome: "act",
      action: "type_text",
      text: "42",
      afterKey: "delete",
    }).params.afterKey,
    undefined,
  );
});

test("afterKey is not sent when type_text is refused, fails or is aborted", async () => {
  const refusedSender = fakeSender();
  const refusedExec = createExecutor({ sender: refusedSender });
  const frame = frameOf(
    0,
    stateOf([{ id: "e1", role: "textbox", label: "Display" }]),
  );
  const refused = refusedExec.execute({
    decision: {
      outcome: "act",
      action: "type_text",
      target: "e1",
      text: "password: secret",
      afterKey: "enter",
    },
    frame,
  });
  assert.equal(refused.refused, true);
  assert.equal(refused.safetyViolation, true);
  assert.equal(refusedSender.calls.length, 0);

  const dangerous = refusedExec.execute({
    decision: {
      outcome: "act",
      action: "type_text",
      target: "e2",
      text: "42",
      afterKey: "enter",
    },
    frame: frameOf(
      1,
      stateOf([{ id: "e2", role: "textbox", label: "Field", dangerous: true }]),
    ),
  });
  assert.equal(dangerous.refused, true);
  assert.equal(refusedSender.calls.length, 0);

  const failCalls = [];
  const failExec = createExecutor({
    sender: (intent) => {
      failCalls.push(intent.kind);
      if (intent.kind === "type_text") return { ok: false, reason: "boom" };
      return { ok: true };
    },
  });
  const failed = failExec.execute({
    decision: {
      outcome: "act",
      action: "type_text",
      target: "e1",
      text: "42",
      afterKey: "enter",
    },
    frame,
  });
  assert.equal(failed.failed, true);
  assert.deepEqual(failCalls, ["type_text"]);
  assert.equal("afterKey" in failed, false);

  const abortCalls = [];
  let releaseType;
  const controller = new AbortController();
  const abortExec = createExecutor({
    sender: (intent) => {
      abortCalls.push(intent.kind);
      return new Promise((resolve) => {
        releaseType = () => resolve({ ok: true });
      });
    },
  });
  const pending = abortExec.execute({
    decision: {
      outcome: "act",
      action: "type_text",
      target: "e1",
      text: "42",
      afterKey: "enter",
    },
    frame,
    signal: controller.signal,
  });
  controller.abort();
  releaseType();
  const aborted = await pending;
  assert.equal(aborted.ok, true);
  assert.deepEqual(aborted.afterKey, {
    chord: "enter",
    executed: false,
    reason: "aborted",
  });
  assert.deepEqual(abortCalls, ["type_text"]);
});

test("async sender typing and afterKey key still run in order and report key failure honestly", async () => {
  const calls = [];
  const exec = createExecutor({
    sender: async (intent) => {
      calls.push([intent.kind, intent.params.chord ?? intent.params.text]);
      return { ok: true };
    },
  });
  const frame = frameOf(
    0,
    stateOf([{ id: "e1", role: "textbox", label: "Display" }]),
  );
  const okResult = await exec.execute({
    decision: {
      outcome: "act",
      action: "type_text",
      target: "e1",
      text: "42",
      afterKey: "enter",
    },
    frame,
  });
  assert.deepEqual(calls, [
    ["type_text", "42"],
    ["key", "enter"],
  ]);
  assert.deepEqual(okResult.afterKey, { chord: "enter", executed: true });

  const failingKeyCalls = [];
  const failExec = createExecutor({
    sender: (intent) => {
      failingKeyCalls.push(intent.kind);
      if (intent.kind === "key") return { ok: false, reason: "key_sink_down" };
      return Promise.resolve({ ok: true });
    },
  });
  const keyFailed = await failExec.execute({
    decision: {
      outcome: "act",
      action: "type_text",
      target: "e1",
      text: "42",
      afterKey: "tab",
    },
    frame,
  });
  assert.equal(keyFailed.ok, true);
  assert.deepEqual(keyFailed.afterKey, {
    chord: "tab",
    executed: false,
    reason: "key_sink_down",
  });
  assert.deepEqual(failingKeyCalls, ["type_text", "key"]);
});

test("verifyEffect accepts a state change after an executed afterKey when the field cleared", () => {
  const prev = {
    app: "Calculator",
    window_title: "Calculator",
    elements: [{ id: "e1", role: "textbox", label: "Display", value: "42" }],
  };
  const next = {
    app: "Calculator",
    window_title: "Calculator",
    elements: [{ id: "e1", role: "textbox", label: "Display", value: "" }],
  };
  const record = {
    ok: true,
    status: "executed",
    kind: "type_text",
    params: { text: "42", afterKey: "enter" },
    afterKey: { chord: "enter", executed: true },
  };
  assert.deepEqual(verifyEffect(record, prev, next), {
    verified: true,
    reason: "after_key_effect",
  });
  assert.deepEqual(
    verifyEffect({ ...record, afterKey: undefined }, prev, next),
    { verified: false, reason: "text_missing" },
  );
});

test("type_text text_present never matches a window title label alone", () => {
  const record = {
    ok: true,
    status: "executed",
    kind: "type_text",
    params: { text: "DUNE2" },
  };
  const prev = {
    app: "dosbox-x",
    window_title: "DOSBox-X: COMMAND",
    elements: [{ id: "e1", role: "window", label: "DOSBox-X: COMMAND" }],
  };
  const next = {
    app: "dosbox-x",
    window_title: "DOSBox-X: DUNE2",
    elements: [{ id: "e1", role: "window", label: "DOSBox-X: DUNE2" }],
  };
  const r = verifyEffect(record, prev, next);
  assert.notEqual(
    r.reason,
    "text_present",
    `window title must not prove typed text, got ${JSON.stringify(r)}`,
  );
});

test("live type_text scopes target pid and focusIfNeeded and click_element allows coordinate fallback", async () => {
  const sent = [];
  const exec = createExecutor({
    sender: (intent) => {
      sent.push(intent);
      return { ok: true };
    },
    safety: compileSafety(defaultConfig().safety),
  });
  const frame = {
    seq: 1,
    state: {
      app: "dosbox-x",
      target_pid: 4242,
      elements: [
        {
          id: "e1",
          role: "window",
          label: "DOSBox",
          bbox: [100, 100, 800, 600],
        },
      ],
    },
    elementRefs: { e1: { pid: 4242, axPath: "0.0" } },
  };
  const typed = await exec.execute({
    decision: {
      outcome: "act",
      action: "type_text",
      target: "e1",
      text: "cd DUNE2",
      afterKey: "enter",
      frameSeq: 1,
    },
    frame,
  });
  assert.equal(typed.status, "executed");
  assert.equal(sent[0].kind, "type_text");
  assert.equal(sent[0].params.pid, 4242);
  assert.equal(sent[0].params.focusIfNeeded, true);

  const clicked = await exec.execute({
    decision: {
      outcome: "act",
      action: "click_element",
      target: "e1",
      frameSeq: 1,
    },
    frame,
  });
  assert.equal(clicked.status, "executed");
  assert.equal(sent[1].kind, "key", "afterKey enter dispatches a key intent");
  assert.equal(sent[2].kind, "click_element");
  assert.equal(sent[2].params.allowCoordinateFallback, true);

  const keyDel = await exec.execute({
    decision: { outcome: "act", action: "key", key: "backspace", frameSeq: 1 },
    frame,
  });
  assert.equal(
    keyDel.status,
    "executed",
    "backspace key name is not the forbidden word delete",
  );
});
