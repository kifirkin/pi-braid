/**
 * Fixture: subagent background tasks survive `/reload`.
 *
 * Exercises the extension entry with real OS child processes spawned through
 * the runner, simulating pi's reload lifecycle: session_shutdown with reason
 * "reload", new extension factory, then session_start on the new handle.
 *
 * Run: node test/runtime/core/test-subagent-reload-survival.mjs (built first)
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = join(HERE, "..", "..", "..", "dist");
const { default: subagentExtension } = await import(
  join(DIST, "extensions", "core", "subagent", "index.js")
);

const ENV_KEYS = [
  "BRAID_SUBAGENT_PI_BIN",
  "FAKE_PI_PID_FILE",
  "FAKE_PI_SLEEP_MS",
  "FAKE_PI_OUTPUT",
];

const FAKE_PI_SOURCE = `#!/usr/bin/env node
const fs = require("node:fs");
const pidFile = process.env.FAKE_PI_PID_FILE;
if (pidFile) fs.writeFileSync(pidFile, String(process.pid));
const sleepMs = Number(process.env.FAKE_PI_SLEEP_MS || "300");
const output = process.env.FAKE_PI_OUTPUT || "FAKE_CHILD_OK";
setTimeout(() => {
  process.stdout.write(
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: output }],
        usage: { input: 5, output: 2, cost: { total: 0.0001 } },
      },
    }) + "\\n",
  );
  process.exit(0);
}, sleepMs);
`;

function makePiHarness(label) {
  const handlers = new Map();
  const tools = new Map();
  const sends = [];
  const api = {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event) ?? [];
        const index = current.indexOf(handler);
        if (index !== -1) current.splice(index, 1);
      };
    },
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    sendMessage(params, options) {
      sends.push({ label, params, options });
    },
    appendEntry() {},
  };
  return {
    label,
    api,
    sends,
    tools,
    emit(event, payload, ctx) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(payload, ctx);
    },
  };
}

function makeToolContext(cwd) {
  return { cwd, sessionManager: { getSessionId: () => "subagent-reload-fixture" } };
}

async function waitFor(predicate, label = "condition", timeoutMs = 6000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killChild(pid) {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // process group already gone
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // child already exited
  }
}

async function waitForPidFile(pidFile) {
  await waitFor(() => {
    if (!existsSync(pidFile)) return false;
    const raw = readFileSync(pidFile, "utf8").trim();
    return raw.length > 0 && Number.isInteger(Number(raw));
  }, `pid file ${pidFile}`);
  return Number(readFileSync(pidFile, "utf8").trim());
}

function setupFixture({ sleepMs, output }) {
  const dir = mkdtempSync(join(tmpdir(), "subagent-reload-"));
  const scriptPath = join(dir, "fake-pi.cjs");
  writeFileSync(scriptPath, FAKE_PI_SOURCE);
  chmodSync(scriptPath, 0o755);
  const pidFile = join(dir, "child.pid");
  const saved = new Map();
  for (const key of ENV_KEYS) saved.set(key, process.env[key]);
  process.env.BRAID_SUBAGENT_PI_BIN = scriptPath;
  process.env.FAKE_PI_PID_FILE = pidFile;
  process.env.FAKE_PI_SLEEP_MS = String(sleepMs);
  process.env.FAKE_PI_OUTPUT = output;
  return {
    dir,
    pidFile,
    restore() {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function shutdownQuietly(pi, ctx) {
  pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
}

async function startBackground(pi, dir) {
  const tool = pi.tools.get("subagent");
  const result = await tool.execute(
    "start-bg",
    { task: "fake child task", background: true, full_extensions: true, cwd: dir },
    undefined,
    undefined,
    makeToolContext(dir),
  );
  assert.equal(result.isError, false);
  return JSON.parse(result.content[0].text).taskId;
}

async function queryTask(pi, dir, taskId, waitMs, callId = "query") {
  const tool = pi.tools.get("subagent");
  return tool.execute(
    callId,
    { task_id: taskId, wait_ms: waitMs },
    undefined,
    undefined,
    makeToolContext(dir),
  );
}

describe("subagent reload survival", () => {
  it("keeps a real child running across reload and delivers one wake on the new pi", async () => {
    const fixture = setupFixture({ sleepMs: 800, output: "RELOAD_SURVIVOR_MARKER" });
    const ctx = makeToolContext(fixture.dir);
    const pi1 = makePiHarness("pi1");
    const pi2 = makePiHarness("pi2");
    let childPid;
    let latest = pi1;
    try {
      subagentExtension(pi1.api);
      pi1.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
      const taskId = await startBackground(pi1, fixture.dir);
      childPid = await waitForPidFile(fixture.pidFile);
      assert.ok(pidAlive(childPid), "child is running before reload");

      pi1.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
      assert.ok(pidAlive(childPid), "real child survives reload shutdown");

      const stillRunning = await queryTask(pi1, fixture.dir, taskId, 0, "q-running");
      assert.equal(stillRunning.details.status, "running");
      assert.equal(pi1.sends.length, 0, "no wake to the stale pre-reload pi");

      subagentExtension(pi2.api);
      latest = pi2;
      pi2.emit("session_start", { type: "session_start", reason: "reload" }, ctx);

      const finished = await queryTask(pi2, fixture.dir, taskId, 5000, "q-result");
      assert.equal(finished.details.status, "completed");
      assert.match(finished.content[0].text, /RELOAD_SURVIVOR_MARKER/);

      await waitFor(() => pi2.sends.length === 1, "completion wake on pi2");
      const wake = pi2.sends[0];
      assert.equal(wake.params.customType, "subagent-done");
      assert.equal(wake.options.triggerTurn, true);
      assert.equal(wake.params.details.taskId, taskId);
      assert.equal(wake.params.details.status, "completed");
      assert.match(wake.params.content[0].text, /RELOAD_SURVIVOR_MARKER/);
      assert.equal(wake.params.details._braidInjected, true);
      assert.equal(wake.params.details._braidSource, "subagent/done");
      assert.equal(pi1.sends.length, 0);

      await delay(40);
      assert.equal(pi2.sends.length, 1, "completion wake is delivered exactly once");
    } finally {
      if (childPid) killChild(childPid);
      shutdownQuietly(latest, ctx);
      if (latest !== pi1) shutdownQuietly(pi1, ctx);
      fixture.restore();
    }
  });

  it("queues a completion that lands in the reload gap and flushes it once to pi2", async () => {
    const fixture = setupFixture({ sleepMs: 100, output: "RELOAD_GAP_MARKER" });
    const ctx = makeToolContext(fixture.dir);
    const pi1 = makePiHarness("pi1");
    const pi2 = makePiHarness("pi2");
    let childPid;
    let latest = pi1;
    try {
      subagentExtension(pi1.api);
      pi1.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
      const taskId = await startBackground(pi1, fixture.dir);
      childPid = await waitForPidFile(fixture.pidFile);

      pi1.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);

      // Child completes while no new pi is bound yet.
      const completed = await queryTask(pi1, fixture.dir, taskId, 3000, "q-gap");
      assert.equal(completed.details.status, "completed");
      assert.match(completed.content[0].text, /RELOAD_GAP_MARKER/);
      await delay(40);
      assert.equal(pi1.sends.length, 0, "gap completion must not be sent to stale pi1");

      subagentExtension(pi2.api);
      latest = pi2;
      pi2.emit("session_start", { type: "session_start", reason: "reload" }, ctx);

      await waitFor(() => pi2.sends.length === 1, "queued wake flushed on pi2");
      assert.equal(pi2.sends[0].params.customType, "subagent-done");
      assert.equal(pi2.sends[0].options.triggerTurn, true);
      assert.match(pi2.sends[0].params.content[0].text, /RELOAD_GAP_MARKER/);
      assert.equal(pi2.sends[0].params.details.taskId, taskId);
      await delay(40);
      assert.equal(pi2.sends.length, 1, "queued wake is flushed exactly once");
      assert.equal(pi1.sends.length, 0);
    } finally {
      if (childPid) killChild(childPid);
      shutdownQuietly(latest, ctx);
      if (latest !== pi1) shutdownQuietly(pi1, ctx);
      fixture.restore();
    }
  });

  it("survives three consecutive reloads and ignores a stale pre-reload shutdown handler", async () => {
    const fixture = setupFixture({ sleepMs: 750, output: "TRIPLE_RELOAD_MARKER" });
    const ctx = makeToolContext(fixture.dir);
    const harnesses = [makePiHarness("pi1"), makePiHarness("pi2"), makePiHarness("pi3"), makePiHarness("pi4")];
    let childPid;
    let latest = harnesses[0];
    try {
      subagentExtension(harnesses[0].api);
      harnesses[0].emit("session_start", { type: "session_start", reason: "startup" }, ctx);
      const taskId = await startBackground(harnesses[0], fixture.dir);
      childPid = await waitForPidFile(fixture.pidFile);

      for (let i = 1; i < harnesses.length; i++) {
        const current = harnesses[i - 1];
        current.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
        assert.ok(pidAlive(childPid), `child survives reload ${i}`);
        subagentExtension(harnesses[i].api);
        latest = harnesses[i];
        harnesses[i].emit("session_start", { type: "session_start", reason: "reload" }, ctx);
        if (i === 1) {
          // A disposed pre-reload factory's handler must not tear down the new session.
          harnesses[0].emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
          assert.ok(pidAlive(childPid), "stale shutdown handler leaves the child alive");
        }
      }

      const finished = await queryTask(latest, fixture.dir, taskId, 5000, "q-triple");
      assert.equal(finished.details.status, "completed");
      assert.match(finished.content[0].text, /TRIPLE_RELOAD_MARKER/);

      await waitFor(() => latest.sends.length === 1, "single wake on pi4");
      assert.equal(latest.sends[0].params.customType, "subagent-done");
      assert.equal(latest.sends[0].options.triggerTurn, true);
      assert.equal(latest.sends[0].params.details.taskId, taskId);
      for (let i = 0; i < harnesses.length - 1; i++) {
        assert.equal(harnesses[i].sends.length, 0, `${harnesses[i].label} received no wake`);
      }
      await delay(40);
      assert.equal(latest.sends.length, 1);
    } finally {
      if (childPid) killChild(childPid);
      shutdownQuietly(latest, ctx);
      for (const harness of harnesses) {
        if (harness !== latest) shutdownQuietly(harness, ctx);
      }
      fixture.restore();
    }
  });

  it("kills live children on a non-reload quit and sends no completion wake", async () => {
    const fixture = setupFixture({ sleepMs: 5000, output: "QUIT_SHOULD_NOT_ARRIVE" });
    const ctx = makeToolContext(fixture.dir);
    const pi1 = makePiHarness("pi1");
    const pi2 = makePiHarness("pi2");
    let childPid;
    let latest = pi1;
    try {
      subagentExtension(pi1.api);
      pi1.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
      const taskId = await startBackground(pi1, fixture.dir);
      childPid = await waitForPidFile(fixture.pidFile);
      assert.ok(pidAlive(childPid));

      pi1.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
      await waitFor(() => !pidAlive(childPid), "child killed on quit");
      await delay(100);
      assert.equal(pi1.sends.length, 0, "no completion wake after quit");

      // A new session gets a fresh manager; the old task registry is gone.
      subagentExtension(pi2.api);
      latest = pi2;
      pi2.emit("session_start", { type: "session_start", reason: "new" }, ctx);
      const unknown = await queryTask(pi2, fixture.dir, taskId, 0, "q-unknown");
      assert.equal(unknown.isError, true);
      assert.match(unknown.content[0].text, /unknown task_id/);
    } finally {
      if (childPid) killChild(childPid);
      shutdownQuietly(latest, ctx);
      if (latest !== pi1) shutdownQuietly(pi1, ctx);
      fixture.restore();
    }
  });

  it("a stale pre-new shutdown handler does not kill the new session's manager", async () => {
    const fixture = setupFixture({ sleepMs: 500, output: "NEW_SESSION_MARKER" });
    const ctx = makeToolContext(fixture.dir);
    const pi1 = makePiHarness("pi1");
    const pi2 = makePiHarness("pi2");
    let firstPid;
    let secondPid;
    let latest = pi1;
    try {
      subagentExtension(pi1.api);
      pi1.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
      await startBackground(pi1, fixture.dir);
      firstPid = await waitForPidFile(fixture.pidFile);

      pi1.emit("session_shutdown", { type: "session_shutdown", reason: "new" }, ctx);
      await waitFor(() => !pidAlive(firstPid), "first child killed on new");
      rmSync(fixture.pidFile, { force: true });

      subagentExtension(pi2.api);
      latest = pi2;
      pi2.emit("session_start", { type: "session_start", reason: "new" }, ctx);
      const taskId = await startBackground(pi2, fixture.dir);
      secondPid = await waitForPidFile(fixture.pidFile);

      // Re-fire the disposed pre-new factory's shutdown handler.
      pi1.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
      await delay(30);
      assert.ok(pidAlive(secondPid), "stale shutdown handler must not kill the new manager's child");

      const finished = await queryTask(pi2, fixture.dir, taskId, 3000, "q-new-session");
      assert.equal(finished.details.status, "completed");
      assert.match(finished.content[0].text, /NEW_SESSION_MARKER/);
      await waitFor(() => pi2.sends.length === 1, "wake on pi2");
      assert.equal(pi1.sends.length, 0);
    } finally {
      if (firstPid) killChild(firstPid);
      if (secondPid) killChild(secondPid);
      shutdownQuietly(latest, ctx);
      if (latest !== pi1) shutdownQuietly(pi1, ctx);
      fixture.restore();
    }
  });

  it("a foreground call started before reload still resolves with the child result", async () => {
    const fixture = setupFixture({ sleepMs: 250, output: "FOREGROUND_RELOAD_MARKER" });
    const ctx = makeToolContext(fixture.dir);
    const pi1 = makePiHarness("pi1");
    const pi2 = makePiHarness("pi2");
    let childPid;
    let latest = pi1;
    try {
      subagentExtension(pi1.api);
      pi1.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
      const tool = pi1.tools.get("subagent");
      const pending = tool.execute(
        "fg-call",
        { task: "foreground child", full_extensions: true, cwd: fixture.dir },
        undefined,
        undefined,
        ctx,
      );
      childPid = await waitForPidFile(fixture.pidFile);

      pi1.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
      assert.ok(pidAlive(childPid), "foreground child survives reload");
      subagentExtension(pi2.api);
      latest = pi2;
      pi2.emit("session_start", { type: "session_start", reason: "reload" }, ctx);

      const result = await pending;
      assert.equal(result.isError, false);
      assert.equal(result.details.status, "completed");
      assert.match(result.content[0].text, /FOREGROUND_RELOAD_MARKER/);
      await delay(40);
      assert.equal(pi1.sends.length, 0, "foreground calls send no completion wake");
      assert.equal(pi2.sends.length, 0, "foreground calls send no completion wake");
    } finally {
      if (childPid) killChild(childPid);
      shutdownQuietly(latest, ctx);
      if (latest !== pi1) shutdownQuietly(pi1, ctx);
      fixture.restore();
    }
  });
});
