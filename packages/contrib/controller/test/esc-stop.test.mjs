import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ESC_STOP_SOURCE_PATH,
  ensureEscStopBinary,
  escStopBinaryPath,
  startEscStopMonitor,
} from "../esc-stop.mjs";

function withTempDir(t, prefix = "jev-esc-stop-test-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function requireSwift(t) {
  if (process.platform !== "darwin") {
    t.skip("macOS-only Swift helper; skipped on " + process.platform);
    return false;
  }
  const probe = spawnSync("swiftc", ["--version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    t.skip("swiftc not available; live esc-stop test skipped");
    return false;
  }
  return true;
}

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.exitCode = null;
    this.kills = [];
  }
  kill(signal) {
    this.kills.push(signal);
    this.exitCode = 0;
    return true;
  }
}

function makeFakeSpawn() {
  const child = new FakeChild();
  const calls = [];
  const spawnImpl = (binary, args, options) => {
    calls.push({ binary, args, options });
    return child;
  };
  spawnImpl.child = child;
  spawnImpl.calls = calls;
  return spawnImpl;
}

const READY_LINE =
  JSON.stringify({
    ok: true,
    watching: true,
    accessibilityTrusted: false,
  }) + "\n";
const TRIGGER_LINE = JSON.stringify({ event: "esc_stop" }) + "\n";

test("escStopBinaryPath keys the binary by source content", (t) => {
  const dir = withTempDir(t);
  const sourceA = join(dir, "a.swift");
  const sourceB = join(dir, "b.swift");
  writeFileSync(sourceA, "print(1)\n");
  writeFileSync(sourceB, "print(2)\n");
  const first = escStopBinaryPath({ sourcePath: sourceA, cacheRoot: dir });
  const again = escStopBinaryPath({ sourcePath: sourceA, cacheRoot: dir });
  const changed = escStopBinaryPath({ sourcePath: sourceB, cacheRoot: dir });
  assert.equal(first.key, again.key);
  assert.equal(first.binary, again.binary);
  assert.notEqual(changed.key, first.key);
  assert.match(first.binary, /esc-stop-[0-9a-f]{16}$/);
  assert.ok(existsSync(ESC_STOP_SOURCE_PATH), "shipped helper source exists");
});

test("ensureEscStopBinary compiles once and caches by source sha", (t) => {
  const dir = withTempDir(t);
  let compileCalls = 0;
  const compile = (sourcePath, outputPath, swiftc) => {
    compileCalls++;
    assert.equal(sourcePath, ESC_STOP_SOURCE_PATH);
    assert.equal(swiftc, "swiftc");
    writeFileSync(outputPath, "compiled-binary");
    return { status: 0, stderr: "" };
  };
  const first = ensureEscStopBinary({ cacheRoot: dir, compile });
  assert.equal(first.compiled, true);
  assert.equal(existsSync(first.binary), true);
  assert.equal(compileCalls, 1);
  const second = ensureEscStopBinary({ cacheRoot: dir, compile });
  assert.equal(second.compiled, false);
  assert.equal(second.binary, first.binary);
  assert.equal(compileCalls, 1);
});

test("ensureEscStopBinary accepts an injected run and maps compile failure", (t) => {
  const dir = withTempDir(t);
  const seen = [];
  const compiled = ensureEscStopBinary({
    cacheRoot: dir,
    run: ({ args }) => {
      seen.push(args);
      writeFileSync(args[args.indexOf("-o") + 1], "bin");
      return { status: 0, stderr: "" };
    },
  });
  assert.equal(compiled.compiled, true);
  assert.ok(seen[0].includes("-framework"));
  assert.ok(seen[0].includes("AppKit"));
  assert.ok(seen[0].includes("ApplicationServices"));

  const failingDir = withTempDir(t);
  assert.throws(
    () =>
      ensureEscStopBinary({
        cacheRoot: failingDir,
        compile: () => ({ status: 1, stderr: "boom" }),
      }),
    /swiftc failed with exit 1: boom/,
  );
  assert.deepEqual(
    readdirSync(failingDir),
    [],
    "failed compile leaves no files",
  );

  const throwingDir = withTempDir(t);
  assert.throws(
    () =>
      ensureEscStopBinary({
        cacheRoot: throwingDir,
        compile: () => {
          throw new Error("swiftc missing");
        },
      }),
    /swiftc could not start: swiftc missing/,
  );
  assert.deepEqual(readdirSync(throwingDir), []);
});

test("startEscStopMonitor resolves ready on the ready line and stops idempotently", async (t) => {
  const dir = withTempDir(t);
  const spawnImpl = makeFakeSpawn();
  const monitor = startEscStopMonitor({
    binary: join(dir, "fake-esc-stop"),
    spawnImpl,
  });
  assert.equal(spawnImpl.calls.length, 1);
  assert.equal(spawnImpl.calls[0].binary, join(dir, "fake-esc-stop"));
  assert.deepEqual(spawnImpl.calls[0].args, []);
  assert.equal(spawnImpl.calls[0].options.stdio[0], "ignore");

  assert.equal(monitor.child, spawnImpl.child);
  spawnImpl.child.stdout.emit("data", Buffer.from(READY_LINE));
  const ready = await monitor.ready;
  assert.equal(ready.ok, true);
  assert.equal(ready.watching, true);
  assert.equal(ready.accessibilityTrusted, false);

  monitor.stop();
  monitor.stop();
  assert.deepEqual(spawnImpl.child.kills, ["SIGTERM"]);
});

test("startEscStopMonitor triggers onTrigger exactly once on esc_stop and tolerates partial chunks", async (t) => {
  const dir = withTempDir(t);
  const spawnImpl = makeFakeSpawn();
  let triggers = 0;
  const monitor = startEscStopMonitor({
    binary: join(dir, "fake-esc-stop"),
    spawnImpl,
    onTrigger: () => triggers++,
  });
  spawnImpl.child.stdout.emit("data", Buffer.from(READY_LINE));
  await monitor.ready;

  spawnImpl.child.stdout.emit("data", Buffer.from(TRIGGER_LINE));
  spawnImpl.child.stdout.emit("data", Buffer.from(TRIGGER_LINE));
  assert.equal(triggers, 1);
  assert.deepEqual(spawnImpl.child.kills, ["SIGTERM"]);
  monitor.stop();
  assert.deepEqual(spawnImpl.child.kills, ["SIGTERM"]);

  const partialSpawn = makeFakeSpawn();
  let partialTriggers = 0;
  const partial = startEscStopMonitor({
    binary: join(dir, "fake-esc-stop"),
    spawnImpl: partialSpawn,
    onTrigger: () => partialTriggers++,
  });
  partialSpawn.child.stdout.emit("data", Buffer.from(READY_LINE));
  await partial.ready;
  partialSpawn.child.stdout.emit("data", Buffer.from('{"event":"esc_'));
  assert.equal(partialTriggers, 0);
  partialSpawn.child.stdout.emit("data", Buffer.from('stop"}\n'));
  assert.equal(partialTriggers, 1);

  const bareSpawn = makeFakeSpawn();
  let bareTriggers = 0;
  const bare = startEscStopMonitor({
    binary: join(dir, "fake-esc-stop"),
    spawnImpl: bareSpawn,
    onTrigger: () => bareTriggers++,
  });
  bareSpawn.child.stdout.emit("data", Buffer.from(READY_LINE));
  await bare.ready;
  bareSpawn.child.stdout.emit("data", Buffer.from("esc_stop\n"));
  assert.equal(bareTriggers, 1);
});

test("startEscStopMonitor ignores malformed lines and never triggers after stop", async (t) => {
  const dir = withTempDir(t);
  const spawnImpl = makeFakeSpawn();
  let triggers = 0;
  const monitor = startEscStopMonitor({
    binary: join(dir, "fake-esc-stop"),
    spawnImpl,
    onTrigger: () => triggers++,
  });
  spawnImpl.child.stdout.emit("data", Buffer.from("garbage line\n"));
  spawnImpl.child.stdout.emit("data", Buffer.from('{"broken":\n'));
  spawnImpl.child.stdout.emit("data", Buffer.from(READY_LINE));
  const ready = await monitor.ready;
  assert.equal(ready.watching, true);
  assert.equal(triggers, 0);

  monitor.stop();
  spawnImpl.child.stdout.emit("data", Buffer.from(TRIGGER_LINE));
  assert.equal(triggers, 0);
  assert.deepEqual(spawnImpl.child.kills, ["SIGTERM"]);
});

test("startEscStopMonitor ready rejects on early exit and stop before ready", async (t) => {
  const dir = withTempDir(t);
  const exitingSpawn = makeFakeSpawn();
  const exiting = startEscStopMonitor({
    binary: join(dir, "fake-esc-stop"),
    spawnImpl: exitingSpawn,
  });
  exitingSpawn.child.emit("exit", 1, null);
  await assert.rejects(exiting.ready, /exited before ready/);

  const stopSpawn = makeFakeSpawn();
  const stoppedEarly = startEscStopMonitor({
    binary: join(dir, "fake-esc-stop"),
    spawnImpl: stopSpawn,
  });
  stoppedEarly.stop();
  await assert.rejects(stoppedEarly.ready, /stopped before ready/);
  assert.deepEqual(stopSpawn.child.kills, ["SIGTERM"]);

  const throwSpawn = () => {
    throw new Error("spawn EACCES");
  };
  const failed = startEscStopMonitor({
    binary: join(dir, "fake-esc-stop"),
    spawnImpl: throwSpawn,
  });
  await assert.rejects(failed.ready, /spawn failed: spawn EACCES/);
});

test("esc-stop helper compiles with swiftc, becomes ready and stops cleanly", async (t) => {
  if (!requireSwift(t)) return;
  const dir = withTempDir(t, "jev-esc-stop-live-");
  const compiled = ensureEscStopBinary({ cacheRoot: dir });
  assert.equal(existsSync(compiled.binary), true);
  const monitor = startEscStopMonitor({ binary: compiled.binary });
  try {
    const ready = await monitor.ready;
    assert.equal(ready.ok, true);
    assert.equal(ready.watching, true);
    assert.equal(typeof ready.accessibilityTrusted, "boolean");
    assert.equal(monitor.child.exitCode, null);
  } finally {
    monitor.stop();
  }
  const deadline = Date.now() + 2000;
  while (
    monitor.child.exitCode === null &&
    monitor.child.signalCode === null &&
    Date.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(
    monitor.child.exitCode !== null || monitor.child.signalCode !== null,
    "esc-stop helper exits after stop()",
  );
});
