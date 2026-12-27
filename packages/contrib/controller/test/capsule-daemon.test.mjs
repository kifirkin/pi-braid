// Capsule daemon wiring: config gating, bridge lifecycle, getState clock and
// reducer integration, shared command routing and safe shutdown. Every test
// injects a fake capsule bridge factory so no Swift binary or window starts.
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { computeCapsuleState } from "../capsule/reducer.mjs";
import { readAnswer, readPending, writePending } from "../confirm-channel.mjs";
import { defaultConfig } from "../config.mjs";
import { createControllerDaemon } from "../daemon.mjs";

function tempDir(t, prefix = "jev-capsule-daemon-") {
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

function capsuleConfig(overrides = {}) {
  return {
    ...defaultConfig().capsule,
    enabled: true,
    ...overrides,
  };
}

function validConfirmId(hex = "aaaaaaaaaaaaaaaa") {
  return `confirm-${hex}`;
}

function writePendingQuestion(stateDir, overrides = {}, now = Date.now()) {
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

function makeFakeHandle(goal, ctx, { autoSettleAbort = true } = {}) {
  const baseStatus = {
    status: "running",
    reason: null,
    paused: false,
    pauseReason: null,
    userTakeover: false,
    steps: 0,
    lastAction: null,
    pending: null,
    question: null,
  };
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
    setStatus(patch) {
      Object.assign(baseStatus, patch);
    },
    steer(text) {
      calls.steer.push(text);
      return { ok: true, text };
    },
    pause() {
      baseStatus.paused = true;
      calls.pause++;
    },
    resume() {
      baseStatus.paused = false;
      calls.resume++;
    },
    abort(reason) {
      calls.abort.push(reason);
      baseStatus.status = "stopped_by_owner";
      baseStatus.reason = reason;
      if (autoSettleAbort) {
        queueMicrotask(() =>
          settleResolve({ status: "stopped_by_owner", reason }),
        );
      }
      return { ok: true, status: "stopped_by_owner", reason };
    },
    status() {
      return { ...baseStatus };
    },
    finish(result = { status: "done", reason: "done" }) {
      settleResolve(result);
    },
  };
}

function makeFakeRunner(options = {}) {
  const starts = [];
  const handles = [];
  return {
    starts,
    handles,
    async start(goal, ctx) {
      starts.push({ goal, ctx });
      const handle = makeFakeHandle(goal, ctx, options);
      handles.push(handle);
      return handle;
    },
  };
}

function makeFakeCapsuleFactory({
  ready = Promise.resolve({ ok: true, pid: 12345 }),
  throwOnCreate = false,
} = {}) {
  const calls = [];
  const handles = [];
  const factory = async (opts) => {
    if (throwOnCreate) throw new Error("capsule factory failed");
    const pushed = [];
    const handle = {
      opts,
      started: true,
      enabled: true,
      ready,
      pushed,
      stopCalls: 0,
      pushSnapshot(snapshot) {
        pushed.push(snapshot);
        return snapshot;
      },
      async stop() {
        handle.stopCalls++;
        return { stopped: true };
      },
      status: () => ({ running: true }),
      onStop: null,
    };
    calls.push(opts);
    handles.push(handle);
    return handle;
  };
  return { factory, calls, handles };
}

function makeFakeVoiceDriverFactory() {
  const created = [];
  const factory = (opts) => {
    const shutdownReasons = [];
    let resolveDone;
    const done = new Promise((resolveDoneP) => {
      resolveDone = resolveDoneP;
    });
    const state = {
      running: true,
      listening: true,
      pid: 6161,
      startedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      lastAsk: { text: "open settings", at: "2026-01-01T00:00:00.000Z" },
      lastReply: null,
      activeSession: null,
      pendingConfirmId: null,
    };
    const driver = {
      opts,
      shutdownReasons,
      status: () => ({ ...state }),
      done,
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

async function waitFor(predicate, what, timeoutMs = 1500) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  throw new Error(`waitFor timed out: ${what}`);
}

test("capsule stays off by default and the bridge factory is never called", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const { factory, calls } = makeFakeCapsuleFactory();
  const daemon = createControllerDaemon({
    config: testConfig(stateDir),
    env: baseEnv(root),
    stateDir,
    sessionRunner: makeFakeRunner(),
    capsuleBridgeFactory: factory,
    confirmWatcher: false,
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });
  assert.equal(calls.length, 0);
  assert.equal(daemon.started, true);
});

test("capsule enabled starts the bridge once with config options and pushes an initial snapshot", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const { factory, calls, handles } = makeFakeCapsuleFactory();
  const daemon = createControllerDaemon({
    config: testConfig(stateDir, {
      capsule: capsuleConfig({
        pollMs: 900,
        theme: "dark",
        maxWidth: 520,
        bubbleTtlMs: 7000,
      }),
    }),
    env: baseEnv(root),
    stateDir,
    sessionRunner: makeFakeRunner(),
    capsuleBridgeFactory: factory,
    confirmWatcher: false,
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });
  assert.equal(calls.length, 1);
  const opts = calls[0];
  assert.equal(opts.enabled, true);
  assert.equal(opts.pollMs, 900);
  assert.equal(opts.theme, "dark");
  assert.equal(opts.position, "top-center");
  assert.equal(opts.maxWidth, 520);
  assert.equal(opts.bubbleTtlMs, 7000);
  assert.equal(typeof opts.getState, "function");
  assert.equal(typeof opts.onCommand, "function");
  assert.equal(typeof opts.logger, "function");
  assert.ok(handles[0].pushed.length >= 1, "initial snapshot pushed");
  const initial = handles[0].pushed[0];
  assert.equal(typeof initial.nowMs, "number");
  assert.ok(Number.isFinite(initial.nowMs));
});

test("getState nowMs drives confirm TTL seconds and stale lastRun bubble expiry", async (t) => {
  let nowValue = 1700000000000;
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const runner = makeFakeRunner();
  const { factory, handles } = makeFakeCapsuleFactory();
  const daemon = createControllerDaemon({
    config: testConfig(stateDir, { capsule: capsuleConfig() }),
    env: baseEnv(root),
    stateDir,
    sessionRunner: runner,
    capsuleBridgeFactory: factory,
    confirmWatcher: false,
    now: () => nowValue,
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });
  const opts = handles[0].opts;

  const pending = writePendingQuestion(
    stateDir,
    {
      confirmId: validConfirmId("cccccccccccccccc"),
      expiresAt: nowValue + 50000,
    },
    nowValue,
  );
  const state = await opts.getState();
  assert.equal(state.nowMs, nowValue);
  const confirmView = computeCapsuleState(state);
  assert.equal(confirmView.state, "confirm");
  assert.equal(confirmView.confirmId, pending.confirmId);
  assert.equal(confirmView.sublabel, "Expires 50s");

  const started = await daemon.submitGoal({
    text: "compute the answer",
    mode: "new",
    source: "desk",
  });
  assert.equal(started.status, 200);
  runner.handles[0].finish({
    status: "done",
    reason: "stop",
    answer: "Result is 437000",
  });
  await waitFor(
    () => daemon.snapshot().lastRun?.answer === "Result is 437000",
    "lastRun answer propagated",
  );
  assert.equal(daemon.snapshot().lastRun.settledAt, nowValue);
  // Answer the pending confirm so the bubble surface is visible.
  await daemon.answerConfirm({
    decision: "allow",
    confirmId: pending.confirmId,
  });
  assert.equal(daemon.snapshot().pendingConfirm, null);

  const fresh = computeCapsuleState(await opts.getState());
  assert.equal(fresh.state, "ready");
  assert.ok(fresh.bubble, "bubble visible right after settle");
  assert.equal(fresh.bubble.tone, "ok");
  assert.equal(fresh.bubble.text, "Result is 437000");

  nowValue += 5000;
  const within = computeCapsuleState(await opts.getState());
  assert.ok(within.bubble, "bubble still visible inside ttl");

  nowValue += 2000;
  const stale = computeCapsuleState(await opts.getState());
  assert.equal(stale.bubble, null, "bubble expires after bubbleTtlMs");
});

test("activeRunSnapshot carries pauseReason and userTakeover into the capsule takeover state", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const runner = makeFakeRunner();
  const { factory, handles } = makeFakeCapsuleFactory();
  const daemon = createControllerDaemon({
    config: testConfig(stateDir, { capsule: capsuleConfig() }),
    env: baseEnv(root),
    stateDir,
    sessionRunner: runner,
    capsuleBridgeFactory: factory,
    confirmWatcher: false,
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });
  const opts = handles[0].opts;
  const started = await daemon.submitGoal({
    text: "open settings",
    mode: "new",
    source: "desk",
  });
  assert.equal(started.status, 200);
  runner.handles[0].setStatus({
    status: "paused",
    paused: true,
    pauseReason: "user_takeover",
    userTakeover: true,
  });
  const snap = daemon.snapshot();
  assert.equal(snap.activeRun.pauseReason, "user_takeover");
  assert.equal(snap.activeRun.userTakeover, true);
  const view = computeCapsuleState(await opts.getState());
  assert.equal(view.state, "takeover");
  assert.ok(view.activeButtons.includes("resume"));
});

test("capsule commands route through the shared confirm mailbox, goal control, voice and open desk", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const runner = makeFakeRunner();
  const { factory, handles } = makeFakeCapsuleFactory();
  const { factory: voiceFactory, created: voiceDrivers } =
    makeFakeVoiceDriverFactory();
  const openDeskCalls = [];
  const daemon = createControllerDaemon({
    config: testConfig(stateDir, { capsule: capsuleConfig() }),
    env: baseEnv(root),
    stateDir,
    sessionRunner: runner,
    capsuleBridgeFactory: factory,
    voiceDriverFactory: voiceFactory,
    voiceOwnerCheck: () => ({ busy: false, pids: [] }),
    openDeskImpl: (url) => {
      openDeskCalls.push(url);
      return { ok: true };
    },
    confirmWatcher: false,
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });
  const onCommand = handles[0].opts.onCommand;
  assert.equal(openDeskCalls.length, 0, "open_desk is never called on start");

  // allow with the real pending confirmId resolves the mailbox.
  const pending = writePendingQuestion(stateDir, {
    confirmId: validConfirmId("dddddddddddddddd"),
  });
  const allowed = await onCommand("allow", { confirmId: pending.confirmId });
  assert.equal(allowed.ok, true);
  assert.equal(daemon.snapshot().pendingConfirm, null);
  const answer = readAnswer(stateDir);
  assert.equal(answer.ok, true);
  assert.equal(answer.confirmId, pending.confirmId);
  assert.equal(runner.starts.length, 0);

  // allow with a wrong confirmId is refused and leaves the pending question.
  const pendingTwo = writePendingQuestion(stateDir, {
    confirmId: validConfirmId("eeeeeeeeeeeeeeee"),
  });
  const refused = await onCommand("allow", {
    confirmId: validConfirmId("ffffffffffffffff"),
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "confirmation_mismatch");
  assert.equal(readPending(stateDir)?.confirmId, pendingTwo.confirmId);
  await daemon.answerConfirm({
    decision: "deny",
    confirmId: pendingTwo.confirmId,
  });

  // stop_action and resume route through the supervisor into the active handle.
  const started = await daemon.submitGoal({
    text: "open settings",
    mode: "new",
    source: "desk",
  });
  assert.equal(started.status, 200);
  const handle = runner.handles[0];
  const resumed = await onCommand("resume", {});
  assert.equal(resumed.ok, true);
  assert.ok(handle.calls.resume >= 1, "resume reaches the active handle");
  const stopped = await onCommand("stop_action", {});
  assert.equal(stopped.ok, true);
  assert.deepEqual(handle.calls.abort, ["owner_stop"]);
  await waitFor(() => daemon.snapshot().activeRun === null, "run settled");

  // toggle_voice starts the injected voice driver and emits voice.state.
  const toggled = await onCommand("toggle_voice", {});
  assert.equal(toggled.ok, true);
  assert.equal(voiceDrivers.length, 1);
  assert.equal(daemon.snapshot().voice.managedByDaemon, true);
  const voiceEvent = [...daemon.events.ring]
    .reverse()
    .find((event) => event.type === "voice.state");
  assert.equal(voiceEvent.payload.reason, "toggle_voice");

  // open_desk uses the injected opener with the loopback daemon URL.
  const opened = await onCommand("open_desk", {});
  assert.equal(opened.ok, true);
  assert.deepEqual(openDeskCalls, [`http://127.0.0.1:${daemon.port}/`]);

  const unknown = await onCommand("bogus", {});
  assert.deepEqual(unknown, { ok: false, reason: "unknown_command" });
});

test("toggle_voice surfaces the realtime spend gate refusal through the capsule command", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const { factory, handles } = makeFakeCapsuleFactory();
  const daemon = createControllerDaemon({
    config: testConfig(stateDir, { capsule: capsuleConfig() }),
    env: baseEnv(root),
    stateDir,
    sessionRunner: makeFakeRunner(),
    capsuleBridgeFactory: factory,
    voiceOwnerCheck: () => ({ busy: false, pids: [] }),
    voiceDriverFactory: () => {
      const err = new Error(
        "Fish API key has no spend cap (spend_limit_usd is null).",
      );
      err.code = "realtime_spend_gate_refused";
      err.gateReason = "spend_cap_unset";
      throw err;
    },
    confirmWatcher: false,
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });
  const result = await handles[0].opts.onCommand("toggle_voice", {});
  assert.equal(result.ok, false);
  assert.equal(result.reason, "spend_cap_unset");
  assert.match(result.message, /spend cap/);
  assert.equal(daemon.snapshot().voice.managedByDaemon, false);
});

test("daemon stop stops the capsule early, exactly once, and twice is idempotent", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const sequence = [];
  const runner = makeFakeRunner();
  const daemon = createControllerDaemon({
    config: testConfig(stateDir, { capsule: capsuleConfig() }),
    env: baseEnv(root),
    stateDir,
    sessionRunner: runner,
    capsuleBridgeFactory: async (opts) => ({
      started: true,
      enabled: true,
      ready: Promise.resolve({ ok: true }),
      pushSnapshot: () => ({}),
      async stop() {
        sequence.push("capsule-stop");
        return { stopped: true };
      },
      opts,
    }),
    voiceDriverFactory: (opts) => ({
      opts,
      done: new Promise(() => {}),
      status: () => ({ running: true, listening: true }),
      async shutdown() {
        sequence.push("voice-shutdown-start");
        await new Promise((resolveWait) => setTimeout(resolveWait, 150));
        sequence.push("voice-shutdown-end");
        return { ok: true };
      },
    }),
    voiceOwnerCheck: () => ({ busy: false, pids: [] }),
    confirmWatcher: false,
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });
  assert.equal((await daemon.voiceStart({})).status, 200);
  const first = daemon.stop();
  const second = daemon.stop();
  await Promise.all([first, second]);
  assert.equal(sequence[0], "capsule-stop");
  assert.equal(sequence.filter((step) => step === "capsule-stop").length, 1);
  assert.equal(sequence.includes("voice-shutdown-start"), true);
});

test("capsule ready rejection and factory failure leave daemon serving snapshot", async (t) => {
  const rejections = [];
  const listener = (err) => rejections.push(err);
  process.on("unhandledRejection", listener);
  t.after(() => process.off("unhandledRejection", listener));

  const root = tempDir(t);
  const stateDir = join(root, "state");
  const logs = [];
  const { factory } = makeFakeCapsuleFactory({
    ready: Promise.reject(new Error("swiftc missing")),
  });
  const daemon = createControllerDaemon({
    config: testConfig(stateDir, { capsule: capsuleConfig() }),
    env: baseEnv(root),
    stateDir,
    sessionRunner: makeFakeRunner(),
    capsuleBridgeFactory: factory,
    log: (kind, data) => logs.push({ kind, data }),
    confirmWatcher: false,
  });
  const started = await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });
  await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  assert.ok(started.port > 0);
  const token = readFileSync(join(stateDir, "daemon.token"), "utf8").trim();
  const response = await fetch(`http://127.0.0.1:${daemon.port}/v1/snapshot`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 200);
  assert.equal(rejections.length, 0);
  assert.ok(
    logs.some(
      (entry) =>
        entry.kind === "capsule" &&
        entry.data?.kind === "capsule_ready_failed" &&
        /swiftc missing/.test(entry.data.error),
    ),
    "ready rejection logged",
  );

  const rootTwo = tempDir(t);
  const stateDirTwo = join(rootTwo, "state");
  const logsTwo = [];
  const second = createControllerDaemon({
    config: testConfig(stateDirTwo, { capsule: capsuleConfig() }),
    env: baseEnv(rootTwo),
    stateDir: stateDirTwo,
    sessionRunner: makeFakeRunner(),
    capsuleBridgeFactory: makeFakeCapsuleFactory({
      throwOnCreate: true,
    }).factory,
    log: (kind, data) => logsTwo.push({ kind, data }),
    confirmWatcher: false,
  });
  const startedTwo = await second.start();
  t.after(async () => {
    await second.stop();
  });
  assert.ok(startedTwo.port > 0);
  assert.ok(
    logsTwo.some(
      (entry) =>
        entry.kind === "capsule" &&
        entry.data?.kind === "capsule_ready_failed" &&
        /factory failed/.test(entry.data.error),
    ),
    "factory failure logged",
  );
  const responseTwo = await fetch(
    `http://127.0.0.1:${second.port}/v1/snapshot`,
    {
      headers: {
        Authorization: `Bearer ${readFileSync(
          join(stateDirTwo, "daemon.token"),
          "utf8",
        ).trim()}`,
      },
    },
  );
  assert.equal(responseTwo.status, 200);
});
