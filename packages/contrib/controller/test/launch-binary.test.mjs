import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";

import { createLiveSender } from "../adapters.mjs";
import { compileSafety, defaultConfig } from "../config.mjs";
import { createExecutor } from "../executor.mjs";
import { createLaunchBinaryAdapter } from "../launch-adapter.mjs";
import {
  checkLaunchBinarySafety,
  formatLaunchPreview,
  validateLaunchBinaryParams,
} from "../launch-intent.mjs";

function makeFakeFs({ files = {}, dirs = [], links = {} } = {}) {
  const fileMap = new Map(Object.entries(files));
  const dirSet = new Set(dirs);
  return {
    constants: { X_OK: 1 },
    realpathSync(p) {
      if (Object.hasOwn(links, p)) return links[p];
      if (fileMap.has(p) || dirSet.has(p)) return p;
      throw Object.assign(new Error(`ENOENT ${p}`), { code: "ENOENT" });
    },
    statSync(p) {
      if (dirSet.has(p)) {
        return { isFile: () => false, isDirectory: () => true };
      }
      if (fileMap.has(p)) {
        return { isFile: () => true, isDirectory: () => false };
      }
      throw Object.assign(new Error(`ENOENT ${p}`), { code: "ENOENT" });
    },
    accessSync(p) {
      const entry = fileMap.get(p);
      if (!entry || entry.executable === false) {
        throw Object.assign(new Error(`EACCES ${p}`), { code: "EACCES" });
      }
    },
  };
}

function makeFakeChild(pid = 5151) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.unrefCalled = false;
  child.unref = () => {
    child.unrefCalled = true;
  };
  return child;
}

function safetyCompiled() {
  return compileSafety(defaultConfig().safety);
}

function killQuietly(pid) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Process may already have exited; cleanup is idempotent.
  }
}

async function processGone(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err.code === "ESRCH") return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err.code === "ESRCH";
  }
}

test("validateLaunchBinaryParams enforces bounds, control chars and cwd rules", () => {
  assert.deepEqual(validateLaunchBinaryParams({ binary: "  dosbox-x " }), {
    ok: true,
    value: { binary: "dosbox-x", args: [], cwd: null },
  });
  assert.equal(validateLaunchBinaryParams({ binary: "" }).ok, false);
  assert.equal(validateLaunchBinaryParams({ binary: "x\0y" }).ok, false);
  assert.equal(validateLaunchBinaryParams({ binary: "x\ny" }).ok, false);
  assert.equal(
    validateLaunchBinaryParams({ binary: "a".repeat(513) }).ok,
    false,
  );
  assert.equal(validateLaunchBinaryParams({ binary: 42 }).ok, false);
  assert.equal(
    validateLaunchBinaryParams({ binary: "ok", args: ["a\rb"] }).ok,
    false,
  );
  assert.equal(
    validateLaunchBinaryParams({
      binary: "ok",
      args: Array.from({ length: 33 }, () => "a"),
    }).ok,
    false,
  );
  assert.equal(
    validateLaunchBinaryParams({
      binary: "ok",
      args: ["a".repeat(1001)],
    }).ok,
    false,
  );
  assert.equal(
    validateLaunchBinaryParams({
      binary: "a".repeat(4000),
      args: ["b".repeat(100)],
    }).ok,
    false,
  );
  assert.equal(
    validateLaunchBinaryParams({ binary: "ok", cwd: "   " }).ok,
    false,
  );
  assert.equal(
    validateLaunchBinaryParams({ binary: "ok", cwd: "/tmp\0bad" }).ok,
    false,
  );
});

test("formatLaunchPreview quotes tokens safely for single-line display", () => {
  const preview = formatLaunchPreview("/opt/my app/run", ["a b", "it's", "-x"]);
  assert.equal(preview, `'/opt/my app/run' 'a b' 'it'"'"'s' '-x'`);
  assert.equal(preview.includes("\n"), false);

  const exec = createExecutor({ sender: () => ({ ok: true }) });
  const plan = exec.plan({
    action: "launch_binary",
    binary: "/opt/my app/run",
    args: ["a b"],
  });
  assert.equal(plan.ok, true);
  assert.ok(plan.confirmationQuestion.includes(preview.split(" 'a b'")[0]));
  assert.ok(plan.confirmationQuestion.includes(`'a b'`));
});

test("PATH lookup resolves symlinked realpath and spawns argv with shell false", async () => {
  const fsImpl = makeFakeFs({
    files: { "/real/cellar/dosbox-x": { executable: true } },
    links: { "/opt/tools/dosbox-x": "/real/cellar/dosbox-x" },
  });
  const calls = [];
  const child = makeFakeChild(9001);
  const spawnImpl = (file, args, opts) => {
    calls.push({ file, args, opts });
    return child;
  };
  const launch = createLaunchBinaryAdapter({
    spawnImpl,
    fsImpl,
    pathEnv: `relative-dir:/missing-dir:/opt/tools:/usr/bin`,
    homedir: "/tmp/tester-home",
    startupWindowMs: 25,
  });
  const result = await launch({
    binary: "dosbox-x",
    args: ["-conf", "my file.conf"],
  });
  assert.deepEqual(result, {
    ok: true,
    pid: 9001,
    running: true,
    binary: "/real/cellar/dosbox-x",
    argsCount: 2,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, "/real/cellar/dosbox-x");
  assert.deepEqual(calls[0].args, ["-conf", "my file.conf"]);
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.detached, true);
  assert.deepEqual(calls[0].opts.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(calls[0].opts.cwd, "/tmp/tester-home");
  assert.deepEqual(Object.keys(calls[0].opts.env).sort(), ["HOME", "PATH"]);
  assert.equal(child.unrefCalled, true);
  assert.doesNotThrow(() => {
    child.emit("error", new Error("late child error after window"));
  });
});

test("slash binary resolves against cwd, and missing/cwd errors never spawn", async () => {
  const fsImpl = makeFakeFs({
    files: {
      "/work/bin/tool": { executable: true },
      "/opt/not-exec": { executable: false },
    },
    dirs: ["/work", "/tmp/tester-home"],
  });
  let spawnCount = 0;
  const launch = createLaunchBinaryAdapter({
    fsImpl,
    spawnImpl: () => {
      spawnCount++;
      return makeFakeChild();
    },
    pathEnv: "/usr/bin",
    homedir: "/tmp/tester-home",
    startupWindowMs: 15,
  });
  const rel = await launch({ binary: "./bin/tool", args: [], cwd: "/work" });
  assert.equal(rel.ok, true);
  assert.equal(rel.binary, "/work/bin/tool");

  const badCwd = await launch({ binary: "./bin/tool", cwd: "/does-not-exist" });
  assert.deepEqual(badCwd, { ok: false, error: "launch_cwd_invalid" });
  const badCwdFile = await launch({ binary: "tool", cwd: "/opt/not-exec" });
  assert.deepEqual(badCwdFile, { ok: false, error: "launch_cwd_invalid" });

  const missing = await launch({ binary: "no-such-binary" });
  assert.equal(missing.ok, false);
  assert.equal(missing.error, "binary_not_found");
  assert.equal(spawnCount, 1);
});

test("early nonzero exit and spawn error events fail with bounded details", async () => {
  const fsImpl = makeFakeFs({ files: { "/usr/bin/tool": {} } });
  const exiting = createLaunchBinaryAdapter({
    fsImpl,
    pathEnv: "/usr/bin",
    homedir: "/tmp/tester-home",
    startupWindowMs: 500,
    spawnImpl: () => {
      const child = makeFakeChild(7001);
      setTimeout(() => {
        child.stderr.write("flag parse failed\n");
        child.emit("exit", 3);
      }, 10);
      return child;
    },
  });
  const early = await exiting({ binary: "tool" });
  assert.equal(early.ok, false);
  assert.equal(early.error, "launch_process_exited_early");
  assert.equal(early.exitCode, 3);
  assert.match(early.stderrTail, /flag parse failed/);

  const failingSpawn = createLaunchBinaryAdapter({
    fsImpl,
    pathEnv: "/usr/bin",
    homedir: "/tmp/tester-home",
    startupWindowMs: 500,
    spawnImpl: () => {
      const child = makeFakeChild(7002);
      setTimeout(() => child.emit("error", new Error("exec format error")), 5);
      return child;
    },
  });
  const spawnErr = await failingSpawn({ binary: "tool" });
  assert.equal(spawnErr.ok, false);
  assert.equal(spawnErr.error, "launch_spawn_failed");
  assert.match(spawnErr.detail, /exec format error/);
});

test("hard floor refuses shells and privileged tools and run_shell patterns", () => {
  const safety = safetyCompiled();
  for (const binary of ["sh", "bash", "/bin/zsh", "fish", "TCsh"]) {
    const check = checkLaunchBinarySafety({ binary, safety });
    assert.equal(check.ok, false);
    assert.equal(check.reason, "launch_shell_refused");
  }
  for (const binary of [
    "sudo",
    "su",
    "doas",
    "dd",
    "diskutil",
    "mkfs.ext4",
    "launchctl",
  ]) {
    const check = checkLaunchBinarySafety({ binary, safety });
    assert.equal(check.ok, false);
    assert.equal(check.reason, "launch_forbidden_binary");
  }
  const bypass = checkLaunchBinarySafety({
    binary: "rm",
    args: ["-rf", "/tmp/some-dir"],
    safety,
  });
  assert.equal(bypass.ok, false);
  assert.equal(bypass.reason, "safety_floor_forbidden_text");
});

test("hard floor and confirmation hold in both executor and live sender", async () => {
  const safety = compileSafety({ ...defaultConfig().safety, mode: "strict" });
  let fakeSpawns = 0;
  const fsImpl = makeFakeFs({
    files: { "/usr/bin/rm": {}, "/usr/bin/true-tool": {} },
    dirs: ["/tmp"],
  });
  const launchAdapter = createLaunchBinaryAdapter({
    fsImpl,
    pathEnv: "/usr/bin",
    homedir: "/tmp",
    startupWindowMs: 15,
    spawnImpl: () => {
      fakeSpawns++;
      return makeFakeChild(6000 + fakeSpawns);
    },
  });
  const liveSender = createLiveSender({
    enabled: true,
    safety,
    launchBinary: launchAdapter,
  });
  const exec = createExecutor({ sender: liveSender, safety });

  for (const [binary, reason] of [
    ["sh", "launch_shell_refused"],
    ["sudo", "launch_forbidden_binary"],
    ["dd", "launch_forbidden_binary"],
    ["rm", "safety_floor_forbidden_text"],
  ]) {
    const args = binary === "rm" ? ["-rf", "/tmp"] : [];
    const direct = await liveSender({
      kind: "launch_binary",
      outcome: "confirm",
      confirmed: true,
      params: { binary, args },
    });
    assert.equal(direct.refused, true, `${binary} direct sender`);
    assert.equal(direct.reason, reason);

    const viaExec = await exec.execute({
      decision: {
        outcome: "confirm",
        action: "launch_binary",
        binary,
        args,
      },
      confirmed: true,
    });
    assert.equal(viaExec.refused, true, `${binary} via executor`);
    assert.equal(viaExec.reason, reason);
  }
  assert.equal(fakeSpawns, 0);

  // Unconfirmed direct sender is refused even for a clean binary.
  const unconfirmedDirect = await liveSender({
    kind: "launch_binary",
    outcome: "confirm",
    params: { binary: "true-tool", args: [] },
  });
  assert.equal(unconfirmedDirect.reason, "confirmation_required");
  assert.equal(fakeSpawns, 0);
});

test("confirm Allow executes once across executor and sender; repeat is duplicate", async () => {
  const safety = safetyCompiled();
  let spawnCount = 0;
  const fsImpl = makeFakeFs({
    files: { "/usr/local/bin/dosbox-x": {} },
    dirs: ["/tmp"],
  });
  const launchAdapter = createLaunchBinaryAdapter({
    fsImpl,
    pathEnv: "/usr/local/bin:/usr/bin",
    homedir: "/tmp",
    startupWindowMs: 15,
    spawnImpl: () => {
      spawnCount++;
      return makeFakeChild(8000 + spawnCount);
    },
  });
  const liveSender = createLiveSender({
    enabled: true,
    safety,
    launchBinary: launchAdapter,
  });
  const exec = createExecutor({ sender: liveSender, safety });
  const decision = {
    outcome: "confirm",
    action: "launch_binary",
    binary: "dosbox-x",
    args: ["-conf", "/tmp/dosbox.conf"],
  };

  const deny = await exec.execute({ decision });
  assert.equal(deny.refused, true);
  assert.equal(deny.reason, "confirmation_required");
  assert.equal(spawnCount, 0);

  const planned = exec.plan(decision);
  assert.ok(planned.confirmationQuestion.includes("dosbox-x"));
  assert.ok(planned.confirmationQuestion.includes("-conf"));
  assert.equal(exec.confirm(planned.id).ok, true);

  const allow = await exec.execute({ decision });
  assert.equal(allow.ok, true);
  assert.equal(allow.kind, "launch_binary");
  assert.equal(allow.launchResult.pid, 8001);
  assert.equal(spawnCount, 1);

  const repeatAllow = await exec.execute({ decision, confirmed: true });
  assert.equal(repeatAllow.refused, true);
  assert.equal(repeatAllow.reason, "duplicate");
  assert.equal(spawnCount, 1);
});

test("real spawn runs detached node argv, kills cleanly, and reports early exit", async (t) => {
  const nodeBin = process.execPath;
  const launch = createLaunchBinaryAdapter({ startupWindowMs: 200 });
  let childPid = null;
  t.after(async () => {
    if (childPid !== null) {
      killQuietly(childPid);
      await processGone(childPid, 2000);
    }
  });

  const running = await launch({
    binary: nodeBin,
    args: ["-e", "setTimeout(()=>{}, 5000)"],
  });
  assert.equal(running.ok, true, JSON.stringify(running));
  assert.equal(running.running, true);
  assert.equal(Number.isInteger(running.pid), true);
  childPid = running.pid;
  assert.doesNotThrow(() => process.kill(childPid, 0));

  killQuietly(childPid);
  assert.equal(await processGone(childPid, 2000), true);

  const started = Date.now();
  const exited = await launch({
    binary: nodeBin,
    args: ["-e", "process.exit(3)"],
  });
  assert.ok(Date.now() - started < 1150, "early exit resolved inside window");
  assert.equal(exited.ok, false);
  assert.equal(exited.error, "launch_process_exited_early");
  assert.equal(exited.exitCode, 3);
});
