// Single-instance guard: the pid file may name a dead pid, our own pid, or an
// unrelated live process. Only a live pid whose command line is this voice
// client is signalled; every other outcome logs stale_instance_skipped with the
// reason. The identity reader is injected for the matrix cases; one case runs
// against real processes so the default reader is exercised too.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { claimSingleInstance, CLIENT_BASENAME } from "../instance-guard.mjs";

const VOICE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT = join(VOICE_DIR, "fish-realtime-voice.mjs");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeFixture(previousContent) {
  const dir = mkdtempSync(join(tmpdir(), "voice-instance-"));
  const pidFile = join(dir, "fish-realtime-voice.pid");
  if (previousContent !== undefined) {
    writeFileSync(pidFile, previousContent);
  }
  const logs = [];
  return {
    dir,
    pidFile,
    logs,
    log: (kind, data) => logs.push({ kind, data }),
    skipped: () =>
      logs.filter((entry) => entry.kind === "stale_instance_skipped"),
    terminated: () =>
      logs.filter((entry) => entry.kind === "stale_instance_terminated"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const DEFAULT_OPTS = { pid: 4242, onExit: () => {} };

test("a dead previous pid is skipped, not signalled", () => {
  const f = makeFixture("999999\n");
  try {
    const signals = [];
    claimSingleInstance({
      ...DEFAULT_OPTS,
      pidFile: f.pidFile,
      alive: () => false,
      readCmdline: () => "node /somewhere/fish-realtime-voice.mjs",
      signal: (...args) => signals.push(args),
      log: f.log,
    });
    assert.equal(signals.length, 0);
    assert.equal(f.terminated().length, 0);
    assert.deepEqual(
      f.skipped().map((e) => e.data),
      [{ pid: 999999, reason: "not_alive" }],
    );
    assert.equal(readFileSync(f.pidFile, "utf8").trim(), "4242");
  } finally {
    f.cleanup();
  }
});

test("a pid file naming our own pid is skipped as own_pid", () => {
  const f = makeFixture("4242\n");
  try {
    const signals = [];
    claimSingleInstance({
      ...DEFAULT_OPTS,
      pidFile: f.pidFile,
      alive: () => true,
      readCmdline: () => "node /somewhere/fish-realtime-voice.mjs",
      signal: (...args) => signals.push(args),
      log: f.log,
    });
    assert.equal(signals.length, 0);
    assert.equal(f.terminated().length, 0);
    assert.deepEqual(
      f.skipped().map((e) => e.data),
      [{ pid: 4242, reason: "own_pid" }],
    );
  } finally {
    f.cleanup();
  }
});

test("a live unrelated process is skipped and never signalled", () => {
  const f = makeFixture("777\n");
  try {
    const signals = [];
    claimSingleInstance({
      ...DEFAULT_OPTS,
      pidFile: f.pidFile,
      alive: () => true,
      readCmdline: () => "/usr/bin/node /tmp/unrelated-server.mjs",
      signal: (...args) => signals.push(args),
      log: f.log,
    });
    assert.equal(signals.length, 0);
    assert.equal(f.terminated().length, 0);
    assert.deepEqual(
      f.skipped().map((e) => e.data),
      [{ pid: 777, reason: "identity_mismatch" }],
    );
    assert.equal(readFileSync(f.pidFile, "utf8").trim(), "4242");
  } finally {
    f.cleanup();
  }
});

test("an unreadable command line is skipped rather than trusted", () => {
  const f = makeFixture("778\n");
  try {
    const signals = [];
    claimSingleInstance({
      ...DEFAULT_OPTS,
      pidFile: f.pidFile,
      alive: () => true,
      readCmdline: () => "",
      signal: (...args) => signals.push(args),
      log: f.log,
    });
    assert.equal(signals.length, 0);
    assert.equal(f.terminated().length, 0);
    assert.deepEqual(
      f.skipped().map((e) => e.data),
      [{ pid: 778, reason: "identity_unreadable" }],
    );
  } finally {
    f.cleanup();
  }
});

test("a live voice client pid is verified and terminated with SIGTERM", () => {
  const f = makeFixture("6001\n");
  try {
    const signals = [];
    claimSingleInstance({
      ...DEFAULT_OPTS,
      pidFile: f.pidFile,
      alive: () => true,
      readCmdline: () =>
        `node /Users/x/pi-braid/packages/contrib/voice/${CLIENT_BASENAME} --flag`,
      signal: (...args) => signals.push(args),
      log: f.log,
    });
    assert.deepEqual(signals, [[6001, "SIGTERM"]]);
    assert.equal(f.skipped().length, 0);
    assert.deepEqual(
      f.terminated().map((e) => e.data),
      [{ pid: 6001 }],
    );
  } finally {
    f.cleanup();
  }
});

test("a failed signal is logged as skipped, never as terminated", () => {
  const f = makeFixture("6002\n");
  try {
    claimSingleInstance({
      ...DEFAULT_OPTS,
      pidFile: f.pidFile,
      alive: () => true,
      readCmdline: () => `node /somewhere/${CLIENT_BASENAME}`,
      signal: () => {
        throw new Error("EPERM");
      },
      log: f.log,
    });
    assert.equal(f.terminated().length, 0);
    assert.deepEqual(
      f.skipped().map((e) => e.data),
      [{ pid: 6002, reason: "kill_failed" }],
    );
  } finally {
    f.cleanup();
  }
});

test("exit cleanup removes the pid file only while it still holds our pid", () => {
  for (const [name, finalContent, removed] of [
    ["own pid", "4242\n", true],
    ["another pid", "5000\n", false],
  ]) {
    const f = makeFixture();
    try {
      let exitHandler = null;
      claimSingleInstance({
        ...DEFAULT_OPTS,
        pidFile: f.pidFile,
        alive: () => false,
        log: f.log,
        onExit: (fn) => {
          exitHandler = fn;
        },
      });
      assert.equal(typeof exitHandler, "function", name);
      writeFileSync(f.pidFile, finalContent);
      exitHandler();
      let exists = true;
      try {
        readFileSync(f.pidFile);
      } catch {
        exists = false;
      }
      assert.equal(exists, !removed, name);
    } finally {
      f.cleanup();
    }
  }
});

function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      resolve({ code: null, signal: "timeout" });
    }, timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("real processes: an unrelated sleeper survives, a voice client command line is signalled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-instance-real-"));
  const pidFile = join(dir, "fish-realtime-voice.pid");
  const sleeper = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    { stdio: "ignore" },
  );
  const eligible = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)", CLIENT_BASENAME],
    { stdio: "ignore" },
  );
  try {
    writeFileSync(pidFile, `${sleeper.pid}\n`);
    const logs = [];
    claimSingleInstance({
      pid: process.pid,
      pidFile,
      log: (kind, data) => logs.push({ kind, data }),
      onExit: () => {},
    });
    assert.equal(
      isAlive(sleeper.pid),
      true,
      "the unrelated sleeper was killed",
    );
    assert.equal(
      logs.filter((e) => e.kind === "stale_instance_terminated").length,
      0,
    );
    assert.ok(
      logs.some(
        (e) =>
          e.kind === "stale_instance_skipped" &&
          e.data?.pid === sleeper.pid &&
          e.data?.reason === "identity_mismatch",
      ),
      JSON.stringify(logs),
    );

    writeFileSync(pidFile, `${eligible.pid}\n`);
    const logs2 = [];
    claimSingleInstance({
      pid: process.pid,
      pidFile,
      log: (kind, data) => logs2.push({ kind, data }),
      onExit: () => {},
    });
    assert.ok(
      logs2.some(
        (e) =>
          e.kind === "stale_instance_terminated" &&
          e.data?.pid === eligible.pid,
      ),
      JSON.stringify(logs2),
    );
    const exit = await waitForExit(eligible, 5000);
    assert.equal(exit.signal, "SIGTERM");
  } finally {
    for (const child of [sleeper, eligible]) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
      await waitForExit(child, 1000);
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the voice client start skips a pid file naming an unrelated live process", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-instance-client-"));
  const pidFile = join(dir, "fish-realtime-voice.pid");
  const logFile = join(dir, "fish-voice.log");
  const sleeper = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    { stdio: "ignore" },
  );
  try {
    writeFileSync(pidFile, `${sleeper.pid}\n`);
    const child = spawn(process.execPath, [CLIENT], {
      env: {
        ...process.env,
        HOME: dir,
        FISH_VOICE_DIR: dir,
        FISH_VOICE_LOG: logFile,
        FISH_VOICE_TRANSCRIPT: join(dir, "transcript.jsonl"),
        FISH_VOICE_NO_AUDIO: "1",
        FISH_VOICE_UI: "off",
        FISH_VOICE_TRACE: "off",
        FISH_VOICE_SPK: "0",
        FISH_API_KEY: "",
      },
      stdio: "ignore",
    });
    const exit = await waitForExit(child, 8000);
    assert.equal(exit.code, 2, "missing FISH_API_KEY exits 2");
    assert.equal(
      isAlive(sleeper.pid),
      true,
      "the unrelated sleeper was killed",
    );
    const log = readFileSync(logFile, "utf8");
    assert.match(log, /stale_instance_skipped/);
    assert.match(log, new RegExp(`"pid":${sleeper.pid}`));
    assert.match(log, /identity_mismatch/);
    assert.doesNotMatch(log, /stale_instance_terminated/);
    await sleep(25);
    let pidStillThere = true;
    try {
      readFileSync(pidFile);
    } catch {
      pidStillThere = false;
    }
    assert.equal(pidStillThere, false, "own pid file was not cleaned on exit");
  } finally {
    if (isAlive(sleeper.pid)) {
      try {
        process.kill(sleeper.pid, "SIGKILL");
      } catch {}
    }
    await waitForExit(sleeper, 1000);
    rmSync(dir, { recursive: true, force: true });
  }
});
