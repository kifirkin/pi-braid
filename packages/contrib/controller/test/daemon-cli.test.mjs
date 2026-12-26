import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../config.mjs";
import { createControllerDaemon, readDaemonLock } from "../daemon.mjs";
import { runLoop } from "../cli.mjs";

const CONTROLLER_DIR = fileURLToPath(new URL("../", import.meta.url));
const CLI = join(CONTROLLER_DIR, "cli.mjs");

function tempDir(t, prefix = "jev-daemon-cli-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function spawnCli(args, env) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: CONTROLLER_DIR,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: env.HOME,
      BRAID_HOME: env.BRAID_HOME,
      ...(env.extra ?? {}),
    },
    encoding: "utf8",
    timeout: 20000,
  });
}

function writeConfig(root, stateDir, overrides = {}) {
  const configPath = join(root, "config.json");
  const body = {
    daemon: { enabled: true, host: "127.0.0.1", port: 0, tokenFile: null },
    confirm: { stateDir },
    executor: { auditDir: join(stateDir, "runs") },
    live: { enabled: false },
    ...overrides,
  };
  writeFileSync(configPath, JSON.stringify(body));
  return configPath;
}

function startForegroundDaemon(args, env) {
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd: CONTROLLER_DIR,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: env.HOME,
      BRAID_HOME: env.BRAID_HOME,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  const exited = new Promise((resolveExit) => {
    child.once("exit", (code, signal) => resolveExit({ code, signal }));
  });
  const listening = new Promise((resolveListening, rejectListening) => {
    const timer = setTimeout(
      () => rejectListening(new Error(`daemon start timed out: ${stderr}`)),
      8000,
    );
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.event === "daemon_listening") {
            clearTimeout(timer);
            resolveListening(parsed);
            return;
          }
        } catch {
          // Partial or non-JSON line; wait for the next chunk.
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    exited.then(({ code, signal }) => {
      clearTimeout(timer);
      rejectListening(
        new Error(
          `daemon exited before listening: code=${code} signal=${signal} ${stderr}`,
        ),
      );
    });
  });
  return {
    child,
    exited,
    listening,
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

test("daemon status exits 1 with running:false when no live daemon exists", (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const env = { HOME: root, BRAID_HOME: root };
  const result = spawnCli(["daemon", "status", "--state-dir", stateDir], env);
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout.trim()), { running: false });
});

test("daemon start serves status, refuses a second instance, and exits 0 on SIGTERM", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const configPath = writeConfig(root, stateDir);
  const env = { HOME: root, BRAID_HOME: root };
  const args = [
    "daemon",
    "start",
    "--config",
    configPath,
    "--state-dir",
    stateDir,
  ];

  const foreground = startForegroundDaemon(args, env);
  t.after(() => {
    if (foreground.child.exitCode === null) foreground.child.kill("SIGKILL");
  });
  const info = await foreground.listening;
  assert.equal(typeof info.port, "number");
  assert.ok(info.port > 0);
  assert.equal(info.pid, foreground.child.pid);
  const lock = readDaemonLock(stateDir);
  assert.equal(lock.pid, foreground.child.pid);
  assert.equal(lock.port, info.port);

  const status = spawnCli(
    ["daemon", "status", "--config", configPath, "--state-dir", stateDir],
    env,
  );
  assert.equal(status.status, 0, status.stderr);
  const statusJson = JSON.parse(status.stdout);
  assert.equal(statusJson.running, true);
  assert.equal(statusJson.pid, foreground.child.pid);
  assert.equal(statusJson.port, info.port);
  assert.equal(statusJson.status.daemon.pid, foreground.child.pid);
  assert.equal(statusJson.status.daemon.port, info.port);
  assert.ok(statusJson.status.controller);

  const second = spawnCli(args, env);
  assert.equal(second.status, 1);
  const refusal = JSON.parse(second.stderr.trim().split("\n").pop());
  assert.equal(refusal.refused, true);
  assert.equal(refusal.reason, "already_running");
  assert.equal(refusal.pid, foreground.child.pid);
  assert.equal(foreground.child.exitCode, null);

  const statusFile = JSON.parse(
    readFileSync(join(stateDir, "status.json"), "utf8"),
  );
  assert.equal(statusFile.daemon.pid, foreground.child.pid);

  foreground.child.kill("SIGTERM");
  const exit = await foreground.exited;
  assert.equal(exit.code, 0, `stderr: ${foreground.stderr()}`);
  assert.equal(existsSync(join(stateDir, "daemon.lock")), false);
  const after = spawnCli(
    ["daemon", "status", "--config", configPath, "--state-dir", stateDir],
    env,
  );
  assert.equal(after.status, 1);
  assert.deepEqual(JSON.parse(after.stdout.trim()), { running: false });
});

test("daemon start reports port_busy when another listener holds the configured port", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const blocker = createServer();
  await new Promise((resolveListen) =>
    blocker.listen(0, "127.0.0.1", resolveListen),
  );
  t.after(() => new Promise((resolveClose) => blocker.close(resolveClose)));
  const busyPort = blocker.address().port;
  const configPath = join(root, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      daemon: {
        enabled: true,
        host: "127.0.0.1",
        port: busyPort,
        tokenFile: null,
      },
      confirm: { stateDir },
    }),
  );
  const result = spawnCli(
    ["daemon", "start", "--config", configPath, "--state-dir", stateDir],
    { HOME: root, BRAID_HOME: root },
  );
  assert.equal(result.status, 1);
  const refusal = JSON.parse(result.stderr.trim().split("\n").pop());
  assert.equal(refusal.refused, true);
  assert.equal(refusal.reason, "port_busy");
  assert.equal(refusal.port, busyPort);
  assert.equal(existsSync(join(stateDir, "daemon.lock")), false);
});

function makeFakeHandle(goal, ctx) {
  let settleResolve;
  const settled = new Promise((resolveSettled) => {
    settleResolve = resolveSettled;
  });
  return {
    runId: ctx?.runId ?? null,
    goal,
    auditPath: join(ctx?.runsDir ?? "", `${ctx?.runId ?? "run"}.jsonl`),
    settled,
    steer: () => ({ ok: true }),
    pause: () => {},
    resume: () => {},
    abort: (reason) => {
      queueMicrotask(() =>
        settleResolve({ status: "stopped_by_owner", reason }),
      );
      return { ok: true, status: "stopped_by_owner", reason };
    },
    status: () => ({
      status: "running",
      reason: null,
      paused: false,
      steps: 0,
      lastAction: null,
      pending: null,
      question: null,
    }),
    finish: () => settleResolve({ status: "done" }),
  };
}

test("run --live routes a goal to a live daemon only when daemon.enabled and --standalone bypasses it", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const configPath = writeConfig(root, stateDir);
  const env = { HOME: root, BRAID_HOME: root, PATH: "" };
  const config = loadConfig({ env, configPath }).config;
  const starts = [];
  const runner = {
    async start(goal, ctx) {
      starts.push({ goal, ctx });
      return makeFakeHandle(goal, ctx);
    },
  };
  const daemon = createControllerDaemon({
    config,
    env,
    configPath,
    stateDir,
    sessionRunner: runner,
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });

  const routedLines = [];
  const routed = await runLoop(["--live", "--goal", "route me"], {
    env,
    configPath,
    fetchImpl: globalThis.fetch,
    log: (line) => routedLines.push(String(line)),
  });
  assert.equal(routed.daemon, true);
  assert.equal(routed.accepted, true);
  assert.equal(routed.queued, false);
  assert.equal(typeof routed.runId, "string");
  assert.equal(routed.statusCode, 200);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].goal, "route me");
  assert.equal(starts[0].ctx.source, "cli");
  assert.equal(JSON.parse(routedLines.join("\n")).daemon, true);

  const standaloneLines = [];
  const standalone = await runLoop(
    ["--live", "--goal", "legacy goal", "--standalone"],
    {
      env,
      configPath,
      fetchImpl: globalThis.fetch,
      log: (line) => standaloneLines.push(String(line)),
    },
  );
  assert.equal(standalone.refused, true);
  assert.equal(standalone.reason, "live_disabled");
  assert.equal(
    starts.length,
    1,
    "--standalone keeps the legacy path and submits nothing",
  );

  const disabledConfigPath = writeConfig(root, stateDir, {
    daemon: { enabled: false, host: "127.0.0.1", port: 0, tokenFile: null },
  });
  const disabled = await runLoop(["--live", "--goal", "no daemon"], {
    env,
    configPath: disabledConfigPath,
    fetchImpl: globalThis.fetch,
    log: () => {},
  });
  assert.equal(disabled.refused, true);
  assert.equal(disabled.reason, "live_disabled");
  assert.equal(starts.length, 1);
  assert.equal(
    JSON.parse(readFileSync(join(stateDir, "daemon.lock"), "utf8")).pid,
    process.pid,
  );
});
