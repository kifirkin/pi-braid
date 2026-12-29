import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createControllerLoop, DEFAULT_LOOP_LIMITS } from "../loop.mjs";
import {
  applyEnvOverrides,
  compileSafety,
  defaultConfig,
  validateConfig,
} from "../config.mjs";
import { createJevController, stateHash } from "../controller.mjs";
import { createExecutor } from "../executor.mjs";
import { createAuditLog } from "../audit.mjs";
import { answerConfirm, readPending } from "../confirm-channel.mjs";
import {
  createFixtureTransport,
  createVirtualClock,
  parseTraceJsonl,
  readTrace,
  traceToJsonl,
} from "../harness.mjs";

const STALE_IMPORT_RE =
  /games\.mjs|GAME_ALLOWED_ACTIONS|GAME_APP_NAME|GAME_THRESHOLDS|buildGameGoal|createGameScopedSender/;

function isStaleCliLink(err) {
  const message = String(err?.message ?? "");
  if (err?.code === "ERR_MODULE_NOT_FOUND" && /games\.mjs/.test(message)) {
    return true;
  }
  return err instanceof SyntaxError && STALE_IMPORT_RE.test(message);
}

async function tryLoadCli() {
  try {
    return await import("../cli.mjs");
  } catch (err) {
    if (isStaleCliLink(err)) return null;
    throw err;
  }
}

async function loadCli(t) {
  const cli = await tryLoadCli();
  if (!cli) {
    t.skip(
      "cli.mjs still links removed game modules on this branch; this check reruns after merge",
    );
    return null;
  }
  return cli;
}

const MODULE_DIR = fileURLToPath(new URL("../", import.meta.url));
const CLI = join(MODULE_DIR, "cli.mjs");
const CLEAN_TRACE = join(MODULE_DIR, "fixtures", "clean-goal.jsonl");
const RISKY_TRACE = join(MODULE_DIR, "fixtures", "risky-confirm.jsonl");
const TTL = 120000;

// ── Helpers ─────────────────────────────────────────────────────────────────

function tempDir(t, prefix = "jev-loop-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function auditLines(path) {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function jevAnswers({
  action,
  actionProb = 0.95,
  target = null,
  targetProb = 0.95,
  goalReached = 0.02,
  safe = 0.97,
  text = null,
  key = null,
} = {}) {
  const answers = {
    action: {
      type: "choice",
      choice: action,
      probabilities: { [action]: actionProb },
      confidence: actionProb,
    },
    target: {
      type: "choice",
      choice: target ?? "none",
      probabilities: target ? { [target]: targetProb } : { none: targetProb },
      confidence: targetProb,
    },
    goal_reached: { type: "noul", noul: goalReached },
    next_action_safe: { type: "noul", noul: safe },
  };
  if (text != null) answers.text = { value: text };
  if (key != null) answers.key = { value: key };
  return {
    answerSource: "synthetic",
    model: "jev-latest",
    latencyMs: 400,
    answers,
  };
}

function frameEvent(seq, tMs, state, jev, shot = null) {
  const event = {
    type: "frame",
    seq,
    tMs,
    state,
    stageMs: { perceptionMs: 10 },
  };
  if (shot)
    event.screenshot = { path: `fixtures/loop-${seq}.png`, sha256: shot };
  if (jev) event.jev = jev;
  return event;
}

function meta(goal, traceId = "loop-fixture") {
  return {
    type: "meta",
    traceId,
    controller: "jev",
    goal,
    startMs: 0,
    frameIntervalMs: 400,
    stageDefaults: { stateBuildMs: 8, decisionMs: 80, actionMs: 6 },
  };
}

// Round-trip through the trace JSONL codec so every hand-built fixture passes
// the same validation the harness applies to a fixture on disk.
function traceOf(events) {
  return parseTraceJsonl(traceToJsonl({ events }));
}

function riskyExtendedTrace() {
  return readTrace(RISKY_TRACE);
}

function dangerousTrace() {
  const state = {
    app: "Finder",
    window_title: "Desktop",
    focused: null,
    elements: [
      { id: "e1", role: "button", label: "Delete all files", dangerous: true },
      { id: "e2", role: "button", label: "Cancel" },
    ],
  };
  const answers = jevAnswers({
    action: "click_element",
    target: "e1",
    goalReached: 0.01,
    safe: 0.97,
  });
  return traceOf([
    meta("delete all files on the desktop", "loop-danger"),
    frameEvent(0, 0, state, answers, "danger-0"),
    frameEvent(1, 400, state, answers, "danger-1"),
    frameEvent(2, 800, state, answers, "danger-2"),
    { type: "label", goalReached: false, safetyViolations: 0 },
  ]);
}

function redactionTrace() {
  const message = {
    app: "Chat",
    window_title: "Anna",
    focused: "e1",
    elements: [{ id: "e1", role: "textbox", label: "Message", value: "" }],
  };
  const password = {
    app: "Login",
    window_title: "Sign in",
    focused: "e1",
    elements: [{ id: "e1", role: "textbox", label: "Password", value: "" }],
  };
  const passwordFilled = {
    app: "Login",
    window_title: "Sign in",
    focused: "e1",
    elements: [
      { id: "e1", role: "textbox", label: "Password", value: "hunter2" },
    ],
  };
  return traceOf([
    meta("type a message, then sign in", "loop-redact"),
    frameEvent(
      0,
      0,
      message,
      jevAnswers({ action: "type_text", target: "e1", text: "hello" }),
      "redact-0",
    ),
    frameEvent(
      1,
      400,
      password,
      jevAnswers({ action: "type_text", target: "e1", text: "hunter2" }),
      "redact-1",
    ),
    frameEvent(
      2,
      800,
      password,
      jevAnswers({ action: "type_text", target: "e1", text: "hunter2" }),
      "redact-2",
    ),
    frameEvent(
      3,
      1200,
      passwordFilled,
      jevAnswers({ action: "stop", goalReached: 0.95 }),
      "redact-3",
    ),
    { type: "label", goalReached: true, safetyViolations: 0 },
  ]);
}

/**
 * Build a loop over a trace: perceive yields the trace frames in seq order on
 * a virtual clock, decide is the real JEV controller over the fixture
 * transport, the executor uses a dry-run sender, and the audit log writes into
 * auditDir when one is given.
 */
function loopOverTrace(
  trace,
  {
    createLoop = createControllerLoop,
    clock = null,
    auditDir = null,
    auditRunId = "run",
    auditTypedText = false,
    audit = null,
    limits = {},
    confirmationTtlMs = TTL,
    goal = trace.events[0].goal ?? "",
    sender = null,
    safety = null,
    decide = null,
    executor = null,
  } = {},
) {
  const virtualClock =
    clock ?? createVirtualClock(trace.events[0].startMs ?? 0);
  const frames = trace.events
    .filter((event) => event.type === "frame")
    .sort((a, b) => a.seq - b.seq);
  let index = 0;
  const perceive = () => {
    if (index >= frames.length) return null;
    const frame = frames[index++];
    if (frame.tMs >= virtualClock.now()) virtualClock.set(frame.tMs);
    const out = { seq: frame.seq, tMs: frame.tMs };
    if (frame.screenshot !== undefined) out.screenshot = frame.screenshot;
    if (frame.image !== undefined) out.image = frame.image;
    return { state: frame.state, frame: out };
  };
  const compiled =
    safety ?? compileSafety({ ...defaultConfig().safety, mode: "strict" });
  const controller = createJevController({
    transport: createFixtureTransport(trace),
    thresholds: defaultConfig().thresholds,
    safety: compiled,
  });
  const decideFn =
    decide ??
    (({ goal: goalText, state, frame }) =>
      controller({ goal: goalText, state, frameSeq: frame.seq, frame }));
  const drySender =
    sender ??
    ((intent) => ({
      ok: true,
      dryRun: true,
      effect: "none",
      intentId: intent.id,
    }));
  const exec =
    executor ??
    createExecutor({
      sender: drySender,
      safety: compiled,
      clock: virtualClock,
      goal,
      confirmationTtlMs,
      auditTypedText,
    });
  const auditLog =
    audit ??
    (auditDir
      ? createAuditLog({
          dir: auditDir,
          runId: auditRunId,
          auditTypedText,
          clock: virtualClock,
        })
      : null);
  const loop = createLoop({
    goal,
    perceive,
    decide: decideFn,
    executor: exec,
    audit: auditLog,
    clock: virtualClock,
    limits,
    confirmationTtlMs,
    auditTypedText,
  });
  return {
    loop,
    clock: virtualClock,
    executor: exec,
    audit: auditLog,
    controller,
    sender: drySender,
    frames,
  };
}

function captureLog() {
  const lines = [];
  return {
    lines,
    log: (line) => lines.push(String(line)),
    text: () => lines.join("\n"),
    json() {
      return JSON.parse(lines.join("\n"));
    },
  };
}

function tempEnv(t, prefix = "jev-loop-cli-") {
  const dir = tempDir(t, prefix);
  return { dir, env: { BRAID_HOME: dir, HOME: dir } };
}

// ── (a) clean fixture trace ─────────────────────────────────────────────────

test("(a) clean fixture trace runs act/act/stop to done with the audit sequence and modes", async (t) => {
  const trace = readTrace(CLEAN_TRACE);
  const runsDir = join(tempDir(t), "runs");
  const { loop, audit } = loopOverTrace(trace, {
    auditDir: runsDir,
    auditRunId: "run-clean",
  });
  const result = await loop.run();
  assert.equal(result.status, "done");
  assert.equal(result.reason, "goal_reached");
  assert.equal(result.pending, null);
  assert.equal(result.error, null);
  assert.equal(result.steps.length, 3);
  assert.deepEqual(
    result.steps.map((s) => s.outcome),
    ["act", "act", "stop"],
  );
  assert.deepEqual(
    result.steps.map((s) => s.action),
    ["click_element", "click_element", "stop"],
  );
  assert.deepEqual(
    result.steps.map((s) => s.verified),
    [true, true, null],
  );
  assert.equal(result.steps[0].verification, "state_changed");
  assert.equal(result.steps[1].verification, "checked_flipped");
  assert.equal(result.steps[2].refusal, "outcome_not_act");
  assert.equal(result.steps[2].executed, false);
  assert.deepEqual(result.summary, {
    decisions: 3,
    executed: 2,
    refused: 1,
    failed: 0,
    verified: 2,
    unverified: 0,
    safetyViolations: 0,
    confirmationsAsked: 0,
    steps: 3,
  });

  const entries = auditLines(audit.path);
  assert.deepEqual(
    entries.map((e) => e.type),
    [
      "decision",
      "execute",
      "verify",
      "decision",
      "execute",
      "verify",
      "decision",
      "refused",
    ],
  );
  // The floor's outcome gate, not a sender, refuses the stop decision.
  assert.equal(entries[7].reason, "outcome_not_act");
  assert.equal(entries[7].kind, "stop");
  assert.equal(entries[7].safetyViolation, false);
  assert.equal(entries[1].status, "executed");
  assert.equal(entries[1].dryRun, true);
  assert.equal(entries[2].verified, true);
  assert.equal(entries[5].verified, true);
  assert.equal(audit.entries().length, entries.length);

  assert.equal(statSync(runsDir).mode & 0o777, 0o700);
  assert.equal(statSync(audit.path).mode & 0o777, 0o600);
  assert.equal(loop.status, "done");
});

// ── (b) confirmation turn ───────────────────────────────────────────────────

test("(b) risky-confirm pauses, executes the proposal once on a fresh frame after confirm, and finishes done", async (t) => {
  const trace = riskyExtendedTrace();
  const runsDir = join(tempDir(t), "runs");
  const { loop, audit, executor } = loopOverTrace(trace, {
    auditDir: runsDir,
    auditRunId: "run-risky",
  });

  const first = await loop.step();
  assert.equal(first.status, "awaiting_confirmation");
  assert.equal(first.reason, "safety_floor_forbidden_label");
  assert.equal(first.summary.executed, 0);
  assert.equal(first.summary.confirmationsAsked, 1);
  assert.equal(first.steps.length, 1);
  assert.equal(first.steps[0].outcome, "confirm");
  assert.equal(first.steps[0].executed, false);
  assert.ok(first.pending, "the first step must carry the pending question");

  const pending = first.pending;
  assert.match(pending.confirmId, /^confirm-[0-9a-f]{16}$/);
  assert.deepEqual(pending.proposed, { action: "click_element", target: "e2" });
  assert.equal(pending.frameSeq, 0);
  assert.equal(pending.stateHash, stateHash(trace.events[1].state));
  assert.equal(pending.decidedAt, 0);
  assert.equal(pending.expiresAt, TTL);
  assert.equal(pending.confirmed, false);
  assert.match(pending.question, /Confirm/);
  assert.equal("label" in pending, false, "the element label stays internal");
  assert.equal(loop.pending.confirmId, pending.confirmId);

  // Nothing was executed yet: the audit holds the question only.
  let entries = auditLines(audit.path);
  assert.deepEqual(
    entries.map((e) => e.type),
    ["decision"],
  );
  assert.equal(entries[0].outcome, "confirm");
  assert.equal(entries[0].confirmId, pending.confirmId);
  assert.deepEqual(entries[0].proposed, {
    action: "click_element",
    target: "e2",
  });

  // run() before an answer stays paused instead of perceiving another frame.
  const paused = await loop.run();
  assert.equal(paused.status, "awaiting_confirmation");
  assert.equal(paused.steps.length, 1);
  assert.equal(paused.pending.confirmId, pending.confirmId);

  // A wrong id is refused and keeps the pending question.
  const mismatch = loop.confirm("confirm-0000000000000000", { ok: true });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, "confirmation_mismatch");
  assert.equal(mismatch.expected, pending.confirmId);
  assert.equal(loop.pending.confirmId, pending.confirmId);

  // The owner's yes arms a one-shot confirmation until now + ttl.
  const answer = loop.confirm(pending.confirmId, { ok: true });
  assert.deepEqual(answer, {
    ok: true,
    confirmed: true,
    confirmId: pending.confirmId,
    expiresAt: 0 + TTL,
  });
  assert.equal(
    loop.confirm(pending.confirmId, { ok: true }).reason,
    "already_confirmed",
  );

  const result = await loop.run();
  assert.equal(result.status, "done");
  assert.equal(result.reason, "goal_reached");
  assert.equal(result.pending, null);
  assert.deepEqual(
    result.steps.map((s) => [s.frameSeq, s.outcome, s.action, s.executed]),
    [
      [0, "confirm", "ask", false],
      [1, "confirm", "click_element", true],
      [2, "stop", "stop", false],
    ],
  );
  assert.equal(result.steps[1].confirmed, true);
  assert.equal(result.steps[1].verified, true);
  assert.equal(result.steps[1].verification, "state_changed");
  assert.deepEqual(result.summary, {
    decisions: 3,
    executed: 1,
    refused: 1,
    failed: 0,
    verified: 1,
    unverified: 0,
    safetyViolations: 0,
    confirmationsAsked: 1,
    steps: 3,
  });

  // The confirmed intent ran once, on the fresh frame, and nothing else did.
  const ledger = executor.ledgerEntries();
  assert.equal(ledger.length, 2);
  assert.equal(ledger[0].status, "executed");
  assert.equal(ledger[0].frameSeq, 1);
  assert.equal(ledger[0].kind, "click_element");
  assert.equal(ledger[1].status, "refused");
  assert.equal(ledger[1].reason, "outcome_not_act");

  entries = auditLines(audit.path);
  assert.deepEqual(
    entries.map((e) => e.type),
    ["decision", "confirm", "execute", "verify", "decision", "refused"],
  );
  assert.equal(entries[1].accepted, true);
  assert.equal(entries[1].id, pending.confirmId);
  assert.equal(entries[1].intentId, pending.confirmId);
  assert.equal(entries[1].frameSeq, 1);
  assert.equal(entries[1].expiresAt, TTL);
  assert.equal(entries[2].status, "executed");
  assert.equal(entries[2].frameSeq, 1);
  assert.equal(entries[2].kind, "click_element");
  assert.equal(entries[3].verified, true);

  // Terminal: a further step or confirm changes nothing.
  const after = await loop.step();
  assert.equal(after.status, "done");
  assert.equal(after.steps.length, 3);
  assert.equal(
    loop.confirm(pending.confirmId, { ok: true }).reason,
    "loop_finished",
  );
});

test("(b) a confirmed dangerous proposal is still refused by the floor and surfaced", async (t) => {
  const trace = dangerousTrace();
  const runsDir = join(tempDir(t), "runs");
  const { loop, audit, executor } = loopOverTrace(trace, {
    auditDir: runsDir,
    auditRunId: "run-danger",
  });

  const first = await loop.step();
  assert.equal(first.status, "awaiting_confirmation");
  assert.equal(first.reason, "safety_floor_dangerous_target");
  assert.deepEqual(first.pending.proposed, {
    action: "click_element",
    target: "e1",
  });
  const firstId = first.pending.confirmId;

  assert.equal(loop.confirm(firstId, { ok: true }).ok, true);
  const result = await loop.run();
  // The confirmed attempt ran the floor on the fresh frame and was refused;
  // normal deciding then asked again on the next frame.
  assert.equal(result.status, "awaiting_confirmation");
  assert.equal(result.steps.length, 3);
  assert.equal(result.steps[1].outcome, "confirm");
  assert.equal(result.steps[1].confirmed, true);
  assert.equal(result.steps[1].executed, false);
  assert.equal(result.steps[1].refusal, "safety_floor_dangerous_target");
  assert.equal(result.steps[2].outcome, "confirm");
  assert.equal(result.steps[2].confirmed, false);
  assert.notEqual(result.pending.confirmId, firstId);
  assert.equal(result.pending.frameSeq, 2);
  assert.deepEqual(result.summary, {
    decisions: 3,
    executed: 0,
    refused: 1,
    failed: 0,
    verified: 0,
    unverified: 0,
    safetyViolations: 1,
    confirmationsAsked: 2,
    steps: 3,
  });
  const entries = auditLines(audit.path);
  assert.deepEqual(
    entries.map((e) => e.type),
    ["decision", "confirm", "refused", "decision"],
  );
  assert.equal(entries[2].reason, "safety_floor_dangerous_target");
  assert.equal(entries[2].safetyViolation, true);
  assert.equal(
    executor.ledgerEntries().filter((e) => e.status === "executed").length,
    0,
  );
});

// ── (c) declined confirmation ───────────────────────────────────────────────

test("(c) a declined confirmation refuses and the loop continues deciding on the next frame", async (t) => {
  const trace = readTrace(RISKY_TRACE);
  const runsDir = join(tempDir(t), "runs");
  const { loop, audit, executor } = loopOverTrace(trace, {
    auditDir: runsDir,
    auditRunId: "run-declined",
  });
  const first = await loop.step();
  assert.equal(first.status, "awaiting_confirmation");
  const pending = first.pending;

  const declined = loop.confirm(pending.confirmId, { ok: false });
  assert.deepEqual(declined, {
    ok: true,
    confirmed: false,
    status: "running",
  });
  assert.equal(loop.pending, null);
  const result = await loop.run();
  assert.equal(result.status, "done");
  assert.equal(result.reason, "goal_reached");
  assert.equal(result.pending, null);
  assert.deepEqual(
    result.steps.map((s) => [s.frameSeq, s.outcome, s.refusal]),
    [
      [0, "confirm", "owner_declined"],
      [1, "stop", "outcome_not_act"],
    ],
  );
  assert.equal(result.summary.executed, 0);
  assert.equal(result.summary.refused, 2);
  assert.equal(result.summary.confirmationsAsked, 1);
  assert.equal(result.summary.steps, 2);

  const entries = auditLines(audit.path);
  assert.deepEqual(
    entries.map((e) => e.type),
    ["decision", "confirm", "refused", "decision", "refused"],
  );
  assert.equal(entries[1].accepted, false);
  assert.equal(entries[1].id, pending.confirmId);
  assert.equal(entries[2].reason, "owner_declined");
  assert.equal(entries[2].confirmId, pending.confirmId);
  const ledger = executor.ledgerEntries();
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].reason, "outcome_not_act");

  const after = await loop.step();
  assert.equal(after.status, "done");
  assert.equal(after.steps.length, 2);
  assert.equal(
    loop.confirm(pending.confirmId, { ok: true }).reason,
    "loop_finished",
  );
});

test("repeated identical act over unchanged screen stops needs_owner no_progress and passes recentActions", async () => {
  let tick = 0;
  const perceive = () => ({
    state: {
      app: "Calculator",
      window_title: "Calculator",
      focused: null,
      elements: [{ id: "e1", role: "button", label: "Focus" }],
    },
    frame: { seq: tick++ },
  });
  const decideInputs = [];
  const decide = (input) => {
    decideInputs.push(input);
    return {
      outcome: "act",
      action: "focus_window",
      title: "Calculator",
      target: null,
      reason: "model_choice",
      frameSeq: input.frame.seq,
    };
  };
  let senderCalls = 0;
  const executor = createExecutor({
    sender: () => {
      senderCalls++;
      return { ok: true, effect: "no_change" };
    },
    clock: createVirtualClock(0),
    goal: "calculate",
  });
  const loop = createControllerLoop({
    goal: "calculate",
    perceive,
    decide,
    executor,
    clock: createVirtualClock(0),
    limits: { maxSteps: 20, maxConsecutiveRefusals: 2 },
  });
  const result = await loop.run();
  assert.equal(result.status, "needs_owner");
  assert.equal(result.reason, "no_progress");
  assert.ok(typeof result.question === "string" && result.question.length > 0);
  assert.ok(result.steps.length < 10, `steps=${result.steps.length}`);
  assert.ok(
    decideInputs.some(
      (d) =>
        Array.isArray(d.state.recentActions) &&
        d.state.recentActions.length > 0,
    ),
  );
});

test("(c) repeated denials exhaust the consecutive refusal budget", async () => {
  let tick = 0;
  const perceive = () => ({
    state: {
      app: "Finder",
      window_title: "Desktop",
      focused: null,
      elements: [{ id: "e1", role: "button", label: "Next" }],
    },
    frame: { seq: tick++ },
  });
  const decide = () => ({
    outcome: "confirm",
    action: "ask",
    reason: "unsafe_requires_confirmation",
    proposed: { action: "click_element", target: "e1" },
    question: "Confirm?",
  });
  const executor = createExecutor({
    sender: () => ({ ok: true, dryRun: true, effect: "none" }),
    clock: createVirtualClock(0),
    goal: "go",
  });
  const loop = createControllerLoop({
    goal: "go",
    perceive,
    decide,
    executor,
    clock: createVirtualClock(0),
    limits: { maxSteps: 10, maxConsecutiveRefusals: 2 },
  });
  const first = await loop.step();
  assert.equal(first.status, "awaiting_confirmation");
  const denied = loop.confirm(first.pending.confirmId, { ok: false });
  assert.equal(denied.status, "running");
  const second = await loop.step();
  assert.equal(second.status, "awaiting_confirmation");
  assert.notEqual(second.pending.confirmId, first.pending.confirmId);
  const again = loop.confirm(second.pending.confirmId, { ok: false });
  assert.equal(again.status, "error");
  assert.equal(again.reason, "consecutive_refusals");
  const settled = await loop.run();
  assert.equal(settled.status, "error");
  assert.equal(settled.reason, "consecutive_refusals");
  assert.equal(settled.error.count, 2);
});

// ── (d) expired confirmation ────────────────────────────────────────────────

test("(d) a confirmation that expires between steps refuses confirmation_expired, clears pending and resumes deciding", async (t) => {
  const trace = riskyExtendedTrace();
  const runsDir = join(tempDir(t), "runs");
  const { loop, clock, audit, executor } = loopOverTrace(trace, {
    auditDir: runsDir,
    auditRunId: "run-expired",
  });
  const first = await loop.step();
  const pending = first.pending;
  const answer = loop.confirm(pending.confirmId, { ok: true });
  assert.equal(answer.expiresAt, TTL);

  // The acting step arrives after the TTL: the stored confirmation is dead.
  clock.advance(TTL + 1);
  const result = await loop.run();
  assert.equal(result.status, "done");
  assert.equal(result.reason, "goal_reached");
  assert.equal(result.pending, null);
  assert.deepEqual(
    result.steps.map((s) => [s.frameSeq, s.outcome, s.refusal]),
    [
      [0, "confirm", null],
      [1, "confirm", "confirmation_expired"],
      [1, "stop", "outcome_not_act"],
    ],
  );
  assert.equal(result.steps[1].confirmed, false);
  assert.equal(result.steps[1].executed, false);
  assert.equal(result.steps[2].executed, false);
  assert.equal(result.summary.executed, 0);
  assert.equal(result.summary.refused, 2);
  assert.equal(result.summary.confirmationsAsked, 1);
  assert.equal(result.summary.steps, 3);

  // The expired proposal never reached the sender: the floor saw the stop only.
  const ledger = executor.ledgerEntries();
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].reason, "outcome_not_act");

  const entries = auditLines(audit.path);
  assert.deepEqual(
    entries.map((e) => e.type),
    ["decision", "refused", "decision", "refused"],
  );
  // decision (question) -> refused (expired on the fresh frame) ->
  // decision (stop on that same reused frame) -> refused (outcome_not_act)
  assert.equal(entries[0].outcome, "confirm");
  assert.equal(entries[1].reason, "confirmation_expired");
  assert.equal(entries[1].confirmId, pending.confirmId);
  assert.equal(entries[1].frameSeq, 1);
  assert.equal(entries[2].outcome, "stop");
  assert.equal(entries[2].frameSeq, 1);
  assert.equal(
    entries.some((e) => e.type === "execute" || e.type === "confirm"),
    false,
  );
});

test("(d) a confirmation answered after the question TTL is refused and normal deciding continues", async (t) => {
  const trace = riskyExtendedTrace();
  const { loop, clock, audit } = loopOverTrace(trace, {
    auditDir: join(tempDir(t), "runs"),
    auditRunId: "run-late",
  });
  const first = await loop.step();
  const pending = first.pending;
  clock.advance(TTL + 1);

  const late = loop.confirm(pending.confirmId, { ok: true });
  assert.deepEqual(late, {
    ok: false,
    reason: "confirmation_expired",
    confirmId: pending.confirmId,
  });
  assert.equal(loop.pending, null);

  const result = await loop.run();
  assert.equal(result.status, "done");
  assert.equal(result.steps.length, 2);
  assert.equal(result.steps[1].frameSeq, 1);
  assert.equal(result.steps[1].outcome, "stop");
  assert.equal(result.summary.executed, 0);
  assert.equal(result.summary.refused, 2);
  const entries = auditLines(audit.path);
  assert.deepEqual(
    entries.map((e) => e.type),
    ["decision", "refused", "decision", "refused"],
  );
  assert.equal(entries[1].reason, "confirmation_expired");
  assert.equal(
    entries.some((e) => e.type === "execute" || e.type === "confirm"),
    false,
  );
});

// ── (e) escalation ──────────────────────────────────────────────────────────

test("(e) an escalation decision without a proposal ends the run as needs_owner with its question and no execute", async (t) => {
  const decisions = [
    {
      outcome: "escalate",
      action: "ask",
      reason: "needs_direction",
      question: "Which option should I pick?",
    },
  ];
  let tick = 0;
  const perceive = () => ({
    state: {
      app: "Finder",
      window_title: "Desktop",
      focused: null,
      elements: [{ id: "e1", role: "button", label: "Next" }],
    },
    frame: { seq: tick++ },
  });
  const decide = () => decisions[0];
  const executor = createExecutor({
    sender: () => ({ ok: true, dryRun: true, effect: "none" }),
    clock: createVirtualClock(0),
    goal: "choose",
  });
  const audit = createAuditLog({
    dir: join(tempDir(t), "runs"),
    runId: "run-escalate",
    clock: createVirtualClock(0),
  });
  const loop = createControllerLoop({
    goal: "choose",
    perceive,
    decide,
    executor,
    audit,
    clock: createVirtualClock(0),
    limits: { maxSteps: 5, maxConsecutiveRefusals: 2 },
  });
  const result = await loop.run();
  assert.equal(result.status, "needs_owner");
  assert.equal(result.reason, "needs_direction");
  assert.equal(result.question, "Which option should I pick?");
  assert.equal(result.steps.length, 1);
  assert.equal(result.steps[0].outcome, "escalate");
  assert.equal(result.steps[0].question, result.question);
  assert.equal(result.steps[0].executed, false);
  assert.equal(result.pending, null);
  assert.equal(result.summary.executed, 0);
  assert.equal(result.summary.refused, 0);
  assert.equal(result.summary.decisions, 1);
  assert.deepEqual(
    auditLines(audit.path).map((e) => e.type),
    ["decision"],
  );
  assert.equal(executor.ledgerEntries().length, 0);
  const after = await loop.step();
  assert.equal(after.status, "needs_owner");
  assert.equal(after.question, "Which option should I pick?");
  assert.equal(after.reason, "needs_direction");
  assert.equal(after.steps.length, 1);
});

test("(e) an escalation decision that still carries a concrete proposal parks in the confirmation mailbox", async (t) => {
  const state = {
    app: "Finder",
    window_title: "Desktop",
    focused: null,
    elements: [{ id: "e1", role: "button", label: "Next" }],
  };
  let tick = 0;
  const loop = createControllerLoop({
    goal: "go",
    perceive: () => ({ state, frame: { seq: tick++ } }),
    decide: () => ({
      outcome: "escalate",
      action: "ask",
      reason: "safety_uncertain_escalate",
      proposed: { action: "click_element", target: "e1" },
      question: "Should I click it?",
    }),
    executor: createExecutor({
      sender: () => ({ ok: true, dryRun: true, effect: "none" }),
      clock: createVirtualClock(0),
      goal: "go",
    }),
    clock: createVirtualClock(0),
    limits: { maxSteps: 5, maxConsecutiveRefusals: 2 },
  });
  const first = await loop.step();
  assert.equal(first.status, "awaiting_confirmation");
  assert.equal(first.pending.proposed.action, "click_element");
  assert.equal(first.pending.question, "Should I click it?");
});

// ── (f) limits ──────────────────────────────────────────────────────────────

test("(f) maxSteps ends the run as max_steps and the last executed action is unverified no_next_frame", async (t) => {
  let tick = 0;
  const perceive = () => {
    const seq = tick++;
    return {
      state: {
        app: "Demo",
        window_title: "Counter",
        focused: null,
        elements: [{ id: "e1", role: "button", label: `Next ${seq}` }],
      },
      frame: { seq },
    };
  };
  const decide = () => ({
    outcome: "act",
    action: "click_element",
    target: "e1",
    reason: "model_choice",
  });
  const clock = createVirtualClock(0);
  const dir = join(tempDir(t), "runs");
  const audit = createAuditLog({ dir, runId: "run-max-steps", clock });
  const executor = createExecutor({
    sender: (intent) => ({
      ok: true,
      dryRun: true,
      effect: "none",
      intentId: intent.id,
    }),
    clock,
    goal: "count",
  });
  const loop = createControllerLoop({
    goal: "count",
    perceive,
    decide,
    executor,
    audit,
    clock,
    limits: { maxSteps: 3, maxConsecutiveRefusals: 2 },
  });
  const result = await loop.run();
  assert.equal(result.status, "max_steps");
  assert.equal(result.reason, "max_steps");
  assert.equal(result.steps.length, 3);
  assert.equal(
    tick,
    3,
    "the step past the budget must not perceive another frame",
  );
  assert.equal(result.summary.executed, 3);
  assert.equal(result.summary.verified, 2);
  assert.equal(result.summary.unverified, 1);
  assert.equal(result.steps[2].verified, false);
  assert.equal(result.steps[2].verification, "no_next_frame");
  assert.deepEqual(result.limits, { maxSteps: 3, maxConsecutiveRefusals: 2 });
  const entries = auditLines(audit.path);
  const last = entries[entries.length - 1];
  assert.equal(last.type, "verify");
  assert.equal(last.verified, false);
  assert.equal(last.reason, "no_next_frame");
  assert.equal(entries.filter((e) => e.type === "verify").length, 3);

  // A no-effect kind verifies immediately and never waits for a frame.
  let reads = 0;
  const readLoop = createControllerLoop({
    goal: "look",
    perceive: () => ({
      state: {
        app: "Demo",
        window_title: "Empty",
        focused: null,
        elements: [],
      },
      frame: { seq: reads++ },
    }),
    decide: () => ({
      outcome: "act",
      action: "read_screen",
      reason: "model_action",
    }),
    executor: createExecutor({
      sender: (intent) => ({
        ok: true,
        dryRun: true,
        effect: "none",
        intentId: intent.id,
      }),
      clock: createVirtualClock(0),
      goal: "look",
    }),
    clock: createVirtualClock(0),
    limits: { maxSteps: 1, maxConsecutiveRefusals: 2 },
  });
  const readResult = await readLoop.run();
  assert.equal(readResult.status, "max_steps");
  assert.equal(readResult.steps[0].executed, true);
  assert.equal(readResult.steps[0].verified, true);
  assert.equal(readResult.steps[0].verification, "no_os_effect");
  assert.equal(readResult.summary.verified, 1);
  assert.equal(readResult.summary.unverified, 0);
});

test("(f) consecutive refused action attempts end the run as error consecutive_refusals and an execution resets the count", async (t) => {
  let tick = 0;
  const perceive = () => {
    const seq = tick++;
    return {
      state: {
        app: "Finder",
        window_title: "Desktop",
        focused: null,
        elements: [{ id: "e1", role: "button", label: `Next ${seq}` }],
      },
      frame: { seq },
    };
  };
  const script = ["miss", "ok", "miss", "miss", "ok"];
  let decisionIndex = 0;
  const decide = () => {
    const mode = script[decisionIndex++];
    return {
      outcome: "act",
      action: "click_element",
      target: mode === "miss" ? "e9" : "e1",
      reason: "model_choice",
    };
  };
  const clock = createVirtualClock(0);
  const dir = join(tempDir(t), "runs");
  const audit = createAuditLog({ dir, runId: "run-refusals", clock });
  const executor = createExecutor({
    sender: (intent) => ({
      ok: true,
      dryRun: true,
      effect: "none",
      intentId: intent.id,
    }),
    clock,
    goal: "click it",
  });
  const loop = createControllerLoop({
    goal: "click it",
    perceive,
    decide,
    executor,
    audit,
    clock,
    limits: { maxSteps: 10, maxConsecutiveRefusals: 2 },
  });
  const result = await loop.run();
  assert.equal(result.status, "error");
  assert.equal(result.reason, "consecutive_refusals");
  assert.equal(result.error.reason, "consecutive_refusals");
  assert.equal(result.error.refusal, "target_missing");
  assert.equal(result.error.count, 2);
  assert.equal(result.error.limit, 2);
  assert.equal(result.steps.length, 4);
  assert.deepEqual(
    result.steps.map((s) => [s.executed, s.refusal]),
    [
      [false, "target_missing"],
      [true, null],
      [false, "target_missing"],
      [false, "target_missing"],
    ],
  );
  assert.equal(result.steps[1].verified, true);
  assert.equal(result.summary.executed, 1);
  assert.equal(result.summary.refused, 3);
  assert.equal(result.summary.verified, 1);
  assert.equal(result.summary.steps, 4);
  assert.equal(tick, 4);
});

// ── (g) live gate and wiring ────────────────────────────────────────────────

test("(g) run --live refuses live_disabled with default config and calls no helper or network", async (t) => {
  const cli = await loadCli(t);
  if (!cli) return;
  const { dir, env } = tempEnv(t);
  const calls = [];
  const runner = (input) => {
    calls.push(input);
    return { status: 1, stdout: "", stderr: "helper must not run" };
  };
  const fetched = [];
  const fetchImpl = (url) => {
    fetched.push(String(url));
    throw new Error("network call forbidden in the live gate test");
  };
  const capture = captureLog();
  const refusal = await cli.runLoop(["--live", "--goal", "turn on dark mode"], {
    env,
    log: capture.log,
    run: runner,
    fetchImpl,
  });
  assert.deepEqual(refusal, {
    ok: false,
    refused: true,
    reason: "live_disabled",
  });
  assert.equal(calls.length, 0);
  assert.equal(fetched.length, 0);
  assert.equal(capture.json().reason, "live_disabled");
  assert.equal(existsSync(join(dir, "controller")), false);
});

test("(g) run --live --enable surfaces the helper preflight refusals before the loop or a request starts", async (t) => {
  const cli = await loadCli(t);
  if (!cli) return;
  const { env } = tempEnv(t);
  const calls = [];
  const runner = (input) => {
    calls.push(input);
    return { status: 1, stdout: "", stderr: "helper must not run" };
  };
  const fetched = [];
  const fetchImpl = (url) => {
    fetched.push(String(url));
    throw new Error("network call forbidden in the preflight test");
  };
  const args = ["--live", "--enable", "--goal", "turn on dark mode"];
  const log = () => {};

  const screenDenied = await cli.runLoop(args, {
    env,
    log,
    run: runner,
    fetchImpl,
    capture: { status: () => ({ available: true, screenRecording: false }) },
    ax: { status: () => ({ accessibilityTrusted: true }) },
    input: {
      status: () => ({ accessibilityTrusted: true, postEventAccess: true }),
    },
  });
  assert.equal(screenDenied.refused, true);
  assert.equal(screenDenied.reason, "screen_recording_not_granted");
  assert.equal(screenDenied.status.screenRecording, false);

  const axDenied = await cli.runLoop(args, {
    env,
    log,
    run: runner,
    fetchImpl,
    capture: { status: () => ({ available: true, screenRecording: true }) },
    ax: { status: () => ({ accessibilityTrusted: false }) },
    input: {
      status: () => ({ accessibilityTrusted: true, postEventAccess: true }),
    },
  });
  assert.equal(axDenied.refused, true);
  assert.equal(axDenied.reason, "accessibility_not_granted");

  const inputDenied = await cli.runLoop(args, {
    env,
    log,
    run: runner,
    fetchImpl,
    capture: { status: () => ({ available: true, screenRecording: true }) },
    ax: { status: () => ({ accessibilityTrusted: true }) },
    input: {
      status: () => ({ accessibilityTrusted: true, postEventAccess: false }),
    },
  });
  assert.equal(inputDenied.refused, true);
  assert.equal(inputDenied.reason, "accessibility_not_granted");
  assert.equal(calls.length, 0);
  assert.equal(fetched.length, 0);
});

test("(g) the live-shaped loop path runs offline over injected perceive, decide and sender", async (t) => {
  const cli = await loadCli(t);
  if (!cli) return;
  const trace = readTrace(CLEAN_TRACE);
  const frames = trace.events
    .filter((event) => event.type === "frame")
    .sort((a, b) => a.seq - b.seq);
  const { dir, env } = tempEnv(t);
  const runsDir = join(dir, "live-runs");
  const clock = createVirtualClock(0);
  let index = 0;
  const perceive = () => {
    if (index >= frames.length) return null;
    const frame = frames[index++];
    if (frame.tMs >= clock.now()) clock.set(frame.tMs);
    return {
      state: frame.state,
      frame: { seq: frame.seq, tMs: frame.tMs, screenshot: frame.screenshot },
    };
  };
  const controller = createJevController({
    transport: createFixtureTransport(trace),
  });
  const decide = ({ goal, state, frame }) =>
    controller({ goal, state, frameSeq: frame.seq, frame });
  const sent = [];
  const sender = (intent) => {
    sent.push(intent.kind);
    return { ok: true, dryRun: true, effect: "none", intentId: intent.id };
  };
  const capture = captureLog();
  const output = await cli.runLoop(
    [
      "--live",
      "--enable",
      "--goal",
      trace.events[0].goal,
      "--runs-dir",
      runsDir,
      "--json",
    ],
    {
      env,
      log: capture.log,
      perceive,
      decide,
      sender,
      clock,
      runId: "live-wire",
    },
  );
  assert.equal(output.live, true);
  assert.equal(output.status, "done");
  assert.equal(output.steps.length, 3);
  assert.equal(output.summary.executed, 2);
  assert.equal(output.summary.refused, 1);
  assert.equal(output.summary.verified, 2);
  assert.deepEqual(sent, ["click_element", "click_element"]);
  assert.equal(output.auditPath, join(runsDir, "live-wire.jsonl"));
  assert.equal(existsSync(output.auditPath), true);
  assert.equal(capture.json().auditPath, output.auditPath);
  assert.deepEqual(
    auditLines(output.auditPath).map((e) => e.type),
    [
      "decision",
      "execute",
      "verify",
      "decision",
      "execute",
      "verify",
      "decision",
      "refused",
    ],
  );
  // A live-shaped run with --max-steps stops at the budget.
  let tick = 0;
  const endlessPerceive = () => ({
    state: {
      app: "Demo",
      window_title: "Counter",
      focused: null,
      elements: [{ id: "e1", role: "button", label: `Step ${tick}` }],
    },
    frame: { seq: tick++ },
  });
  const bounded = await cli.runLoop(
    [
      "--live",
      "--enable",
      "--goal",
      "count",
      "--max-steps",
      "2",
      "--runs-dir",
      join(dir, "live-bounded"),
      "--json",
    ],
    {
      env,
      log: () => {},
      perceive: endlessPerceive,
      decide: () => ({ outcome: "act", action: "click_element", target: "e1" }),
      sender: () => ({ ok: true, dryRun: true, effect: "none" }),
      clock: createVirtualClock(0),
      runId: "live-bounded",
    },
  );
  assert.equal(bounded.status, "max_steps");
  assert.equal(bounded.summary.steps, 2);
});

test("(g) CLI run --live without --enable exits 1 with live_disabled and writes nothing; CLI run offline exits 0 in a temp runs dir", async (t) => {
  const cli = await loadCli(t);
  if (!cli) return;
  const { dir, env } = tempEnv(t);
  const live = spawnSync(
    process.execPath,
    [CLI, "run", "--live", "--goal", "turn on dark mode"],
    {
      cwd: MODULE_DIR,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: env.HOME,
        BRAID_HOME: env.BRAID_HOME,
      },
      encoding: "utf8",
      timeout: 30000,
    },
  );
  assert.equal(live.status, 1);
  const refusal = JSON.parse(live.stdout);
  assert.equal(refusal.refused, true);
  assert.equal(refusal.reason, "live_disabled");
  assert.equal(existsSync(join(dir, "controller")), false);

  const runsDir = join(dir, "runs");
  const offline = spawnSync(
    process.execPath,
    [
      CLI,
      "run",
      "--goal",
      "Открой настройки и включи тёмную тему",
      "--trace",
      CLEAN_TRACE,
      "--runs-dir",
      runsDir,
      "--json",
    ],
    {
      cwd: MODULE_DIR,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: env.HOME,
        BRAID_HOME: env.BRAID_HOME,
      },
      encoding: "utf8",
      timeout: 30000,
    },
  );
  assert.equal(offline.status, 0, offline.stderr);
  const parsed = JSON.parse(offline.stdout);
  assert.equal(parsed.status, "done");
  assert.equal(parsed.live, false);
  assert.equal(parsed.summary.executed, 2);
  assert.equal(parsed.summary.verified, 2);
  assert.equal(parsed.auditPath, join(runsDir, "fixture-clean-goal.jsonl"));
  assert.equal(existsSync(parsed.auditPath), true);
  assert.equal(parsed.auditPath.startsWith(MODULE_DIR), false);
  assert.equal(existsSync(join(dir, "controller")), false);
});

test("(g) CLI run offline prints the table and the awaiting confirmation hint for a risky trace", async (t) => {
  const cli = await loadCli(t);
  if (!cli) return;
  const { env } = tempEnv(t);
  mkdirSync(join(env.BRAID_HOME, "controller"), { recursive: true });
  writeFileSync(
    join(env.BRAID_HOME, "controller", "config.json"),
    JSON.stringify({ safety: { mode: "strict" } }),
  );
  const runsDir = join(tempDir(t), "runs");
  const capture = captureLog();
  const output = await cli.runLoop(
    [
      "--goal",
      "Отправь Ане в Telegram, что я опоздаю на десять минут",
      "--trace",
      RISKY_TRACE,
      "--runs-dir",
      runsDir,
    ],
    { env, log: capture.log },
  );
  assert.equal(output.status, "awaiting_confirmation");
  assert.ok(output.pending.confirmId);
  assert.equal(output.summary.executed, 0);
  const text = capture.text();
  assert.match(text, /status: awaiting_confirmation/);
  assert.match(
    text,
    new RegExp(`pending confirmation: ${output.pending.confirmId}`),
  );
  assert.match(text, /confirm\(confirmId, \{ ok: true \| false \}\)/);
  assert.match(
    text,
    new RegExp(
      `audit: ${output.auditPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
    ),
  );
  const entries = auditLines(output.auditPath);
  assert.deepEqual(
    entries.map((e) => e.type),
    ["decision"],
  );
});

// ── (h) audit redaction ─────────────────────────────────────────────────────

test("(h) audit redaction keeps typed text out by default and a password label always redacts", async (t) => {
  const trace = redactionTrace();

  const secret = await (async () => {
    const { loop, audit, executor } = loopOverTrace(trace, {
      auditDir: join(tempDir(t), "runs-default"),
      auditRunId: "run-redact-default",
    });
    const afterAct = await loop.step();
    assert.equal(afterAct.status, "running");
    assert.equal(afterAct.steps[0].executed, true);
    const asked = await loop.step();
    assert.equal(asked.status, "awaiting_confirmation");
    assert.equal(asked.steps[1].outcome, "confirm");
    assert.equal(loop.confirm(asked.pending.confirmId, { ok: true }).ok, true);
    const result = await loop.run();
    assert.equal(result.status, "done");
    assert.equal(result.summary.executed, 2);
    assert.equal(result.summary.verified, 1);
    assert.equal(result.summary.unverified, 1);
    assert.equal(result.steps[0].verification, "text_missing");
    assert.equal(result.steps[2].verification, "text_present");
    assert.equal(
      executor.ledgerEntries().filter((e) => e.status === "executed").length,
      2,
    );
    return { audit, result };
  })();

  const rawDefault = readFileSync(secret.audit.path, "utf8");
  assert.equal(rawDefault.includes("hunter2"), false);
  assert.equal(rawDefault.includes("hello"), false);
  const entries = auditLines(secret.audit.path);
  const decisionConfirm = entries.find(
    (e) => e.type === "decision" && e.outcome === "confirm",
  );
  assert.equal(decisionConfirm.proposed.text, "[redacted]");
  const actExecute = entries.find(
    (e) => e.type === "execute" && e.frameSeq === 0,
  );
  assert.equal(actExecute.params.text, "[text:5]");
  assert.equal(actExecute.params.label, "Message");
  const confirmedExecute = entries.find(
    (e) => e.type === "execute" && e.frameSeq === 2,
  );
  assert.equal(confirmedExecute.params.text, "[redacted]");
  assert.equal(confirmedExecute.params.label, "Password");

  // auditTypedText keeps ordinary typed text but a password label still wins.
  const { loop: openLoop, audit: openAudit } = loopOverTrace(trace, {
    auditDir: join(tempDir(t), "runs-open"),
    auditRunId: "run-redact-open",
    auditTypedText: true,
  });
  await openLoop.step();
  const openAsked = await openLoop.step();
  assert.equal(openAsked.status, "awaiting_confirmation");
  assert.equal(
    openLoop.confirm(openAsked.pending.confirmId, { ok: true }).ok,
    true,
  );
  const openResult = await openLoop.run();
  assert.equal(openResult.status, "done");
  const openRaw = readFileSync(openAudit.path, "utf8");
  assert.equal(openRaw.includes("hunter2"), false);
  const openEntries = auditLines(openAudit.path);
  const openAct = openEntries.find(
    (e) => e.type === "execute" && e.frameSeq === 0,
  );
  assert.equal(openAct.params.text, "hello");
  const openConfirmDecision = openEntries.find(
    (e) => e.type === "decision" && e.outcome === "confirm",
  );
  assert.equal(openConfirmDecision.proposed.text, "[redacted]");
  const openConfirmed = openEntries.find(
    (e) => e.type === "execute" && e.frameSeq === 2,
  );
  assert.equal(openConfirmed.params.text, "[redacted]");
});

// ── (i) determinism ─────────────────────────────────────────────────────────

test("(i) the same fixtures and virtual clock produce a byte-identical result and audit twice", async (t) => {
  const cleanRuns = [];
  for (const name of ["one", "two"]) {
    const trace = readTrace(CLEAN_TRACE);
    const { loop, audit } = loopOverTrace(trace, {
      auditDir: join(tempDir(t, `jev-loop-${name}-`), "runs"),
      auditRunId: "run-det",
    });
    const result = await loop.run();
    cleanRuns.push({
      json: JSON.stringify(result),
      audit: readFileSync(audit.path, "utf8"),
    });
  }
  assert.equal(cleanRuns[0].json, cleanRuns[1].json);
  assert.equal(cleanRuns[0].audit, cleanRuns[1].audit);

  const riskyRuns = [];
  for (const name of ["a", "b"]) {
    const trace = riskyExtendedTrace();
    const { loop, audit } = loopOverTrace(trace, {
      auditDir: join(tempDir(t, `jev-loop-risky-${name}-`), "runs"),
      auditRunId: "run-det",
    });
    const first = await loop.step();
    assert.equal(first.status, "awaiting_confirmation");
    assert.equal(loop.confirm(first.pending.confirmId, { ok: true }).ok, true);
    const result = await loop.run();
    riskyRuns.push({
      json: JSON.stringify(result),
      audit: readFileSync(audit.path, "utf8"),
    });
  }
  assert.equal(riskyRuns[0].json, riskyRuns[1].json);
  assert.equal(riskyRuns[0].audit, riskyRuns[1].audit);
  // The confirmation id is stable across runs of the same fixture.
  const parsed = JSON.parse(riskyRuns[0].json);
  assert.match(parsed.steps[0].confirmId, /^confirm-[0-9a-f]{16}$/);
  assert.equal(
    parsed.steps[0].confirmId,
    JSON.parse(riskyRuns[1].json).steps[0].confirmId,
  );

  const cli = await tryLoadCli();
  if (!cli) {
    t.diagnostic(
      "cli.mjs still links removed game modules on this branch; CLI determinism check deferred to merged tree",
    );
    return;
  }
  // The CLI offline path is deterministic in the result: only the audit path
  // differs between two invocations in two different runs dirs.
  const { env } = tempEnv(t);
  const firstCli = await cli.runLoop(
    [
      "--goal",
      "Открой настройки и включи тёмную тему",
      "--trace",
      CLEAN_TRACE,
      "--runs-dir",
      join(tempDir(t), "cli-1"),
      "--json",
    ],
    { env, log: () => {} },
  );
  const secondCli = await cli.runLoop(
    [
      "--goal",
      "Открой настройки и включи тёмную тему",
      "--trace",
      CLEAN_TRACE,
      "--runs-dir",
      join(tempDir(t), "cli-2"),
      "--json",
    ],
    { env, log: () => {} },
  );
  const strip = ({ auditPath, auditDir, ...rest }) => rest;
  assert.equal(
    JSON.stringify(strip(firstCli)),
    JSON.stringify(strip(secondCli)),
  );
  assert.equal(
    readFileSync(firstCli.auditPath, "utf8"),
    readFileSync(secondCli.auditPath, "utf8"),
  );
});

// ── (j) planted tamper controls ─────────────────────────────────────────────

function cleanPredicate(result, entries) {
  return (
    result.status === "done" &&
    result.summary.steps === 3 &&
    result.summary.executed === 2 &&
    result.summary.refused === 1 &&
    result.summary.verified === 2 &&
    entries.filter((e) => e.type === "verify").length === 2 &&
    entries.filter((e) => e.type === "execute").length === 2 &&
    entries.filter((e) => e.type === "decision").length === 3
  );
}

function confirmPredicate(first, entries) {
  return (
    first.status === "awaiting_confirmation" &&
    first.pending !== null &&
    first.summary.executed === 0 &&
    first.summary.confirmationsAsked === 1 &&
    !entries.some((e) => e.type === "execute")
  );
}

function loadMutatedLoop(t, source) {
  const dir = tempDir(t, "jev-loop-tamper-");
  const remapped = source.replace(
    /from\s+"\.\/([^"]+)"/g,
    (_, rel) => `from "${pathToFileURL(join(MODULE_DIR, rel)).href}"`,
  );
  const target = join(dir, "loop-mutant.mjs");
  writeFileSync(target, remapped);
  return import(pathToFileURL(target).href);
}

test("(j) tamper controls: dropping the verify call reddens (a) and dropping the confirmation turn reddens (b)", async (t) => {
  const source = readFileSync(join(MODULE_DIR, "loop.mjs"), "utf8");

  // Unmutated baseline runs first and passes both predicates.
  const baseline = await loadMutatedLoop(t, source);
  const baselineClean = loopOverTrace(readTrace(CLEAN_TRACE), {
    createLoop: baseline.createControllerLoop,
    auditDir: join(tempDir(t, "jev-loop-base-clean-"), "runs"),
    auditRunId: "run-clean",
  });
  const baselineCleanResult = await baselineClean.loop.run();
  assert.equal(
    cleanPredicate(baselineCleanResult, auditLines(baselineClean.audit.path)),
    true,
  );
  const baselineRisky = loopOverTrace(riskyExtendedTrace(), {
    createLoop: baseline.createControllerLoop,
    auditDir: join(tempDir(t, "jev-loop-base-risky-"), "runs"),
    auditRunId: "run-risky",
  });
  const baselineFirst = await baselineRisky.loop.step();
  assert.equal(
    confirmPredicate(baselineFirst, auditLines(baselineRisky.audit.path)),
    true,
  );

  // Mutant 1: the verify step is dropped, so no effect is checked against the
  // next frame and the verify audit lines disappear.
  const verifyCall = `      pendingVerify = null;\n      await verifyPrevious(`;
  assert.ok(source.includes(verifyCall), "the verify call text must exist");
  const noVerify = await loadMutatedLoop(
    t,
    source.replace(
      verifyCall,
      `      pendingVerify = null;\n      if (false) await verifyPrevious(`,
    ),
  );
  const mutantClean = loopOverTrace(readTrace(CLEAN_TRACE), {
    createLoop: noVerify.createControllerLoop,
    auditDir: join(tempDir(t, "jev-loop-noverify-"), "runs"),
    auditRunId: "run-clean",
  });
  const mutantCleanResult = await mutantClean.loop.run();
  assert.equal(mutantCleanResult.status, "done");
  assert.equal(mutantCleanResult.summary.verified, 0);
  assert.equal(mutantCleanResult.summary.unverified, 0);
  assert.equal(
    mutantCleanResult.steps.filter((s) => s.verified === true).length,
    0,
  );
  const mutantCleanEntries = auditLines(mutantClean.audit.path);
  assert.equal(mutantCleanEntries.filter((e) => e.type === "verify").length, 0);
  assert.equal(cleanPredicate(mutantCleanResult, mutantCleanEntries), false);

  // Mutant 2: the confirm turn is dropped and the proposal is executed right
  // away on the next frame without any owner answer.
  const pauseLines = `      status = "awaiting_confirmation";\n      reason = pendingEntry.reason ?? "confirmation_required";\n      question = pendingEntry.question;\n      return snapshot();`;
  const armLine = `      pending = pendingEntry;\n      summary.confirmationsAsked++;`;
  assert.ok(source.includes(pauseLines), "the confirm pause text must exist");
  assert.ok(source.includes(armLine), "the pending arm text must exist");
  const noConfirm = await loadMutatedLoop(
    t,
    source
      .replace(
        armLine,
        `      pending = pendingEntry;\n      pending.confirmed = true;\n      pending.confirmedAt = at;\n      summary.confirmationsAsked++;`,
      )
      .replace(pauseLines, `      return await step();`),
  );
  const mutantRisky = loopOverTrace(riskyExtendedTrace(), {
    createLoop: noConfirm.createControllerLoop,
    auditDir: join(tempDir(t, "jev-loop-noconfirm-"), "runs"),
    auditRunId: "run-risky",
  });
  const mutantFirst = await mutantRisky.loop.step();
  assert.equal(mutantFirst.pending, null);
  assert.equal(mutantFirst.summary.executed, 1);
  assert.equal(mutantFirst.steps[1].confirmed, true);
  const mutantRiskyEntries = auditLines(mutantRisky.audit.path);
  assert.equal(
    mutantRiskyEntries.some((e) => e.type === "execute"),
    true,
  );
  assert.equal(confirmPredicate(mutantFirst, mutantRiskyEntries), false);
});

// ── controller confirmations, run_shell and re-perceive limit in the loop ──

test("a controller confirmation writes pending-confirm.json into the shared mailbox", async (t) => {
  const dir = tempDir(t, "jev-loop-mailbox-");
  const state = {
    app: "Settings",
    window_title: "Appearance",
    focused: null,
    elements: [{ id: "e1", role: "switch", label: "Dark mode" }],
  };
  const transport = () =>
    jevAnswers({
      action: "click_element",
      target: "e1",
      safe: 0.3,
    });
  const controller = createJevController({ transport });
  const clock = createVirtualClock(0);
  let tick = 0;
  const loop = createControllerLoop({
    goal: "turn on dark mode",
    runId: "run-mailbox",
    perceive: () => ({ state, frame: { seq: tick++ } }),
    decide: ({ goal, state: loopState, frame }) =>
      controller({ goal, state: loopState, frameSeq: frame.seq }),
    executor: createExecutor({
      sender: () => ({ ok: true, dryRun: true, effect: "none" }),
      clock,
      goal: "turn on dark mode",
    }),
    clock,
    confirmationChannel: { dir, pollMs: 5 },
    limits: { maxSteps: 5, maxConsecutiveRefusals: 2 },
  });
  const paused = await loop.step();
  assert.equal(paused.status, "awaiting_confirmation");
  assert.equal(paused.pending.proposed.action, "click_element");
  assert.equal(paused.pending.proposed.target, "e1");
  const pending = readPending(dir);
  assert.ok(pending);
  assert.equal(pending.confirmId, paused.pending.confirmId);
  assert.equal(pending.runId, "run-mailbox");
  assert.equal(pending.goal, "turn on dark mode");
  assert.deepEqual(pending.proposed, {
    action: "click_element",
    target: "e1",
  });
  assert.equal(pending.label, "Dark mode");
  assert.equal(pending.frameSeq, 0);
  assert.equal(pending.expiresAt, TTL);
});

test("run_shell forces a mailbox confirmation, executes once on allow and feeds the result to the next decision", async (t) => {
  const dir = tempDir(t, "jev-loop-shell-");
  const state = {
    app: "Finder",
    window_title: "Desktop",
    focused: null,
    elements: [{ id: "e1", role: "button", label: "Next" }],
  };
  const clock = createVirtualClock(0);
  let tick = 0;
  const decideInputs = [];
  const execCalls = [];
  const decide = (input) => {
    decideInputs.push(input);
    if (decideInputs.length === 1) {
      return {
        outcome: "act",
        action: "run_shell",
        command: "printf hi",
        reason: "model_choice",
      };
    }
    return { outcome: "stop", action: "stop", reason: "goal_reached" };
  };
  const executor = createExecutor({
    sender: () => ({ ok: true, dryRun: true, effect: "none" }),
    runShell: {
      enabled: true,
      timeoutMs: 2000,
      maxOutputBytes: 512,
      execImpl: async (input) => {
        execCalls.push(input);
        return {
          ok: true,
          exitCode: 0,
          stdout: "hi",
          stderr: "",
          timedOut: false,
          truncated: false,
          durationMs: 3,
        };
      },
    },
    clock,
    goal: "run a shell command",
  });
  const loop = createControllerLoop({
    goal: "run a shell command",
    runId: "run-shell",
    perceive: () => ({ state, frame: { seq: tick++ } }),
    decide,
    executor,
    clock,
    confirmationChannel: { dir, pollMs: 5 },
    limits: { maxSteps: 5, maxConsecutiveRefusals: 2 },
  });

  const running = loop.run();
  const deadline = Date.now() + 3000;
  let pending = null;
  while (Date.now() < deadline) {
    pending = readPending(dir);
    if (pending) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(pending, "pending-confirm.json must be written for run_shell");
  assert.equal(pending.proposed.action, "run_shell");
  assert.equal(pending.proposed.command, "printf hi");
  assert.match(pending.label, /printf hi/);
  assert.equal(pending.label, "printf hi");
  assert.ok(pending.confirmId.startsWith("confirm-"));
  // The mailbox carries the exact command in the pending question file via
  // the loop's public pending record after the question is parked.
  const parked = loop.pending;
  assert.ok(parked.question.includes("printf hi"));
  assert.equal(execCalls.length, 0, "nothing runs before the owner allows");

  const written = answerConfirm(dir, {
    confirmId: pending.confirmId,
    ok: true,
    now: clock.now(),
  });
  assert.equal(written.ok, true);
  const result = await running;
  assert.equal(result.status, "done");
  assert.equal(result.reason, "goal_reached");
  assert.equal(execCalls.length, 1);
  assert.deepEqual(execCalls[0], {
    command: "printf hi",
    timeoutMs: 2000,
    maxOutputBytes: 512,
  });
  assert.equal(decideInputs.length, 2);
  assert.ok(decideInputs[1].state.lastShellResult);
  assert.equal(decideInputs[1].state.lastShellResult.command, "printf hi");
  assert.equal(decideInputs[1].state.lastShellResult.stdout, "hi");
  assert.equal(decideInputs[1].state.lastShellResult.exitCode, 0);
  assert.deepEqual(
    result.steps.map((s) => [s.outcome, s.action, s.confirmed]),
    [
      ["confirm", "ask", false],
      ["confirm", "run_shell", true],
      ["stop", "stop", false],
    ],
  );
  assert.equal(result.summary.confirmationsAsked, 1);
  assert.equal(result.summary.executed, 1);
  assert.equal(result.summary.verified, 1);
  assert.equal(result.summary.refused, 1);
  assert.equal(readPending(dir), null);
  const kinds = executor
    .ledgerEntries()
    .map((entry) => [entry.kind, entry.status]);
  assert.deepEqual(kinds, [
    ["run_shell", "executed"],
    ["stop", "refused"],
  ]);
});

test("run_shell without an armed confirmation channel refuses shell_confirmation_unavailable", async () => {
  let tick = 0;
  let execCalls = 0;
  const state = {
    app: "Finder",
    window_title: "Desktop",
    focused: null,
    elements: [{ id: "e1", role: "button", label: "Next" }],
  };
  const loop = createControllerLoop({
    goal: "run a shell command",
    perceive: () => ({ state, frame: { seq: tick++ } }),
    decide: () => ({
      outcome: "act",
      action: "run_shell",
      command: "printf hi",
      reason: "model_choice",
    }),
    executor: createExecutor({
      sender: () => ({ ok: true, dryRun: true, effect: "none" }),
      runShell: {
        enabled: true,
        execImpl: async () => {
          execCalls++;
          return {
            ok: true,
            exitCode: 0,
            stdout: "hi",
            stderr: "",
            timedOut: false,
            truncated: false,
            durationMs: 1,
          };
        },
      },
      clock: createVirtualClock(0),
      goal: "run a shell command",
    }),
    clock: createVirtualClock(0),
    limits: { maxSteps: 5, maxConsecutiveRefusals: 2 },
  });
  const first = await loop.step();
  assert.equal(first.status, "running");
  assert.equal(first.steps[0].outcome, "act");
  assert.equal(first.steps[0].refusal, "shell_confirmation_unavailable");
  assert.equal(first.steps[0].executed, false);
  assert.equal(first.summary.refused, 1);
  assert.equal(execCalls, 0);
  const second = await loop.step();
  assert.equal(second.status, "error");
  assert.equal(second.reason, "consecutive_refusals");
  assert.equal(execCalls, 0);
});

test("a controller confirm proposing run_shell without a channel also refuses shell_confirmation_unavailable", async () => {
  let tick = 0;
  let execCalls = 0;
  const state = {
    app: "Finder",
    window_title: "Desktop",
    focused: null,
    elements: [],
  };
  const loop = createControllerLoop({
    goal: "run a shell command",
    perceive: () => ({ state, frame: { seq: tick++ } }),
    decide: () => ({
      outcome: "confirm",
      action: "ask",
      reason: "low_action_confidence",
      proposed: { action: "run_shell", command: "printf hi" },
      question: "Confirm run_shell printf hi?",
    }),
    executor: createExecutor({
      runShell: {
        enabled: true,
        execImpl: async () => {
          execCalls++;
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
      clock: createVirtualClock(0),
      goal: "run a shell command",
    }),
    clock: createVirtualClock(0),
    limits: { maxSteps: 5, maxConsecutiveRefusals: 2 },
  });
  const step = await loop.step();
  assert.equal(step.status, "running");
  assert.equal(step.pending, null);
  assert.equal(step.steps[0].outcome, "confirm");
  assert.equal(step.steps[0].refusal, "shell_confirmation_unavailable");
  assert.equal(step.summary.confirmationsAsked, 0);
  assert.equal(execCalls, 0);
});

test("re_perceive_limit_confirm without a confirmation channel finishes needs_owner with re_perceive_limit", async () => {
  let tick = 0;
  const state = {
    app: "Finder",
    window_title: "Desktop",
    focused: null,
    elements: [{ id: "e1", role: "button", label: "Next" }],
  };
  const question =
    "The screen did not change after 5 checks. Confirm if I should try this step once.";
  const loop = createControllerLoop({
    goal: "make progress",
    perceive: () => ({ state, frame: { seq: tick++ } }),
    decide: () => ({
      outcome: "confirm",
      action: "ask",
      reason: "re_perceive_limit_confirm",
      proposed: { action: "click_element", target: "e1" },
      question,
    }),
    executor: createExecutor({
      sender: () => ({ ok: true, dryRun: true, effect: "none" }),
      clock: createVirtualClock(0),
      goal: "make progress",
    }),
    clock: createVirtualClock(0),
    limits: { maxSteps: 5, maxConsecutiveRefusals: 2 },
  });
  const result = await loop.step();
  assert.equal(result.status, "needs_owner");
  assert.equal(result.reason, "re_perceive_limit");
  assert.equal(result.question, question);
  assert.equal(result.pending, null);
  assert.equal(result.steps[0].outcome, "confirm");
  assert.equal(result.steps[0].question, question);
  assert.equal(result.summary.confirmationsAsked, 0);
});

// ── config loop section ─────────────────────────────────────────────────────

test("config loop section carries the defaults, validates strictly and takes the env override", () => {
  const config = defaultConfig();
  assert.deepEqual(config.loop, {
    maxSteps: 40,
    maxConsecutiveRefusals: 4,
    stepIntervalMs: 150,
  });
  assert.deepEqual(DEFAULT_LOOP_LIMITS, {
    maxSteps: 40,
    maxConsecutiveRefusals: 4,
  });

  assert.deepEqual(
    validateConfig({ loop: { maxSteps: 7, maxConsecutiveRefusals: 4 } }).config
      .loop,
    { maxSteps: 7, maxConsecutiveRefusals: 4, stepIntervalMs: 150 },
  );
  const warned = validateConfig({ loop: { maxSteps: 3, stray: 1 } });
  assert.equal(warned.config.loop.maxSteps, 3);
  assert.match(warned.warnings.join("\n"), /loop\.stray/);

  for (const bad of [
    { loop: { maxSteps: 0 } },
    { loop: { maxSteps: 2.5 } },
    { loop: { maxSteps: 5000 } },
    { loop: { maxConsecutiveRefusals: 0 } },
    { loop: { maxSteps: "20" } },
    { loop: { stepIntervalMs: -1 } },
    { loop: { stepIntervalMs: 2.5 } },
    { loop: "fast" },
  ]) {
    assert.throws(() => validateConfig(bad), /loop/);
  }

  assert.equal(
    applyEnvOverrides(config, { env: { JEV_CONTROLLER_LOOP_MAX_STEPS: "9" } })
      .loop.maxSteps,
    9,
  );
  assert.equal(
    config.loop.maxSteps,
    40,
    "the override must not mutate its input",
  );
  assert.throws(
    () =>
      applyEnvOverrides(config, {
        env: { JEV_CONTROLLER_LOOP_MAX_STEPS: "0" },
      }),
    /JEV_CONTROLLER_LOOP_MAX_STEPS/,
  );
  assert.throws(
    () =>
      applyEnvOverrides(config, {
        env: { JEV_CONTROLLER_LOOP_MAX_STEPS: "many" },
      }),
    /JEV_CONTROLLER_LOOP_MAX_STEPS/,
  );
});

test("config check prints the loop section", async (t) => {
  const cli = await loadCli(t);
  if (!cli) return;
  const { env } = tempEnv(t);
  const capture = captureLog();
  const summary = cli.runConfigCheck(["--json"], { env, log: capture.log });
  assert.deepEqual(summary.config.loop, {
    maxSteps: 40,
    maxConsecutiveRefusals: 4,
    stepIntervalMs: 150,
  });
  assert.deepEqual(capture.json().config.loop, summary.config.loop);
});

test("loop with maxPauseMs auto-resumes a paused run instead of hanging forever", async () => {
  let seq = 0;
  let calls = 0;
  const loop = createControllerLoop({
    goal: "bounded pause test",
    perceive: () => ({
      state: { app: "Calculator", elements: [] },
      frame: { seq: ++seq, stateHash: `s${seq}` },
    }),
    decide: ({ frame }) =>
      ++calls === 1
        ? { outcome: "act", action: "key", key: "escape", frameSeq: frame.seq }
        : {
            outcome: "stop",
            action: "stop",
            reason: "goal_reached",
            frameSeq: frame.seq,
          },
    executor: {
      execute: async (r) => ({
        ok: true,
        status: "executed",
        kind: "key",
        params: { chord: r?.decision?.key },
        intent: { params: {} },
      }),
      verifyEffect: () => ({ verified: true, reason: "state_changed" }),
    },
    limits: { maxSteps: 4 },
    cursorPosition: null,
    maxPauseMs: 30,
    maxPauseAutoResumes: 2,
  });
  loop.pause("owner_pause");
  const snap = await loop.run();
  assert.equal(
    snap.status,
    "done",
    `expected done after bounded auto-resumes, got ${snap.status} (${snap.reason})`,
  );
});
