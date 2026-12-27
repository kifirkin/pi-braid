// Live-session safety wiring: default string helper resolution, read-only
// cursor reader resolution, double-Esc monitor wrapping and the createLiveSession
// wiring. Every test injects fake factories so no Swift helper, network request
// or desktop input is ever started.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { defaultConfig } from "../config.mjs";
import {
  resolveLiveCursorPosition,
  resolveLiveStringHelper,
  withEscStopMonitor,
} from "../live-safety.mjs";
import { createLiveSession } from "../voice.mjs";

function tempDir(t, prefix = "jev-live-safety-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("resolveLiveStringHelper prefers an explicit helper and honors disabled", () => {
  const explicit = { typedText: async () => "x" };
  assert.equal(
    resolveLiveStringHelper({
      config: { stringHelper: { enabled: true } },
      stringHelper: explicit,
    }),
    explicit,
  );
  let called = 0;
  const built = resolveLiveStringHelper({
    config: defaultConfig(),
    create: (options) => {
      called += 1;
      return { options };
    },
  });
  assert.equal(called, 1);
  assert.equal(built.options.enabled, undefined);
  assert.equal(built.options.model, "deepseek-v4-1-flash-1214");
  assert.deepEqual(built.options.fallbackModels, ["mistral-5-flash"]);

  const disabled = resolveLiveStringHelper({
    config: { stringHelper: { enabled: false } },
    create: () => {
      called += 1;
      return {};
    },
  });
  assert.equal(disabled, null);
  assert.equal(called, 1);

  const failed = resolveLiveStringHelper({
    config: defaultConfig(),
    create: () => {
      throw new Error("no factory");
    },
  });
  assert.equal(failed, null);
});

test("resolveLiveCursorPosition prefers explicit readers and degrades to null", () => {
  const explicit = async () => ({ x: 1, y: 2 });
  assert.equal(
    resolveLiveCursorPosition({
      config: defaultConfig(),
      cursorPosition: explicit,
    }),
    explicit,
  );
  assert.equal(
    resolveLiveCursorPosition({
      config: { live: { userTakeover: false } },
      create: () => async () => null,
    }),
    null,
  );
  assert.equal(
    resolveLiveCursorPosition({
      config: defaultConfig(),
      enabled: false,
      create: () => async () => null,
    }),
    null,
  );
  const reader = async () => ({ x: 0, y: 0 });
  assert.equal(
    resolveLiveCursorPosition({
      config: defaultConfig(),
      create: () => reader,
    }),
    reader,
  );
  assert.equal(
    resolveLiveCursorPosition({
      config: defaultConfig(),
      create: () => {
        throw new Error("no swiftc");
      },
    }),
    null,
  );
  assert.equal(
    resolveLiveCursorPosition({
      config: defaultConfig(),
      create: () => "not a function",
    }),
    null,
  );
});

test("withEscStopMonitor starts before run, stops on normal settle and aborts once on trigger", async () => {
  const calls = [];
  let onTrigger = null;
  const loop = {
    run: async () => {
      calls.push("run");
      return { status: "done" };
    },
    abort: (reason) => {
      calls.push(`abort:${reason}`);
      return { ok: true };
    },
  };
  const result = await withEscStopMonitor(loop, {
    config: defaultConfig(),
    monitorFactory: ({ onTrigger: trigger }) => {
      onTrigger = trigger;
      calls.push("monitor:start");
      return {
        ready: Promise.resolve(),
        stop: () => calls.push("monitor:stop"),
      };
    },
  });
  assert.deepEqual(result, { status: "done" });
  assert.deepEqual(calls, ["monitor:start", "run", "monitor:stop"]);
  onTrigger();
  onTrigger();
  assert.deepEqual(calls, [
    "monitor:start",
    "run",
    "monitor:stop",
    "abort:user_esc_stop",
  ]);
});

test("withEscStopMonitor stops the monitor when loop.run throws", async () => {
  const calls = [];
  const loop = {
    run: async () => {
      throw new Error("loop boom");
    },
    abort: () => {
      calls.push("abort");
    },
  };
  await assert.rejects(
    () =>
      withEscStopMonitor(loop, {
        config: defaultConfig(),
        monitorFactory: () => ({
          ready: Promise.resolve(),
          stop: () => calls.push("monitor:stop"),
        }),
      }),
    /loop boom/,
  );
  assert.deepEqual(calls, ["monitor:stop"]);
});

test("withEscStopMonitor swallows monitor ready rejection and monitor factory failure", async () => {
  const rejections = [];
  const listener = (err) => rejections.push(err);
  process.on("unhandledRejection", listener);
  try {
    const loop = {
      run: async () => ({ status: "done" }),
      abort: () => ({ ok: true }),
    };
    const logs = [];
    const result = await withEscStopMonitor(loop, {
      config: defaultConfig(),
      log: (entry) => logs.push(entry),
      monitorFactory: () => ({
        ready: Promise.reject(new Error("swiftc missing")),
        stop: () => {},
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(result, { status: "done" });
    assert.equal(rejections.length, 0);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].type, "esc_monitor_unavailable");
    assert.match(
      String(logs[0].error?.message ?? logs[0].error),
      /swiftc missing/,
    );

    const failedLogs = [];
    const afterFactoryError = await withEscStopMonitor(loop, {
      config: defaultConfig(),
      log: (entry) => failedLogs.push(entry),
      monitorFactory: () => {
        throw new Error("cannot compile");
      },
    });
    assert.deepEqual(afterFactoryError, { status: "done" });
    assert.equal(failedLogs[0].type, "esc_monitor_unavailable");
  } finally {
    process.off("unhandledRejection", listener);
  }
});

test("withEscStopMonitor does nothing when disabled or live.escStop is false", async () => {
  let factoryCalls = 0;
  const loop = {
    run: async () => ({ status: "done" }),
    abort: () => ({ ok: true }),
  };
  const factory = () => {
    factoryCalls += 1;
    return { ready: Promise.resolve(), stop: () => {} };
  };
  assert.deepEqual(
    await withEscStopMonitor(loop, {
      config: defaultConfig(),
      enabled: false,
      monitorFactory: factory,
    }),
    { status: "done" },
  );
  assert.deepEqual(
    await withEscStopMonitor(loop, {
      config: { live: { escStop: false } },
      monitorFactory: factory,
    }),
    { status: "done" },
  );
  assert.equal(factoryCalls, 0);
});

test("createLiveSession starts and stops the injected Esc monitor around settle", async (t) => {
  const dir = tempDir(t);
  const events = [];
  let stopped = 0;
  const session = createLiveSession({
    goal: "check the screen",
    config: defaultConfig(),
    stateDir: join(dir, "state"),
    runsDir: join(dir, "runs"),
    perceive: async () => ({
      state: {
        app: "Demo",
        window_title: "Window",
        focused: null,
        elements: [{ id: "e1", role: "button", label: "Ok" }],
      },
      frame: { seq: 0 },
    }),
    decide: () => ({ outcome: "stop", action: "stop", reason: "goal_reached" }),
    sender: async () => ({ ok: true }),
    pollMs: 5,
    escMonitorFactory: ({ onTrigger }) => {
      events.push("start");
      assert.equal(typeof onTrigger, "function");
      return {
        ready: Promise.resolve(),
        stop: () => {
          stopped += 1;
          events.push("stop");
        },
      };
    },
  });
  const result = await session.settled;
  assert.equal(result.status, "done");
  assert.equal(stopped, 1);
  assert.deepEqual(events, ["start", "stop"]);
});

test("withEscStopMonitor warns once when the monitor reports accessibility untrusted", async () => {
  const loop = {
    run: async () => ({ status: "done" }),
    abort: () => ({ ok: true }),
  };
  const logs = [];
  const warnings = [];
  const result = await withEscStopMonitor(loop, {
    config: defaultConfig(),
    log: (entry) => logs.push(entry),
    onWarning: (entry) => warnings.push(entry),
    monitorFactory: () => ({
      ready: Promise.resolve({ watching: true, accessibilityTrusted: false }),
      stop: () => {},
    }),
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(result, { status: "done" });
  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0], {
    type: "esc_monitor_unavailable",
    reason: "accessibility_not_trusted",
  });
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0], logs[0]);
});

test("withEscStopMonitor stays quiet when accessibility is trusted or absent", async () => {
  const loop = {
    run: async () => ({ status: "done" }),
    abort: () => ({ ok: true }),
  };
  for (const info of [
    {},
    { watching: true },
    { watching: true, accessibilityTrusted: true },
  ]) {
    const logs = [];
    const warnings = [];
    const result = await withEscStopMonitor(loop, {
      config: defaultConfig(),
      log: (entry) => logs.push(entry),
      onWarning: (entry) => warnings.push(entry),
      monitorFactory: () => ({
        ready: Promise.resolve(info),
        stop: () => {},
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(result, { status: "done" });
    assert.equal(logs.length, 0, `no log for ${JSON.stringify(info)}`);
    assert.equal(warnings.length, 0, `no warning for ${JSON.stringify(info)}`);
  }
});

test("withEscStopMonitor contains a throwing onWarning and reads readyInfo fallback", async () => {
  const loop = {
    run: async () => ({ status: "done" }),
    abort: () => ({ ok: true }),
  };
  const logs = [];
  const result = await withEscStopMonitor(loop, {
    config: defaultConfig(),
    log: (entry) => logs.push(entry),
    onWarning: () => {
      throw new Error("consumer boom");
    },
    monitorFactory: () => ({
      ready: Promise.resolve(null),
      readyInfo: { watching: true, accessibilityTrusted: false },
      stop: () => {},
    }),
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(result, { status: "done" });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].reason, "accessibility_not_trusted");
});

test("createLiveSession logs the accessibility esc warning through the session log", async (t) => {
  const dir = tempDir(t);
  const logs = [];
  const session = createLiveSession({
    goal: "check the screen",
    config: defaultConfig(),
    stateDir: join(dir, "state"),
    runsDir: join(dir, "runs"),
    perceive: async () => ({
      state: {
        app: "Demo",
        window_title: "Window",
        focused: null,
        elements: [{ id: "e1", role: "button", label: "Ok" }],
      },
      frame: { seq: 0 },
    }),
    decide: () => ({ outcome: "stop", action: "stop", reason: "goal_reached" }),
    sender: async () => ({ ok: true }),
    pollMs: 5,
    log: (kind, data) => logs.push({ kind, data }),
    escMonitorFactory: () => ({
      ready: Promise.resolve({
        ok: true,
        watching: true,
        accessibilityTrusted: false,
      }),
      stop: () => {},
    }),
  });
  const result = await session.settled;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(result.status, "done");
  const warnings = logs.filter(
    (entry) => entry.kind === "esc_monitor_unavailable",
  );
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].data.reason, "accessibility_not_trusted");
});
