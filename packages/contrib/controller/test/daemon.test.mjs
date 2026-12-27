import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultConfig } from "../config.mjs";
import {
  MAX_GOAL_QUEUE,
  createControllerDaemon,
  readDaemonLock,
  scanVoiceOwnerPids,
} from "../daemon.mjs";
import { clearAnswer, readPending, writePending } from "../confirm-channel.mjs";
import { STATUS_FILE, writeControllerStatusFile } from "../status.mjs";
import { writeVoiceStatus } from "../voice.mjs";

function tempDir(t, prefix = "jev-daemon-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseEnv(root) {
  return { HOME: root, BRAID_HOME: root, PATH: "" };
}

function testConfig(stateDir, overrides = {}) {
  const config = defaultConfig();
  config.confirm.stateDir = stateDir;
  config.executor.auditDir = join(stateDir, "runs");
  config.daemon = {
    enabled: true,
    host: "127.0.0.1",
    port: 0,
    tokenFile: null,
  };
  config.events = { ...config.events, heartbeatMs: 5000 };
  return { ...config, ...overrides };
}

function makeFakeHandle(goal, ctx, { autoSettleAbort = true } = {}) {
  let currentStatus = "running";
  let paused = false;
  let steps = 0;
  let settleResolve;
  const settled = new Promise((resolveSettled) => {
    settleResolve = resolveSettled;
  });
  const calls = { steer: [], pause: 0, resume: 0, abort: [] };
  return {
    runId: ctx?.runId ?? null,
    goal,
    auditPath: join(ctx?.runsDir ?? "", `${ctx?.runId ?? "run"}.jsonl`),
    calls,
    settled,
    steer(text) {
      calls.steer.push(text);
      return { ok: true, text };
    },
    pause() {
      paused = true;
      calls.pause++;
    },
    resume() {
      paused = false;
      calls.resume++;
    },
    abort(reason) {
      calls.abort.push(reason);
      currentStatus = "stopped_by_owner";
      if (autoSettleAbort) {
        queueMicrotask(() =>
          settleResolve({ status: "stopped_by_owner", reason }),
        );
      }
      return { ok: true, status: "stopped_by_owner", reason };
    },
    status() {
      return {
        status: currentStatus,
        reason: currentStatus === "stopped_by_owner" ? "owner_stop" : null,
        paused,
        steps,
        lastAction: steps > 0 ? "click_element e1" : null,
        pending: null,
        question: null,
      };
    },
    finish(result = { status: "done", reason: "done" }) {
      currentStatus = result.status ?? "done";
      settleResolve(result);
    },
    setStatus(value) {
      currentStatus = value;
    },
    setSteps(value) {
      steps = value;
    },
  };
}

function makeFakeRunner(options = {}) {
  const starts = [];
  const handles = [];
  let nextError = null;
  return {
    starts,
    handles,
    setNextError(err) {
      nextError = err;
    },
    async start(goal, ctx) {
      starts.push({ goal, ctx });
      if (nextError) {
        const err = nextError;
        nextError = null;
        throw err;
      }
      const handle = makeFakeHandle(goal, ctx, options);
      handles.push(handle);
      return handle;
    },
  };
}

async function waitFor(predicate, { timeoutMs = 1500, intervalMs = 10 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolveWait) => setTimeout(resolveWait, intervalMs));
  }
  throw new Error("waitFor timed out");
}

function eventTypes(daemon) {
  return daemon.events.ring.map((event) => event.type);
}

function validConfirmId(hex = "aaaaaaaaaaaaaaaa") {
  return `confirm-${hex}`;
}

function writePendingQuestion(stateDir, overrides = {}) {
  const now = Date.now();
  const pending = {
    confirmId: validConfirmId(),
    runId: "run-pending",
    goal: "send a message",
    proposed: { action: "click_element", target: "e1" },
    label: "Send",
    frameSeq: 1,
    askedAt: now,
    expiresAt: now + 60000,
    ...overrides,
  };
  writePending(stateDir, pending);
  return pending;
}

test("daemon start writes lock, token and status files and a second daemon refuses already_running", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const env = baseEnv(root);
  const config = testConfig(stateDir);
  const runner = makeFakeRunner();
  const daemon = createControllerDaemon({
    config,
    env,
    stateDir,
    sessionRunner: runner,
    now: () => 1234,
  });
  const started = await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });

  assert.equal(started.pid, process.pid);
  assert.ok(started.port > 0);
  assert.equal(daemon.port, started.port);
  const lock = readDaemonLock(stateDir);
  assert.deepEqual(lock, {
    pid: process.pid,
    port: started.port,
    startedAt: 1234,
  });
  assert.equal(statSync(join(stateDir, "daemon.lock")).mode & 0o777, 0o600);
  assert.equal(statSync(join(stateDir, "daemon.token")).mode & 0o777, 0o600);
  assert.match(
    readFileSync(join(stateDir, "daemon.token"), "utf8").trim(),
    /^[0-9a-f]{64}$/,
  );
  assert.equal(statSync(stateDir).mode & 0o777, 0o700);

  const statusFile = join(stateDir, STATUS_FILE);
  assert.equal(existsSync(statusFile), true);
  assert.equal(statSync(statusFile).mode & 0o777, 0o600);
  const status = JSON.parse(readFileSync(statusFile, "utf8"));
  assert.equal(status.daemon.pid, process.pid);
  assert.equal(status.daemon.port, started.port);
  assert.equal(status.daemon.clients, 0);
  assert.equal(status.daemon.queueDepth, 0);
  assert.equal(status.daemon.activeRunId, null);
  assert.ok(status.controller);
  assert.ok(status.runs);
  assert.ok(status.confirm);

  const secondRunner = makeFakeRunner();
  const second = createControllerDaemon({
    config,
    env,
    stateDir,
    sessionRunner: secondRunner,
  });
  await assert.rejects(
    () => second.start(),
    (err) => {
      assert.equal(err.reason, "already_running");
      assert.equal(err.pid, process.pid);
      return true;
    },
  );
  assert.equal(secondRunner.starts.length, 0);
  assert.equal(readDaemonLock(stateDir).pid, process.pid);

  await daemon.stop();
  assert.equal(existsSync(join(stateDir, "daemon.lock")), false);
  assert.equal(daemon.started, false);
  const types = eventTypes(daemon);
  assert.ok(types.includes("daemon.started"));
  assert.ok(types.includes("daemon.stopping"));
});

test("stale dead-pid lock is cleaned, but a dead pid with a live port refuses port_busy", async (t) => {
  const root = tempDir(t);
  const env = baseEnv(root);
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(stateDir, "daemon.lock"),
    JSON.stringify({ pid: 999999, port: 0, startedAt: 1 }),
  );
  const config = testConfig(stateDir);
  const runner = makeFakeRunner();
  const daemon = createControllerDaemon({
    config,
    env,
    stateDir,
    sessionRunner: runner,
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });
  assert.equal(readDaemonLock(stateDir).pid, process.pid);
  await daemon.stop();

  const portServer = createServer();
  await new Promise((resolveListen) =>
    portServer.listen(0, "127.0.0.1", resolveListen),
  );
  t.after(() => new Promise((resolveClose) => portServer.close(resolveClose)));
  const busyPort = portServer.address().port;
  writeFileSync(
    join(stateDir, "daemon.lock"),
    JSON.stringify({ pid: 999999, port: busyPort, startedAt: 1 }),
  );
  const blocked = createControllerDaemon({
    config,
    env,
    stateDir,
    sessionRunner: makeFakeRunner(),
  });
  await assert.rejects(
    () => blocked.start(),
    (err) => {
      assert.equal(err.reason, "port_busy");
      assert.equal(err.port, busyPort);
      return true;
    },
  );
  assert.equal(
    JSON.parse(readFileSync(join(stateDir, "daemon.lock"), "utf8")).pid,
    999999,
  );
});

test("startup marks a previously running or awaiting run interrupted and expires a stale pending confirm", async (t) => {
  for (const priorStatus of ["running", "awaiting_confirmation"]) {
    const root = tempDir(t);
    const env = baseEnv(root);
    const stateDir = join(root, "state");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(stateDir, "daemon-state.json"),
      JSON.stringify({
        activeRun: {
          runId: "run-prior",
          goal: "delete the file",
          status: priorStatus,
          startedAt: 1,
        },
        updatedAt: 2,
      }),
    );
    const pending = writePendingQuestion(stateDir, {
      confirmId: validConfirmId("bbbbbbbbbbbbbbbb"),
    });
    const runner = makeFakeRunner();
    const daemon = createControllerDaemon({
      config: testConfig(stateDir),
      env,
      stateDir,
      sessionRunner: runner,
    });
    await daemon.start();
    t.after(async () => {
      await daemon.stop();
    });

    const events = daemon.events.ring;
    const interrupted = events.find(
      (event) => event.type === "run.interrupted",
    );
    assert.ok(interrupted, `run.interrupted emitted for ${priorStatus}`);
    assert.equal(interrupted.runId, "run-prior");
    assert.equal(interrupted.payload.runId, "run-prior");
    assert.equal(interrupted.payload.goal, "delete the file");
    assert.equal(interrupted.payload.previousStatus, priorStatus);
    assert.equal(interrupted.payload.reason, "daemon_restart");

    const expired = events.find((event) => event.type === "confirm.expired");
    assert.ok(expired, "confirm.expired emitted on restart");
    assert.equal(expired.payload.confirmId, pending.confirmId);
    assert.equal(expired.payload.reason, "daemon_restart");

    assert.equal(
      events.some((event) => event.type === "run.started"),
      false,
    );
    assert.equal(runner.starts.length, 0, "interrupted run is never replayed");
    assert.equal(readPending(stateDir), null);
    assert.equal(clearAnswer(stateDir), true);

    const state = JSON.parse(
      readFileSync(join(stateDir, "daemon-state.json"), "utf8"),
    );
    assert.equal(state.activeRun, null);
    const snapshot = daemon.snapshot();
    assert.equal(snapshot.activeRun, null);
    assert.equal(snapshot.pendingConfirm, null);
    const answered = await daemon.answerConfirm({
      confirmId: pending.confirmId,
      decision: "allow",
    });
    assert.equal(answered.status, 409);
    assert.equal(answered.body.reason, "no_pending_confirmation");
  }
});

test("goals queue FIFO behind one active run and never start two concurrently", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const env = baseEnv(root);
  const runner = makeFakeRunner();
  const daemon = createControllerDaemon({
    config: testConfig(stateDir),
    env,
    stateDir,
    sessionRunner: runner,
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });

  const first = await daemon.submitGoal({ text: "goal one", source: "cli" });
  assert.equal(first.status, 200);
  assert.equal(first.body.accepted, true);
  assert.equal(first.body.queued, false);
  assert.equal(runner.starts.length, 1);

  const queuedOne = await daemon.submitGoal({
    text: "goal two",
    source: "desk",
  });
  assert.equal(queuedOne.status, 202);
  assert.deepEqual(queuedOne.body, {
    accepted: true,
    queued: true,
    position: 1,
    runId: null,
  });
  const queuedTwo = await daemon.submitGoal({
    text: "goal three",
    source: "voice",
  });
  assert.equal(queuedTwo.body.position, 2);
  assert.equal(
    runner.starts.length,
    1,
    "queued goal does not start while one runs",
  );

  let snapshot = daemon.snapshot();
  assert.equal(snapshot.activeRun.runId, first.body.runId);
  assert.equal(snapshot.activeRun.goal, "goal one");
  assert.deepEqual(
    snapshot.queue.map((item) => [item.position, item.goal]),
    [
      [1, "goal two"],
      [2, "goal three"],
    ],
  );

  runner.handles[0].setSteps(2);
  snapshot = daemon.snapshot();
  assert.equal(snapshot.activeRun.steps, 2);
  assert.equal(snapshot.activeRun.lastAction, "click_element e1");

  runner.handles[0].finish({ status: "done", reason: "goal_reached" });
  await waitFor(() => runner.starts.length === 2);
  assert.equal(runner.starts[1].goal, "goal two");
  assert.equal(runner.starts[1].ctx.source, "desk");
  const settledIndex = daemon.events.ring.findIndex(
    (event) =>
      event.type === "run.settled" && event.payload.runId === first.body.runId,
  );
  const nextStartedIndex = daemon.events.ring.findIndex(
    (event) =>
      event.type === "run.started" && event.payload.goal === "goal two",
  );
  assert.ok(settledIndex >= 0);
  assert.ok(
    nextStartedIndex > settledIndex,
    "next queued run starts after the settle event",
  );

  snapshot = daemon.snapshot();
  assert.equal(snapshot.activeRun.goal, "goal two");
  assert.deepEqual(
    snapshot.queue.map((item) => item.goal),
    ["goal three"],
  );

  runner.handles[1].finish({ status: "done" });
  await waitFor(() => runner.starts.length === 3);
  assert.equal(runner.starts[2].goal, "goal three");
  runner.handles[2].finish({ status: "done" });
  await waitFor(() => daemon.snapshot().activeRun === null);
  assert.equal(daemon.snapshot().queue.length, 0);
});

test("goal validation, queue cap and directive modes report structured refusals", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const env = baseEnv(root);
  const runner = makeFakeRunner();
  const daemon = createControllerDaemon({
    config: testConfig(stateDir),
    env,
    stateDir,
    sessionRunner: runner,
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });

  assert.equal(
    (await daemon.submitGoal({ mode: "turbo", text: "x" })).status,
    400,
  );
  assert.equal(
    (await daemon.submitGoal({ mode: "new", text: "  " })).status,
    400,
  );
  assert.equal(
    (await daemon.submitGoal({ mode: "steer", text: "" })).status,
    400,
  );
  for (const mode of ["steer", "pause", "resume", "stop"]) {
    const result = await daemon.submitGoal({ mode, text: "note" });
    assert.equal(result.status, 409);
    assert.equal(result.body.reason, "no_active_run");
  }

  const started = await daemon.submitGoal({
    text: "active goal",
    source: "test",
  });
  assert.equal(started.status, 200);
  const handle = runner.handles[0];

  assert.equal(
    (await daemon.submitGoal({ mode: "steer", text: "turn left" })).status,
    200,
  );
  assert.deepEqual(handle.calls.steer, ["turn left"]);
  assert.equal(
    (await daemon.submitGoal({ mode: "pause", text: "" })).status,
    200,
  );
  assert.equal(handle.calls.pause, 1);
  assert.equal(
    (await daemon.submitGoal({ mode: "resume", text: "" })).status,
    200,
  );
  assert.equal(handle.calls.resume, 1);

  for (let i = 0; i < MAX_GOAL_QUEUE; i++) {
    const result = await daemon.submitGoal({
      text: `queued ${i}`,
      source: "test",
    });
    assert.equal(result.status, 202);
    assert.equal(result.body.position, i + 1);
  }
  const full = await daemon.submitGoal({ text: "overflow", source: "test" });
  assert.equal(full.status, 409);
  assert.equal(full.body.reason, "queue_full");
  assert.equal(daemon.snapshot().queue.length, MAX_GOAL_QUEUE);

  const stopped = await daemon.submitGoal({ mode: "stop", text: "" });
  assert.equal(stopped.status, 200);
  assert.deepEqual(handle.calls.abort, ["owner_stop"]);
  assert.ok(eventTypes(daemon).includes("run.stopped"));
  assert.ok(eventTypes(daemon).includes("run.paused"));
  assert.ok(eventTypes(daemon).includes("run.resumed"));
  await waitFor(() =>
    daemon.events.ring.some(
      (event) =>
        event.type === "run.settled" &&
        event.payload.runId === started.body.runId,
    ),
  );
  const settled = daemon.events.ring.find(
    (event) =>
      event.type === "run.settled" &&
      event.payload.runId === started.body.runId,
  );
  assert.ok(settled);
  assert.equal(settled.payload.status, "stopped_by_owner");
  await waitFor(() => daemon.snapshot().activeRun?.goal === "queued 0");
});

test("a runner start refusal returns 409 and leaves no active run", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const env = baseEnv(root);
  const runner = makeFakeRunner();
  const refusal = new Error("live disabled");
  refusal.reason = "live_disabled";
  runner.setNextError(refusal);
  const daemon = createControllerDaemon({
    config: testConfig(stateDir),
    env,
    stateDir,
    sessionRunner: runner,
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });
  const result = await daemon.submitGoal({
    text: "do something",
    source: "cli",
  });
  assert.equal(result.status, 409);
  assert.equal(result.body.accepted, false);
  assert.equal(result.body.reason, "live_disabled");
  assert.equal(daemon.snapshot().activeRun, null);
  assert.equal(eventTypes(daemon).includes("run.started"), false);
});

test("confirmation mailbox events cover requested, allowed, denied and expired questions", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const env = baseEnv(root);
  const runner = makeFakeRunner();
  const daemon = createControllerDaemon({
    config: testConfig(stateDir),
    env,
    stateDir,
    sessionRunner: runner,
    confirmWatcher: false,
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });

  const pending = writePendingQuestion(stateDir);
  daemon.checkConfirmMailbox();
  let requested = daemon.events.ring.find(
    (event) => event.type === "confirm.requested",
  );
  assert.ok(requested);
  assert.equal(requested.payload.confirmId, pending.confirmId);
  assert.equal(requested.payload.proposed.action, "click_element");
  daemon.checkConfirmMailbox();
  assert.equal(
    daemon.events.ring.filter((event) => event.type === "confirm.requested")
      .length,
    1,
    "the same pending id is announced once",
  );
  assert.equal(daemon.snapshot().pendingConfirm.confirmId, pending.confirmId);

  const invalid = await daemon.answerConfirm({
    confirmId: pending.confirmId,
    decision: "maybe",
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.reason, "invalid_decision");
  const mismatch = await daemon.answerConfirm({
    confirmId: validConfirmId("ffffffffffffffff"),
    decision: "allow",
  });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.body.reason, "confirmation_mismatch");

  const allowed = await daemon.answerConfirm({
    confirmId: pending.confirmId,
    decision: "allow",
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.body.ok, true);
  const resolved = daemon.events.ring.filter(
    (event) => event.type === "confirm.resolved",
  );
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].payload.confirmId, pending.confirmId);
  assert.equal(resolved[0].payload.ok, true);
  assert.equal(daemon.snapshot().pendingConfirm, null);

  const again = await daemon.answerConfirm({
    confirmId: pending.confirmId,
    decision: "allow",
  });
  assert.equal(again.status, 409);
  assert.equal(again.body.reason, "already_answered");

  // Deny a fresh question (new id because the mailbox still carries the first answer).
  clearAnswer(stateDir);
  const pendingTwo = writePendingQuestion(stateDir, {
    confirmId: validConfirmId("cccccccccccccccc"),
  });
  daemon.checkConfirmMailbox();
  const denied = await daemon.answerConfirm({ decision: "deny" });
  assert.equal(denied.status, 200);
  assert.equal(denied.body.decision, "deny");
  const resolvedEvents = daemon.events.ring.filter(
    (event) => event.type === "confirm.resolved",
  );
  assert.equal(resolvedEvents.length, 2);
  assert.equal(resolvedEvents[1].payload.ok, false);
  assert.equal(resolvedEvents[1].payload.confirmId, pendingTwo.confirmId);

  // Expiry: a pending question past its TTL is cleared and emits confirm.expired.
  clearAnswer(stateDir);
  const expiredQuestion = writePendingQuestion(stateDir, {
    confirmId: validConfirmId("dddddddddddddddd"),
    askedAt: Date.now() - 10000,
    expiresAt: Date.now() - 1000,
  });
  daemon.checkConfirmMailbox();
  const expired = daemon.events.ring.find(
    (event) => event.type === "confirm.expired",
  );
  assert.ok(expired);
  assert.equal(expired.payload.confirmId, expiredQuestion.confirmId);
  assert.equal(expired.payload.reason, "expired");
  assert.equal(readPending(stateDir), null);

  writePendingQuestion(stateDir, {
    confirmId: validConfirmId("eeeeeeeeeeeeeeee"),
    askedAt: Date.now() - 10000,
    expiresAt: Date.now() - 1000,
  });
  const refused = await daemon.answerConfirm({
    confirmId: validConfirmId("eeeeeeeeeeeeeeee"),
    decision: "allow",
  });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.reason, "confirmation_expired");
  assert.equal(readPending(stateDir), null);
});

test("snapshot reads voice-status read-only and never reports a stale file as active", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const env = baseEnv(root);
  const daemon = createControllerDaemon({
    config: testConfig(stateDir),
    env,
    stateDir,
    sessionRunner: makeFakeRunner(),
    confirmWatcher: false,
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });
  const idle = daemon.snapshot().voice;
  assert.equal(idle.running, false);
  assert.equal(idle.listening, false);
  assert.equal(idle.managedByDaemon, false);

  writeVoiceStatus(stateDir, {
    running: true,
    listening: true,
    pid: 4242,
    startedAt: 1000,
    updatedAt: 2000,
    lastAsk: { text: "open settings", at: 1500 },
    lastReply: { text: "Opening settings.", at: 1600 },
    activeSession: { goal: "open settings", steps: 2, startedAt: 1200 },
    pendingConfirmId: null,
  });
  const before = readFileSync(join(stateDir, "voice-status.json"), "utf8");
  const voice = daemon.snapshot().voice;
  assert.equal(voice.managedByDaemon, false);
  assert.equal(voice.running, false);
  assert.equal(voice.listening, false);
  assert.equal(voice.pid, 4242);
  assert.equal(voice.lastReply.text, "Opening settings.");
  assert.equal(
    readFileSync(join(stateDir, "voice-status.json"), "utf8"),
    before,
  );

  writeFileSync(join(stateDir, "voice-status.json"), "{not valid json");
  const malformed = daemon.snapshot().voice;
  assert.equal(malformed.running, false);
  assert.equal(malformed.listening, false);
  assert.equal(malformed.managedByDaemon, false);
});

function makeFakeVoiceDriverFactory() {
  const created = [];
  const factory = (opts) => {
    const state = {
      running: true,
      listening: true,
      pid: 5151,
      startedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      lastAsk: { text: "open settings", at: "2026-01-01T00:00:00.000Z" },
      lastReply: { text: "Opening settings.", at: "2026-01-01T00:00:00.000Z" },
      activeSession: null,
      pendingConfirmId: null,
    };
    const shutdownReasons = [];
    let resolveDone;
    const done = new Promise((resolveDoneP) => {
      resolveDone = resolveDoneP;
    });
    const driver = {
      opts,
      shutdownReasons,
      status: () => ({ ...state }),
      done,
      child: { pid: 5151 },
      async shutdown(reason) {
        shutdownReasons.push(reason);
        state.running = false;
        state.listening = false;
        resolveDone({ ok: true, reason });
        return { ok: true, reason };
      },
    };
    created.push(driver);
    return driver;
  };
  return { factory, created };
}

test("voice starts lazily through the API, honors the owner lock and stops cleanly", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const env = baseEnv(root);
  const runner = makeFakeRunner();
  const { factory, created } = makeFakeVoiceDriverFactory();
  let ownerBusy = true;
  const ownerChecks = [];
  const daemon = createControllerDaemon({
    config: testConfig(stateDir),
    env,
    stateDir,
    sessionRunner: runner,
    voiceDriverFactory: factory,
    voiceOwnerCheck: (ctx) => {
      ownerChecks.push(ctx);
      return ownerBusy
        ? { busy: true, pids: [777, 778] }
        : { busy: false, pids: [] };
    },
    confirmWatcher: false,
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });

  // Booting the daemon never spawns voice and never starts the mic.
  assert.equal(created.length, 0);
  assert.equal(daemon.snapshot().voice.managedByDaemon, false);

  const busy = await daemon.voiceStart({});
  assert.equal(busy.status, 409);
  assert.equal(busy.body.ok, false);
  assert.equal(busy.body.reason, "voice_owner_busy");
  assert.deepEqual(busy.body.pids, [777, 778]);
  assert.equal(created.length, 0);
  assert.equal(ownerChecks.length, 1);

  ownerBusy = false;
  const started = await daemon.voiceStart({});
  assert.equal(started.status, 200);
  assert.equal(started.body.ok, true);
  assert.equal(created.length, 1);
  assert.equal(started.body.voice.managedByDaemon, true);
  assert.equal(started.body.voice.running, true);
  assert.equal(started.body.voice.listening, true);
  assert.equal(started.body.voice.lastAsk.text, "open settings");
  const driver = created[0];
  assert.equal(driver.opts.stateDir, stateDir);
  assert.equal(driver.opts.runsDir, join(stateDir, "runs"));
  assert.equal(driver.opts.voiceDir, join(root, "voice"));
  assert.equal(typeof driver.opts.sessionRunner, "function");
  assert.equal(typeof driver.opts.chatAnswer, "function");

  const again = await daemon.voiceStart({});
  assert.equal(again.status, 200);
  assert.equal(again.body.alreadyRunning, true);
  assert.equal(created.length, 1);

  const voiceEvent = daemon.events.ring.find(
    (event) => event.type === "voice.state" && event.payload.managedByDaemon,
  );
  assert.ok(voiceEvent, "voice.state emitted on start");
  assert.equal(voiceEvent.payload.running, true);

  const stopped = await daemon.voiceStop();
  assert.equal(stopped.status, 200);
  assert.equal(stopped.body.ok, true);
  assert.deepEqual(driver.shutdownReasons, ["voice_stop"]);
  assert.equal(stopped.body.voice.managedByDaemon, false);
  assert.equal(stopped.body.voice.running, false);
  assert.equal(stopped.body.voice.listening, false);
  const stopEvent = [...daemon.events.ring]
    .reverse()
    .find((event) => event.type === "voice.state");
  assert.ok(stopEvent);
  assert.equal(stopEvent.payload.managedByDaemon, false);
  assert.equal(stopEvent.payload.reason, "voice_stop");

  const stopAgain = await daemon.voiceStop();
  assert.equal(stopAgain.status, 200);
  assert.equal(stopAgain.body.alreadyStopped, true);
});

test("voice start reports safe preflight errors and voice sessions use the shared supervisor", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const env = baseEnv(root);
  const runner = makeFakeRunner();
  const daemon = createControllerDaemon({
    config: testConfig(stateDir),
    env,
    stateDir,
    sessionRunner: runner,
    voiceOwnerCheck: () => ({ busy: false, pids: [] }),
    voiceDriverFactory: () => {
      const err = new Error(
        "FISH_API_KEY not found in the environment or ~/.zshenv",
      );
      err.code = "missing_fish_api_key";
      throw err;
    },
    confirmWatcher: false,
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });

  const refused = await daemon.voiceStart({});
  assert.equal(refused.status, 400);
  assert.equal(refused.body.ok, false);
  assert.equal(refused.body.reason, "missing_fish_api_key");
  assert.match(refused.body.error, /FISH_API_KEY not found/);
  assert.equal(refused.body.error.includes("FISH_API_KEY="), false);
  assert.equal(daemon.snapshot().voice.managedByDaemon, false);

  // Voice sessions run through the same supervisor active slot as Desk goals.
  const created = [];
  const daemonTwo = createControllerDaemon({
    config: testConfig(join(root, "state-two")),
    env,
    stateDir: join(root, "state-two"),
    sessionRunner: runner,
    voiceOwnerCheck: () => ({ busy: false, pids: [] }),
    voiceDriverFactory: (opts) => {
      const driver = {
        opts,
        done: new Promise(() => {}),
        status: () => ({ running: true, listening: true }),
        shutdown: async () => ({ ok: true }),
      };
      created.push(driver);
      return driver;
    },
    confirmWatcher: false,
  });
  await daemonTwo.start();
  t.after(async () => {
    await daemonTwo.stop();
  });
  const started = await daemonTwo.voiceStart({});
  assert.equal(started.status, 200);
  const driver = created[0];
  const handle = await driver.opts.sessionRunner({
    goal: "open email and read the latest message",
    kind: "computer",
  });
  assert.equal(runner.starts.length, 1);
  assert.equal(runner.starts[0].goal, "open email and read the latest message");
  assert.equal(runner.starts[0].ctx.source, "voice");
  assert.equal(handle, runner.handles[0]);
  const active = daemonTwo.snapshot().activeRun;
  assert.equal(active.goal, "open email and read the latest message");
  await assert.rejects(
    () => driver.opts.sessionRunner({ goal: "second voice goal" }),
    (err) => {
      assert.equal(err.reason, "run_already_active");
      return true;
    },
  );
  assert.equal(runner.starts.length, 1);
});

test("voice start surfaces a realtime spend gate refusal as 403 without a driver", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const env = baseEnv(root);
  const daemon = createControllerDaemon({
    config: testConfig(stateDir),
    env,
    stateDir,
    sessionRunner: makeFakeRunner(),
    confirmWatcher: false,
    voiceOwnerCheck: () => ({ busy: false, pids: [] }),
    voiceDriverFactory: () => {
      const err = new Error(
        "Fish API key has no spend cap (spend_limit_usd is null).",
      );
      err.code = "realtime_spend_gate_refused";
      err.gateReason = "spend_cap_unset";
      throw err;
    },
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });

  const refused = await daemon.voiceStart({});
  assert.equal(refused.status, 403);
  assert.equal(refused.body.ok, false);
  assert.equal(refused.body.reason, "spend_cap_unset");
  assert.match(refused.body.error, /spend_limit_usd is null/);
  assert.equal(refused.body.voice.managedByDaemon, false);
  assert.equal(daemon.snapshot().voice.running, false);
  const event = [...daemon.events.ring]
    .reverse()
    .find((entry) => entry.type === "voice.state");
  assert.equal(event.payload.reason, "realtime_spend_gate_refused");
});

test("voice.state repeats while a driver is active and daemon stop shuts voice down", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const env = baseEnv(root);
  const { factory, created } = makeFakeVoiceDriverFactory();
  const daemon = createControllerDaemon({
    config: testConfig(stateDir),
    env,
    stateDir,
    sessionRunner: makeFakeRunner(),
    voiceDriverFactory: factory,
    voiceOwnerCheck: () => ({ busy: false, pids: [] }),
    voiceStateEventMs: 20,
    confirmWatcher: false,
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });
  const started = await daemon.voiceStart({});
  assert.equal(started.status, 200);
  await waitFor(
    () =>
      daemon.events.ring.filter((event) => event.type === "voice.state")
        .length >= 2,
  );
  await daemon.stop();
  assert.deepEqual(created[0].shutdownReasons, ["daemon_stopping"]);
  assert.equal(daemon.snapshot().voice.managedByDaemon, false);
});

test("lastRun is exposed in snapshots and survives daemon state persistence", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const env = baseEnv(root);
  const runner = makeFakeRunner();
  const daemon = createControllerDaemon({
    config: testConfig(stateDir),
    env,
    stateDir,
    sessionRunner: runner,
    confirmWatcher: false,
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });
  assert.equal("lastRun" in daemon.snapshot(), true);
  assert.equal(daemon.snapshot().lastRun, null);

  const seeded = {
    runId: "run-prior",
    goal: "open settings",
    source: "desk",
    startedAt: 100,
    settledAt: 200,
    status: "needs_owner",
    reason: "low_action_confidence",
    steps: 3,
    lastAction: "click_element e1",
    question: "Which window did you mean?",
    auditPath: join(stateDir, "runs", "run-prior.jsonl"),
  };
  await daemon.stop();
  writeFileSync(
    join(stateDir, "daemon-state.json"),
    JSON.stringify({ activeRun: null, lastRun: seeded, updatedAt: 300 }),
  );
  const reopened = createControllerDaemon({
    config: testConfig(stateDir),
    env,
    stateDir,
    sessionRunner: makeFakeRunner(),
    confirmWatcher: false,
  });
  await reopened.start();
  t.after(async () => {
    await reopened.stop();
  });
  assert.deepEqual(reopened.snapshot().lastRun, seeded);
  const persisted = JSON.parse(
    readFileSync(join(stateDir, "daemon-state.json"), "utf8"),
  );
  assert.deepEqual(persisted.lastRun, seeded);
  await reopened.stop();
});

test("status writer preserves the controller snapshot keys and sets 0600 atomically", (t) => {
  const dir = tempDir(t);
  const file = writeControllerStatusFile(dir, {
    generatedAt: 1,
    controller: {},
    runs: {},
    helpers: {},
  });
  assert.equal(file, join(dir, STATUS_FILE));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    generatedAt: 1,
    controller: {},
    runs: {},
    helpers: {},
  });
});

test("daemon snapshot carries chat and daemon.chat records messages, goals and confirmations", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const env = baseEnv(root);
  const runner = makeFakeRunner();
  const chatRequests = [];
  const daemon = createControllerDaemon({
    config: testConfig(stateDir),
    env,
    stateDir,
    sessionRunner: runner,
    chatAnswer: async (request) => {
      chatRequests.push(request);
      return { ok: true, text: `reply: ${request.text}` };
    },
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });

  const empty = daemon.snapshot();
  assert.deepEqual(empty.chat, {
    messages: [],
    activeSession: { activeRun: null, queue: [] },
  });

  const reply = await daemon.chat({ text: "привет", mode: "chat" });
  assert.equal(reply.ok, true);
  assert.equal(reply.kind, "reply");
  assert.equal(reply.text, "reply: привет");
  assert.equal(chatRequests.length, 1);
  assert.deepEqual(chatRequests[0].history, []);
  assert.deepEqual(chatRequests[0].goalStatus, {
    activeRun: null,
    queue: [],
    lastRun: null,
  });

  const goal = await daemon.chat({ text: "открой калькулятор", mode: "auto" });
  assert.equal(goal.ok, true);
  assert.equal(goal.kind, "goal");
  assert.match(goal.text, /Запускаю: открой калькулятор/);
  assert.equal(runner.starts.length, 1);
  assert.equal(runner.starts[0].goal, "открой калькулятор");
  assert.equal(runner.starts[0].ctx.source, "chat");

  const withRun = daemon.snapshot();
  assert.equal(withRun.chat.messages.length, 4);
  assert.equal(
    withRun.chat.activeSession.activeRun.runId,
    runner.handles[0].runId,
  );
  assert.equal(withRun.chat.activeSession.activeRun.goal, "открой калькулятор");

  const chatEvents = daemon.events.ring.filter(
    (event) => event.type === "chat.message",
  );
  assert.equal(chatEvents.length, 4);
  assert.deepEqual(
    chatEvents.map((event) => event.payload.role),
    ["user", "assistant", "user", "assistant"],
  );
  assert.equal(chatEvents[0].payload.id, "m1");
  assert.equal(chatEvents[0].payload.text, "привет");

  const pending = writePendingQuestion(stateDir);
  daemon.checkConfirmMailbox();
  assert.ok(eventTypes(daemon).includes("confirm.requested"));
  const confirmed = await daemon.chat({ text: "да", mode: "auto" });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.kind, "confirm");
  assert.equal(confirmed.confirmId, pending.confirmId);
  assert.ok(eventTypes(daemon).includes("confirm.resolved"));
  assert.equal(daemon.snapshot().pendingConfirm, null);
});

test("daemon.chat reports a goal refusal honestly and emits no run.started", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const env = baseEnv(root);
  const runner = makeFakeRunner();
  const refusal = new Error("live desktop control is disabled");
  refusal.reason = "live_disabled";
  runner.setNextError(refusal);
  const daemon = createControllerDaemon({
    config: testConfig(stateDir),
    env,
    stateDir,
    sessionRunner: runner,
    chatAnswer: async () => ({ ok: true, text: "unused" }),
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });

  const result = await daemon.chat({ text: "open settings", mode: "new" });
  assert.equal(result.ok, false);
  assert.equal(result.kind, "goal");
  assert.match(result.text, /Live desktop control is disabled/);
  assert.equal(eventTypes(daemon).includes("run.started"), false);
  assert.equal(daemon.snapshot().activeRun, null);
  const chat = daemon.snapshot().chat;
  assert.equal(chat.messages.length, 2);
  assert.equal(chat.messages[1].role, "assistant");
});

test("scanVoiceOwnerPids reads ps output and excludes its own pid, child pid and the scan itself", () => {
  const psImpl = () => ({
    stdout: [
      "  101 node /opt/voice/fish-realtime-voice.mjs",
      "  102 node /opt/voice/local-voice-client.mjs",
      "  200 node cli.mjs",
      "  300 ps -axo pid=,args=",
      "  301 sh -c pgrep -fl 'fish-realtime-voice.mjs|local-voice-client.mjs'",
      "  302 /bin/zsh -c echo local-voice-client.mjs",
      "  303 grep -rn local-voice-client.mjs packages",
      "  304 node -e console.log('local-voice-client.mjs')",
      "  305 python3 -c import local-voice-client.mjs",
      "  58442 node fish-realtime-voice.mjs daemon-own",
      "  999 node /opt/voice/fish-realtime-voice.mjs child",
      "garbage line",
    ].join("\n"),
  });
  assert.deepEqual(scanVoiceOwnerPids({ psImpl, pid: 58442, childPid: 999 }), {
    busy: true,
    pids: [101, 102],
  });
  assert.deepEqual(
    scanVoiceOwnerPids({
      psImpl: () => ({
        stdout:
          "  58442 node fish-realtime-voice.mjs\n  999 node local-voice-client.mjs",
      }),
      pid: 58442,
      childPid: 999,
    }),
    { busy: false, pids: [] },
  );
  assert.deepEqual(
    scanVoiceOwnerPids({
      psImpl: () => {
        throw new Error("ps unavailable");
      },
    }),
    { busy: false, pids: [] },
  );
});
