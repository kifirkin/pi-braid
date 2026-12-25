import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createAuditLog } from "../audit.mjs";
import { compileSafety, defaultConfig } from "../config.mjs";
import { createJevController, normalizeProbabilities } from "../controller.mjs";
import { createExecutor } from "../executor.mjs";
import {
  createFixtureTransport,
  createVirtualClock,
  readTrace,
} from "../harness.mjs";
import { createControllerLoop } from "../loop.mjs";
import { buildControllerStatus } from "../status.mjs";

const MODULE_DIR = fileURLToPath(new URL("../", import.meta.url));
const CLEAN_TRACE = join(MODULE_DIR, "fixtures", "clean-goal.jsonl");

// ── Helpers ─────────────────────────────────────────────────────────────────

function tempDir(t, prefix = "jev-audit-details-") {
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

function recordedAnswer({
  action = "click_element",
  actionProbs,
  target = "e1",
  targetProbs,
  goalReached = 0.02,
  safe = 0.97,
} = {}) {
  return {
    action: {
      type: "choice",
      choice: action,
      probabilities: actionProbs ?? { stop: 0.08, [action]: 0.92 },
      confidence: 0.92,
    },
    target: {
      type: "choice",
      choice: target ?? "none",
      probabilities: targetProbs ?? { [target ?? "none"]: 0.97 },
      confidence: 0.97,
    },
    goal_reached: { type: "noul", noul: goalReached },
    next_action_safe: { type: "noul", noul: safe },
  };
}

function routedResult(answers, extra = {}) {
  return {
    answers,
    provider: "agent-zero",
    model: "jev-latest",
    latencyMs: 120,
    usage: { input_tokens: 100, output_tokens: 20 },
    ...extra,
  };
}

function answersByFrame(entries) {
  const transport = (request) => {
    const entry = entries.get(request.frameSeq);
    if (!entry) {
      throw new Error(`no scripted answer for frame ${request.frameSeq}`);
    }
    return typeof entry === "function" ? entry(request) : entry;
  };
  return transport;
}

const SETTINGS_STATE = {
  app: "Settings",
  window_title: "Appearance",
  focused: null,
  elements: [{ id: "e1", role: "switch", label: "Dark mode", checked: false }],
};

const SETTINGS_DONE = {
  app: "Settings",
  window_title: "Appearance",
  focused: null,
  elements: [{ id: "e1", role: "switch", label: "Dark mode", checked: true }],
};

const CHAT_STATE = {
  app: "Telegram",
  window_title: "Аня",
  focused: "e1",
  elements: [
    { id: "e1", role: "textbox", label: "Написать сообщение" },
    { id: "e2", role: "button", label: "Отправить" },
  ],
};

// The fresh frame a confirmed click resolves against: the same element id now
// carries a benign label, so the floor lets the confirmed action through.
const CHAT_AFTER = {
  app: "Telegram",
  window_title: "Аня",
  focused: null,
  elements: [
    { id: "e1", role: "status", label: "Сообщение отправлено" },
    { id: "e2", role: "text", label: "Аня: Хорошо, жду" },
  ],
};

function framesOf(states) {
  return states.map((state, seq) => ({ state, seq, tMs: seq * 400 }));
}

/**
 * Build a loop over scripted frames through the real JEV controller and an
 * injected transport, with a dry-run executor and an audit log in auditDir.
 */
function scriptedLoop({
  frames,
  transport,
  auditDir,
  runId = "run",
  goal = "turn on dark mode",
  clock = createVirtualClock(0),
}) {
  let index = 0;
  const perceive = () => {
    if (index >= frames.length) return null;
    const { state, seq, tMs } = frames[index++];
    if (tMs >= clock.now()) clock.set(tMs);
    return {
      state,
      frame: {
        seq,
        tMs,
        screenshot: { path: `shot-${seq}.png`, sha256: `sha-${seq}` },
      },
    };
  };
  const controller = createJevController({ transport });
  const decide = ({ goal: goalText, state, frame }) =>
    controller({ goal: goalText, state, frameSeq: frame.seq, frame });
  const audit = createAuditLog({ dir: auditDir, runId, clock });
  const executor = createExecutor({
    sender: (intent) => ({
      ok: true,
      dryRun: true,
      effect: "none",
      intentId: intent.id,
    }),
    clock,
    goal,
    safety: compileSafety(defaultConfig().safety),
  });
  const loop = createControllerLoop({
    goal,
    perceive,
    decide,
    executor,
    audit,
    clock,
  });
  return { loop, audit, controller };
}

// ── Controller decision probabilities ───────────────────────────────────────

test("controller decision carries the fixture action probabilities in the Desk shape", () => {
  const trace = readTrace(CLEAN_TRACE);
  const frame0 = trace.events.find((e) => e.type === "frame" && e.seq === 0);
  const controller = createJevController({
    transport: createFixtureTransport(trace),
  });
  const decision = controller({
    goal: trace.events[0].goal,
    state: frame0.state,
    frameSeq: 0,
  });
  assert.equal(decision.outcome, "act");
  assert.equal(decision.action, "click_element");
  const recorded = frame0.jev.answers.action.probabilities;
  const expected = {};
  for (const key of Object.keys(recorded).sort()) {
    expected[key] = recorded[key];
  }
  assert.deepEqual(decision.probabilities, expected);
  assert.deepEqual(
    Object.keys(decision.probabilities),
    Object.keys(decision.probabilities).slice().sort(),
  );
  for (const value of Object.values(decision.probabilities)) {
    assert.equal(typeof value, "number");
    assert.equal(Number.isFinite(value) && value >= 0 && value <= 1, true);
  }
  // The fixture names no provider, so the field stays absent.
  assert.equal("provider" in decision, false);
  assert.equal(decision.model, "jev-latest");
});

test("normalizeProbabilities sorts keys, rounds to four decimals and rejects non-maps", () => {
  assert.deepEqual(normalizeProbabilities({ b: 0.123456, a: 1, c: 0 }), {
    a: 1,
    b: 0.1235,
    c: 0,
  });
  assert.deepEqual(
    Object.keys(normalizeProbabilities({ z: 0.5, a: 0.5, m: 0.5 })),
    ["a", "m", "z"],
  );
  assert.equal(
    normalizeProbabilities({ b: "0.5", c: null, d: Number.NaN }),
    null,
  );
  assert.equal(normalizeProbabilities({}), null);
  assert.equal(normalizeProbabilities(null), null);
  assert.equal(normalizeProbabilities([0.5]), null);
});

// ── Loop audit decision lines ───────────────────────────────────────────────

test("loop audit decision lines carry provider, model and sorted probabilities from a routed decision", async (t) => {
  const runsDir = join(tempDir(t), "runs");
  const plain = recordedAnswer({
    actionProbs: { stop: 0.08, click_element: 0.92 },
  });
  const stopped = recordedAnswer({
    action: "stop",
    actionProbs: { stop: 0.99, click_element: 0.01 },
    target: null,
    goalReached: 0.93,
  });
  const transport = answersByFrame(
    new Map([
      [0, routedResult(plain)],
      [1, routedResult(stopped)],
    ]),
  );
  const { loop, audit } = scriptedLoop({
    frames: framesOf([SETTINGS_STATE, SETTINGS_DONE]),
    transport,
    auditDir: runsDir,
    runId: "run-routed",
  });
  const result = await loop.run();
  assert.equal(result.status, "done");

  const entries = auditLines(audit.path);
  const decisions = entries.filter((e) => e.type === "decision");
  assert.equal(decisions.length, 2);
  for (const entry of decisions) {
    assert.equal(entry.provider, "agent-zero");
    assert.equal(entry.model, "jev-latest");
  }
  assert.deepEqual(decisions[0].probabilities, {
    click_element: 0.92,
    stop: 0.08,
  });
  assert.deepEqual(decisions[1].probabilities, {
    click_element: 0.01,
    stop: 0.99,
  });
  assert.deepEqual(
    Object.keys(decisions[0].probabilities),
    Object.keys(decisions[0].probabilities).slice().sort(),
  );
  // The same loop over the recorded fixture carries the fixture model and the
  // fixture probabilities, and omits the provider the fixture does not name.
  const fixtureRuns = join(tempDir(t), "fixture-runs");
  const trace = readTrace(CLEAN_TRACE);
  const fixtureFrames = trace.events
    .filter((event) => event.type === "frame")
    .sort((a, b) => a.seq - b.seq)
    .map((frame) => ({ state: frame.state, seq: frame.seq, tMs: frame.tMs }));
  const { loop: fixtureLoop, audit: fixtureAudit } = scriptedLoop({
    frames: fixtureFrames,
    transport: createFixtureTransport(trace),
    auditDir: fixtureRuns,
    runId: "run-fixture",
  });
  const fixtureResult = await fixtureLoop.run();
  assert.equal(fixtureResult.status, "done");
  const fixtureEntries = auditLines(fixtureAudit.path);
  const fixtureDecision = fixtureEntries.find((e) => e.type === "decision");
  assert.equal(fixtureDecision.model, "jev-latest");
  assert.equal("provider" in fixtureDecision, false);
  assert.equal(fixtureDecision.probabilities.click_element, 0.82);
});

test("audit decision lines omit unknown provider and model and read a wrapped decide result", async (t) => {
  // Plain decision with no identity: no provider, model or probabilities key.
  const bare = await (async () => {
    const dir = join(tempDir(t), "bare");
    const clock = createVirtualClock(0);
    const audit = createAuditLog({ dir, runId: "run-bare", clock });
    const loop = createControllerLoop({
      goal: "click it",
      perceive: () => ({ state: SETTINGS_STATE, frame: { seq: 0, tMs: 0 } }),
      decide: () => ({
        outcome: "stop",
        action: "stop",
        reason: "owner_stop",
      }),
      executor: createExecutor({
        sender: (intent) => ({
          ok: true,
          dryRun: true,
          effect: "none",
          intentId: intent.id,
        }),
        clock,
        goal: "click it",
      }),
      audit,
      clock,
    });
    await loop.run();
    return auditLines(audit.path);
  })();
  const bareDecision = bare.find((e) => e.type === "decision");
  assert.equal("provider" in bareDecision, false);
  assert.equal("model" in bareDecision, false);
  assert.equal("probabilities" in bareDecision, false);
  assert.equal(JSON.stringify(bareDecision).includes("undefined"), false);

  // A decide result wrapped as { decision, result } names provider and model
  // while the decision itself does not; probabilities arrive unsorted.
  const wrapped = await (async () => {
    const dir = join(tempDir(t), "wrapped");
    const clock = createVirtualClock(0);
    const audit = createAuditLog({ dir, runId: "run-wrapped", clock });
    const loop = createControllerLoop({
      goal: "click it",
      perceive: () => ({ state: SETTINGS_STATE, frame: { seq: 0, tMs: 0 } }),
      decide: () => ({
        decision: {
          outcome: "stop",
          action: "stop",
          reason: "model_choice",
          probabilities: { stop: 0.987654, ask: 0.0123, click: 0 },
        },
        result: { provider: "venice", model: "jev-1-16-0" },
      }),
      executor: createExecutor({
        sender: (intent) => ({
          ok: true,
          dryRun: true,
          effect: "none",
          intentId: intent.id,
        }),
        clock,
        goal: "click it",
      }),
      audit,
      clock,
    });
    await loop.run();
    return auditLines(audit.path);
  })();
  const wrappedDecision = wrapped.find((e) => e.type === "decision");
  assert.equal(wrappedDecision.provider, "venice");
  assert.equal(wrappedDecision.model, "jev-1-16-0");
  assert.deepEqual(wrappedDecision.probabilities, {
    ask: 0.0123,
    click: 0,
    stop: 0.9877,
  });
  assert.deepEqual(Object.keys(wrappedDecision.probabilities), [
    "ask",
    "click",
    "stop",
  ]);
});

test("the same scripted run writes byte-identical results and audit files twice", async (t) => {
  const plain = recordedAnswer();
  const stopped = recordedAnswer({
    action: "stop",
    actionProbs: { stop: 0.99, click_element: 0.01 },
    target: null,
    goalReached: 0.93,
  });
  const runs = [];
  for (const name of ["one", "two"]) {
    const dir = join(tempDir(t, `det-${name}-`), "runs");
    const { loop, audit } = scriptedLoop({
      frames: framesOf([SETTINGS_STATE, SETTINGS_DONE]),
      transport: answersByFrame(
        new Map([
          [0, routedResult(plain)],
          [1, routedResult(stopped)],
        ]),
      ),
      auditDir: dir,
      runId: "run-det",
    });
    const result = await loop.run();
    runs.push({
      json: JSON.stringify(result),
      audit: readFileSync(audit.path, "utf8"),
    });
  }
  assert.equal(runs[0].json, runs[1].json);
  assert.equal(runs[0].audit, runs[1].audit);
  assert.match(
    runs[0].audit,
    /"probabilities":\{"click_element":0\.92,"stop":0\.08\}/,
  );
});

// ── Confirmation turn ───────────────────────────────────────────────────────

test("confirmation question and confirmed acting entry carry the decider identity and probabilities", async (t) => {
  const runsDir = join(tempDir(t), "confirm-runs");
  const asking = routedResult(
    recordedAnswer({
      action: "click_element",
      actionProbs: { click_element: 0.99, key: 0.01 },
      target: "e2",
      targetProbs: { e2: 1, e1: 0 },
      goalReached: 0.03,
    }),
  );
  const stopped = routedResult(
    recordedAnswer({
      action: "stop",
      actionProbs: { stop: 0.97, type_text: 0.02 },
      target: null,
      goalReached: 0.9,
    }),
  );
  const transport = answersByFrame(
    new Map([
      [0, asking],
      [2, stopped],
    ]),
  );
  const { loop, audit } = scriptedLoop({
    frames: framesOf([CHAT_STATE, CHAT_AFTER, SETTINGS_DONE]),
    transport,
    auditDir: runsDir,
    runId: "run-confirm",
    goal: "send the message",
  });
  const first = await loop.step();
  assert.equal(first.status, "awaiting_confirmation");
  assert.ok(first.pending);
  // The public pending keeps its question shape; identity stays internal.
  assert.equal("provider" in first.pending, false);
  assert.equal("model" in first.pending, false);
  assert.equal("probabilities" in first.pending, false);

  let entries = auditLines(audit.path);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].outcome, "confirm");
  assert.equal(entries[0].provider, "agent-zero");
  assert.equal(entries[0].model, "jev-latest");
  assert.deepEqual(entries[0].probabilities, {
    click_element: 0.99,
    key: 0.01,
  });

  assert.equal(loop.confirm(first.pending.confirmId, { ok: true }).ok, true);
  await loop.step();
  entries = auditLines(audit.path);
  const confirmEntry = entries.find((e) => e.type === "confirm");
  assert.equal(confirmEntry.accepted, true);
  assert.equal(confirmEntry.provider, "agent-zero");
  assert.equal(confirmEntry.model, "jev-latest");
  assert.deepEqual(confirmEntry.probabilities, {
    click_element: 0.99,
    key: 0.01,
  });
  assert.ok(entries.some((e) => e.type === "execute"));

  const last = await loop.step();
  assert.equal(last.status, "done");
  const lastDecision = auditLines(audit.path)
    .filter((e) => e.type === "decision")
    .at(-1);
  assert.equal(lastDecision.provider, "agent-zero");
  assert.equal(lastDecision.probabilities.stop, 0.97);
});

// ── Status snapshot over a loop-produced runs dir ───────────────────────────

test("status over loop-produced runs reports sorted unique providers and models", async (t) => {
  const root = tempDir(t);
  const runsDir = join(root, "runs");
  const plain = recordedAnswer();
  const stopped = recordedAnswer({
    action: "stop",
    actionProbs: { stop: 0.99 },
    target: null,
    goalReached: 0.93,
  });
  const runs = [
    {
      runId: "run-agent-zero",
      result: routedResult(plain),
      stop: routedResult(stopped),
    },
    {
      runId: "run-venice",
      result: routedResult(plain, {
        provider: "venice",
        model: "jev-1-16-0",
      }),
      stop: routedResult(stopped, { provider: "venice", model: "jev-1-16-0" }),
    },
  ];
  for (const run of runs) {
    const { loop } = scriptedLoop({
      frames: framesOf([SETTINGS_STATE, SETTINGS_DONE]),
      transport: answersByFrame(
        new Map([
          [0, run.result],
          [1, run.stop],
        ]),
      ),
      auditDir: runsDir,
      runId: run.runId,
    });
    const result = await loop.run();
    assert.equal(result.status, "done");
  }
  const snapshot = buildControllerStatus({
    env: { HOME: root, BRAID_HOME: root, PATH: "" },
    runsDir,
    now: 12345,
    zshenvText: "",
    swiftcPathEnv: "",
    ocrCacheRoot: join(root, "cache"),
  });
  assert.equal(snapshot.runs.count, 2);
  assert.equal(snapshot.runs.malformed, 0);
  assert.deepEqual(snapshot.runs.providers, ["agent-zero", "venice"]);
  assert.deepEqual(snapshot.runs.models, ["jev-1-16-0", "jev-latest"]);
  assert.equal(snapshot.runs.decisions, 4);
});

// ── Planted tamper ──────────────────────────────────────────────────────────

function loadMutatedLoop(t, source) {
  const dir = tempDir(t, "jev-audit-details-tamper-");
  const remapped = source.replace(
    /from\s+"\.\/([^"]+)"/g,
    (_, rel) => `from "${pathToFileURL(join(MODULE_DIR, rel)).href}"`,
  );
  const target = join(dir, "loop-mutant.mjs");
  writeFileSync(target, remapped);
  return import(pathToFileURL(target).href);
}

function routedAuditPredicate(result, entries) {
  const decisions = entries.filter((e) => e.type === "decision");
  return (
    result.status === "done" &&
    decisions.length === 2 &&
    decisions.every(
      (e) => e.provider === "agent-zero" && e.model === "jev-latest",
    ) &&
    decisions[0].probabilities !== undefined &&
    decisions[0].probabilities.click_element === 0.92 &&
    decisions[0].probabilities.stop === 0.08 &&
    Object.keys(decisions[0].probabilities).join(",") ===
      "click_element,stop" &&
    decisions[1].probabilities !== undefined &&
    decisions[1].probabilities.stop === 0.99
  );
}

async function runRoutedWith(createLoop, dir, name) {
  const controllerCreate = createLoop;
  const plain = recordedAnswer();
  const stopped = recordedAnswer({
    action: "stop",
    actionProbs: { stop: 0.99, click_element: 0.01 },
    target: null,
    goalReached: 0.93,
  });
  const clock = createVirtualClock(0);
  const frames = framesOf([SETTINGS_STATE, SETTINGS_DONE]);
  let index = 0;
  const perceive = () => {
    if (index >= frames.length) return null;
    const { state, seq, tMs } = frames[index++];
    if (tMs >= clock.now()) clock.set(tMs);
    return { state, frame: { seq, tMs } };
  };
  const controller = createJevController({
    transport: answersByFrame(
      new Map([
        [0, routedResult(plain)],
        [1, routedResult(stopped)],
      ]),
    ),
  });
  const audit = createAuditLog({
    dir: join(dir, name),
    runId: "run-tamper",
    clock,
  });
  const loop = controllerCreate({
    goal: "turn on dark mode",
    perceive,
    decide: ({ goal, state, frame }) =>
      controller({ goal, state, frameSeq: frame.seq, frame }),
    executor: createExecutor({
      sender: (intent) => ({
        ok: true,
        dryRun: true,
        effect: "none",
        intentId: intent.id,
      }),
      clock,
      goal: "turn on dark mode",
      safety: compileSafety(defaultConfig().safety),
    }),
    audit,
    clock,
  });
  const result = await loop.run();
  return { result, entries: auditLines(audit.path) };
}

test("tamper controls: dropping the provider/model write or the probabilities write reddens the routed audit check", async (t) => {
  const source = readFileSync(join(MODULE_DIR, "loop.mjs"), "utf8");
  const root = tempDir(t, "jev-audit-tamper-runs-");

  // Unmutated baseline passes first.
  const baseline = await loadMutatedLoop(t, source);
  const baseRun = await runRoutedWith(
    baseline.createControllerLoop,
    root,
    "baseline",
  );
  assert.equal(routedAuditPredicate(baseRun.result, baseRun.entries), true);

  // Mutant 1: the provider and model writes are dropped from the decision
  // audit entry; probabilities still land, the identity does not.
  const identityWrites = `    if (provider !== null) entry.provider = provider;\n    if (model !== null) entry.model = model;`;
  assert.ok(
    source.includes(identityWrites),
    "the identity write text must exist",
  );
  const noIdentity = await loadMutatedLoop(
    t,
    source.replace(identityWrites, ""),
  );
  const identityRun = await runRoutedWith(
    noIdentity.createControllerLoop,
    root,
    "no-identity",
  );
  const identityDecision = identityRun.entries.find(
    (e) => e.type === "decision",
  );
  assert.equal(identityDecision.provider, undefined);
  assert.equal(identityDecision.model, undefined);
  assert.ok(identityDecision.probabilities);
  assert.equal(
    routedAuditPredicate(identityRun.result, identityRun.entries),
    false,
  );

  // Mutant 2: the probabilities write is dropped; identity still lands.
  const probabilityWrite = `    if (probabilities) entry.probabilities = probabilities;`;
  assert.ok(
    source.includes(probabilityWrite),
    "the probabilities write text must exist",
  );
  const noProbabilities = await loadMutatedLoop(
    t,
    source.replace(probabilityWrite, ""),
  );
  const probabilityRun = await runRoutedWith(
    noProbabilities.createControllerLoop,
    root,
    "no-probabilities",
  );
  const probabilityDecision = probabilityRun.entries.find(
    (e) => e.type === "decision",
  );
  assert.equal(probabilityDecision.provider, "agent-zero");
  assert.equal(probabilityDecision.probabilities, undefined);
  assert.equal(
    routedAuditPredicate(probabilityRun.result, probabilityRun.entries),
    false,
  );
});
