import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import {
  DEFAULT_CAPSULE_OPTIONS,
  createNdjsonReader,
  ensureCapsuleBinary,
  startCapsuleBridge,
} from "../capsule/capsule-bridge.mjs";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeoutMs = 1500, stepMs = 5) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}
function makeTempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function makeFakeChild({
  autoExitOnKill = false,
  autoExitOnStdinEnd = false,
} = {}) {
  const child = new EventEmitter();
  child.pid = 999999;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const chunks = [];
  const kills = [];
  child.kills = kills;
  child.stdinEnded = false;
  child.stdin = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(String(chunk));
      cb();
    },
    final(cb) {
      child.stdinEnded = true;
      if (autoExitOnStdinEnd) queueMicrotask(() => child.emitExit(0, null));
      cb();
    },
  });
  child.kill = (signal) => {
    kills.push(signal);
    if (autoExitOnKill) queueMicrotask(() => child.emitExit(0, signal));
    return true;
  };
  child.emitExit = (code = 0, signal = null) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = code;
    child.signalCode = signal;
    child.emit("exit", code, signal);
  };
  child.sendStdout = (obj) => {
    const line = typeof obj === "string" ? obj : JSON.stringify(obj);
    child.stdout.write(`${line}\n`);
  };
  child.outLines = () =>
    chunks
      .join("")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  child.stateLines = () => child.outLines().filter((m) => m.type === "state");
  return child;
}
async function startFakeBridge(overrides = {}) {
  const child = overrides.child ?? makeFakeChild();
  const spawnCalls = [];
  const logs = [];
  const handle = await startCapsuleBridge({
    binary: "/fake/capsule-binary",
    noShow: true,
    logger: (event, meta) => logs.push({ event, meta }),
    spawnImpl: (binary, args, options) => {
      spawnCalls.push({ binary, args, options });
      return child;
    },
    ...overrides,
  });
  return { handle, child, spawnCalls, logs };
}
const READY_LINE = {
  type: "ready",
  protocol: 1,
  policy: "accessory",
  noShow: true,
};
const CONFIRM_PENDING = {
  confirmId: "confirm-aaaaaaaaaaaaaaaa",
  question: "Run this shell command? echo hi",
  proposed: { action: "run_shell", command: "echo hi" },
  expiresAt: 9_999_999_999_999,
};
test("DEFAULT_CAPSULE_OPTIONS is frozen and disabled by default", () => {
  assert.equal(Object.isFrozen(DEFAULT_CAPSULE_OPTIONS), true);
  assert.equal(DEFAULT_CAPSULE_OPTIONS.enabled, false);
  assert.equal(DEFAULT_CAPSULE_OPTIONS.pollMs, 800);
  assert.equal(DEFAULT_CAPSULE_OPTIONS.theme, "system");
  assert.equal(DEFAULT_CAPSULE_OPTIONS.maxWidth, 460);
});
test("enabled false returns inert handle without compiling or spawning", async (t) => {
  let compileCalls = 0;
  let spawnCalls = 0;
  const dir = makeTempDir(t, "capsule-disabled-");
  const sourcePath = join(dir, "dummy.swift");
  writeFileSync(sourcePath, "// dummy\n");
  const handle = await startCapsuleBridge({
    enabled: false,
    sourcePath,
    cacheRoot: join(dir, "cache"),
    compile: () => {
      compileCalls++;
      return { status: 0, stderr: "" };
    },
    spawnImpl: () => {
      spawnCalls++;
      throw new Error("must not spawn");
    },
  });
  assert.equal(handle.started, false);
  assert.equal(handle.enabled, false);
  assert.equal(handle.state(), null);
  const ready = await handle.ready;
  assert.equal(ready.ok, false);
  const stopped = await handle.stop();
  assert.equal(stopped.stopped, true);
  assert.equal(compileCalls, 0);
  assert.equal(spawnCalls, 0);
});
test("ensureCapsuleBinary compiles once into a hash-keyed cache", (t) => {
  const dir = makeTempDir(t, "capsule-bin-");
  const sourcePath = join(dir, "dummy.swift");
  const cacheRoot = join(dir, "cache");
  writeFileSync(sourcePath, "// fake swift source\n");
  let compileCalls = 0;
  const compile = (_source, output) => {
    compileCalls++;
    writeFileSync(output, "#!/bin/sh\nexit 0\n");
    return { status: 0, stderr: "" };
  };
  const first = ensureCapsuleBinary({ sourcePath, cacheRoot, compile });
  assert.equal(first.compiled, true);
  assert.match(first.binary, /capsule-[0-9a-f]{16}$/);
  assert.equal(existsSync(first.binary), true);
  const second = ensureCapsuleBinary({ sourcePath, cacheRoot, compile });
  assert.equal(second.compiled, false);
  assert.equal(second.binary, first.binary);
  assert.equal(compileCalls, 1);
});
test("ensureCapsuleBinary failure cleans the temp output and reports stderr", (t) => {
  const dir = makeTempDir(t, "capsule-bin-fail-");
  const sourcePath = join(dir, "dummy.swift");
  const cacheRoot = join(dir, "cache");
  writeFileSync(sourcePath, "// fake swift source\n");
  assert.throws(
    () =>
      ensureCapsuleBinary({
        sourcePath,
        cacheRoot,
        compile: () => ({ status: 2, stderr: "compile boom" }),
      }),
    /swiftc failed with exit 2: compile boom/,
  );
  if (existsSync(cacheRoot)) {
    const leftovers = readdirSync(cacheRoot).filter((name) =>
      name.includes(".tmp-"),
    );
    assert.deepEqual(leftovers, []);
  }
});
test("ensureCapsuleBinary run hook receives the framework args", (t) => {
  const dir = makeTempDir(t, "capsule-bin-run-");
  const sourcePath = join(dir, "dummy.swift");
  const cacheRoot = join(dir, "cache");
  writeFileSync(sourcePath, "// fake swift source\n");
  let seenArgs = null;
  const result = ensureCapsuleBinary({
    sourcePath,
    cacheRoot,
    run: ({ args }) => {
      seenArgs = args;
      writeFileSync(args[2], "binary");
      return { status: 0, stderr: "" };
    },
  });
  assert.equal(result.compiled, true);
  assert.equal(seenArgs.includes("-framework"), true);
  assert.equal(seenArgs.includes("Cocoa"), true);
});
test("createNdjsonReader keeps split Cyrillic UTF-8 intact and survives malformed lines", () => {
  const messages = [];
  const errors = [];
  const reader = createNdjsonReader((msg) => messages.push(msg), {
    onError: (err, line) => errors.push({ err, line }),
  });
  const good = Buffer.from(
    `${JSON.stringify({ type: "command", cmd: "deny", extra: "Привет мир" })}\n`,
    "utf8",
  );
  const malformed = Buffer.from("{ not json\n", "utf8");
  const tail = Buffer.from(
    `${JSON.stringify({ type: "ready", ok: true })}\n`,
    "utf8",
  );
  const joined = Buffer.concat([good, malformed, tail]);
  const firstHigh = joined.findIndex((byte) => byte >= 0x80);
  const cut1 = firstHigh + 1;
  const cut2 = firstHigh + 4;
  assert.equal(joined[cut1] >= 0x80, true);
  assert.equal(joined[cut2] >= 0x80, true);
  reader.push(joined.subarray(0, cut1));
  reader.push(joined.subarray(cut1, cut2));
  reader.push(joined.subarray(cut2));
  assert.equal(errors.length, 1);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].extra, "Привет мир");
  assert.equal(messages[1].type, "ready");
});
test("bridge spawns with expected argv and no token in env, then waits for ready", async () => {
  const { handle, child, spawnCalls } = await startFakeBridge();
  try {
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].binary, "/fake/capsule-binary");
    assert.deepEqual(spawnCalls[0].args, [
      "--position",
      "top-center",
      "--theme",
      "system",
      "--max-width",
      "460",
    ]);
    assert.equal(spawnCalls[0].options.env.BRAID_CAPSULE_NO_SHOW, "1");
    assert.equal(spawnCalls[0].options.env.BRAID_CAPSULE_TOKEN, undefined);
    assert.equal(
      spawnCalls[0].args.some((arg) => arg.toLowerCase().includes("token")),
      false,
    );
    child.sendStdout(READY_LINE);
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.equal(ready.policy, "accessory");
  } finally {
    await handle.stop();
  }
});
test("bridge polls without overlap, dedupes state lines and pushes on demand", async () => {
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  const getState = async () => {
    calls++;
    active++;
    maxActive = Math.max(maxActive, active);
    await sleep(45);
    active--;
    return {
      voice: { running: true, listening: true, connection: "local" },
    };
  };
  const { handle, child } = await startFakeBridge({
    getState,
    pollMs: 12,
    bubbleTtlMs: 6000,
  });
  try {
    child.sendStdout(READY_LINE);
    await handle.ready;
    await waitFor(() => calls >= 3, 1200);
    assert.equal(maxActive, 1);
    assert.ok(calls >= 2);
    await waitFor(() => child.stateLines().length === 1, 600);
    await sleep(40);
    assert.equal(child.stateLines().length, 1);
    assert.equal(child.stateLines()[0].state.state, "listening_local");
  } finally {
    await handle.stop();
  }
});
test("pushSnapshot pushes immediately when the view model changes", async () => {
  const { handle, child } = await startFakeBridge({
    getState: async () => ({}),
    pollMs: 5000,
  });
  try {
    child.sendStdout(READY_LINE);
    await handle.ready;
    await waitFor(() => child.stateLines().length === 1, 600);
    assert.equal(child.stateLines()[0].state.state, "ready");
    handle.pushSnapshot({
      run: {
        runId: "r1",
        status: "running",
        goal: "Open DOSBox",
        stepCount: 2,
      },
    });
    const lines = child.stateLines();
    assert.equal(lines.length, 2);
    const working = lines[1].state;
    assert.equal(working.state, "working");
    assert.equal(working.label, "Open DOSBox");
    assert.equal(working.sublabel, "Step 2");
    assert.ok(working.activeButtons.includes("stop_action"));
    const again = handle.pushState({
      run: {
        runId: "r1",
        status: "running",
        goal: "Open DOSBox",
        stepCount: 2,
      },
    });
    assert.equal(again.state, "working");
    assert.equal(child.stateLines().length, 2);
  } finally {
    await handle.stop();
  }
});
test("fold and unfold stay local and emit updated state without onCommand", async () => {
  let commandCalls = 0;
  const getState = async () => ({
    run: { status: "running", goal: "Open Calculator", stepCount: 1 },
  });
  const { handle, child } = await startFakeBridge({
    getState,
    onCommand: async () => {
      commandCalls++;
      return { ok: true };
    },
    pollMs: 5000,
  });
  try {
    child.sendStdout(READY_LINE);
    await handle.ready;
    await waitFor(() => child.stateLines().length >= 1, 600);
    const initial = child.stateLines().at(-1).state;
    assert.deepEqual(initial.activeButtons, ["stop_action", "fold"]);
    child.sendStdout({ type: "command", cmd: "fold", id: 1 });
    await waitFor(
      () => child.stateLines().at(-1).state.activeButtons.includes("unfold"),
      600,
    );
    const folded = child.stateLines().at(-1).state;
    assert.deepEqual(folded.activeButtons, ["stop_action", "unfold"]);
    assert.equal(folded.folded, true);
    child.sendStdout({ type: "command", cmd: "unfold", id: 2 });
    await waitFor(
      () => child.stateLines().at(-1).state.activeButtons.includes("fold"),
      600,
    );
    assert.equal(commandCalls, 0);
    assert.equal(handle.folded, false);
  } finally {
    await handle.stop();
  }
});
test("allow with matching confirmId calls onCommand once despite duplicate clicks", async () => {
  let release;
  const pendingCommand = new Promise((resolve) => {
    release = resolve;
  });
  const calls = [];
  let snapshot = { pendingConfirm: CONFIRM_PENDING };
  const getState = async () => snapshot;
  const { handle, child } = await startFakeBridge({
    getState,
    pollMs: 5000,
    onCommand: async (cmd, meta) => {
      calls.push({ cmd, meta });
      await pendingCommand;
      return { ok: true };
    },
  });
  try {
    child.sendStdout(READY_LINE);
    await handle.ready;
    await waitFor(() => child.stateLines().length >= 1, 600);
    assert.equal(child.stateLines()[0].state.state, "confirm");
    child.sendStdout({
      type: "command",
      cmd: "allow",
      id: 1,
      confirmId: CONFIRM_PENDING.confirmId,
    });
    child.sendStdout({
      type: "command",
      cmd: "allow",
      id: 2,
      confirmId: CONFIRM_PENDING.confirmId,
    });
    await waitFor(() => calls.length === 1, 600);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, "allow");
    assert.equal(calls[0].meta.confirmId, CONFIRM_PENDING.confirmId);
    assert.equal(typeof calls[0].meta.nowMs, "number");
    const busy = child.stateLines().find((m) => m.state.busy === true);
    assert.ok(busy);
    assert.equal(busy.state.label, "Confirming...");
    assert.deepEqual(busy.state.activeButtons, []);
    await sleep(60);
    assert.equal(calls.length, 1);
    snapshot = { voice: { running: false } };
    release({ ok: true });
    await waitFor(() => child.stateLines().at(-1).state.state === "ready", 800);
    const restored = child.stateLines().at(-1).state;
    assert.deepEqual(restored.activeButtons, ["toggle_voice"]);
  } finally {
    await handle.stop();
  }
});
test("stale confirmId never reaches onCommand and logs the refusal", async () => {
  let commandCalls = 0;
  const getState = async () => ({ pendingConfirm: CONFIRM_PENDING });
  const { handle, child, logs } = await startFakeBridge({
    getState,
    pollMs: 5000,
    onCommand: async () => {
      commandCalls++;
      return { ok: true };
    },
  });
  try {
    child.sendStdout(READY_LINE);
    await handle.ready;
    await waitFor(() => child.stateLines().length >= 1, 600);
    child.sendStdout({
      type: "command",
      cmd: "allow",
      id: 1,
      confirmId: "confirm-bbbbbbbbbbbbbbbb",
    });
    await waitFor(
      () => logs.some((entry) => entry.event === "capsule_stale_confirm"),
      600,
    );
    await sleep(50);
    assert.equal(commandCalls, 0);
    assert.ok(logs.some((entry) => entry.event === "capsule_stale_confirm"));
    child.sendStdout({ type: "command", cmd: "allow", id: 2 });
    await sleep(60);
    assert.equal(commandCalls, 1);
  } finally {
    await handle.stop();
  }
});
test("allow with no active confirm is refused as stale", async () => {
  let commandCalls = 0;
  const getState = async () => ({ voice: { running: false } });
  const { handle, child, logs } = await startFakeBridge({
    getState,
    pollMs: 5000,
    onCommand: async () => {
      commandCalls++;
      return { ok: true };
    },
  });
  try {
    child.sendStdout(READY_LINE);
    await handle.ready;
    await waitFor(() => child.stateLines().length >= 1, 600);
    child.sendStdout({
      type: "command",
      cmd: "deny",
      id: 3,
      confirmId: "confirm-cccccccccccccccc",
    });
    await waitFor(
      () => logs.some((entry) => entry.event === "capsule_stale_confirm"),
      600,
    );
    assert.equal(commandCalls, 0);
  } finally {
    await handle.stop();
  }
});
test("failed command sends a human toast and refreshes state", async () => {
  let snapshot = { pendingConfirm: CONFIRM_PENDING };
  const getState = async () => snapshot;
  const { handle, child } = await startFakeBridge({
    getState,
    pollMs: 5000,
    onCommand: async () => {
      snapshot = { voice: { running: false } };
      return { ok: false, reason: "confirmation_expired" };
    },
  });
  try {
    child.sendStdout(READY_LINE);
    await handle.ready;
    await waitFor(() => child.stateLines().length >= 1, 600);
    child.sendStdout({
      type: "command",
      cmd: "allow",
      id: 1,
      confirmId: CONFIRM_PENDING.confirmId,
    });
    await waitFor(() => child.outLines().some((m) => m.type === "toast"), 800);
    const toast = child.outLines().find((m) => m.type === "toast");
    assert.equal(toast.tone, "warn");
    assert.equal(toast.text, "Confirmation expired");
    await waitFor(() => child.stateLines().at(-1).state.state === "ready", 600);
    assert.deepEqual(child.stateLines().at(-1).state.activeButtons, [
      "toggle_voice",
    ]);
  } finally {
    await handle.stop();
  }
});
test("thrown onCommand sends toast and restores state", async () => {
  let snapshot = { pendingConfirm: CONFIRM_PENDING };
  const getState = async () => snapshot;
  const { handle, child } = await startFakeBridge({
    getState,
    pollMs: 5000,
    onCommand: async () => {
      snapshot = { voice: { running: false } };
      throw new Error("boom");
    },
  });
  try {
    child.sendStdout(READY_LINE);
    await handle.ready;
    await waitFor(() => child.stateLines().length >= 1, 600);
    child.sendStdout({
      type: "command",
      cmd: "allow",
      id: 1,
      confirmId: CONFIRM_PENDING.confirmId,
    });
    await waitFor(() => child.outLines().some((m) => m.type === "toast"), 800);
    const toast = child.outLines().find((m) => m.type === "toast");
    assert.equal(toast.text, "Command failed");
    await waitFor(() => child.stateLines().at(-1).state.state === "ready", 600);
  } finally {
    await handle.stop();
  }
});
test("unknown command sends toast and never calls onCommand", async () => {
  let commandCalls = 0;
  const { handle, child } = await startFakeBridge({
    getState: async () => ({}),
    pollMs: 5000,
    onCommand: async () => {
      commandCalls++;
      return { ok: true };
    },
  });
  try {
    child.sendStdout(READY_LINE);
    await handle.ready;
    await waitFor(() => child.stateLines().length >= 1, 600);
    child.sendStdout({ type: "command", cmd: "self_destruct", id: 1 });
    await waitFor(() => child.outLines().some((m) => m.type === "toast"), 600);
    assert.equal(commandCalls, 0);
    const toast = child.outLines().find((m) => m.type === "toast");
    assert.equal(toast.text, "Unknown command");
  } finally {
    await handle.stop();
  }
});
test("stdin errors and malformed stdout lines do not crash the bridge", async () => {
  const commandCalls = [];
  const { handle, child, logs } = await startFakeBridge({
    getState: async () => ({}),
    pollMs: 5000,
    onCommand: async (cmd) => {
      commandCalls.push(cmd);
      return { ok: true };
    },
  });
  try {
    child.sendStdout(READY_LINE);
    await handle.ready;
    await waitFor(() => child.stateLines().length >= 1, 600);
    child.stdin.emit("error", new Error("EPIPE"));
    child.stdout.emit("error", new Error("stream break"));
    child.sendStdout("this is not json");
    child.sendStdout({ type: "command", cmd: "toggle_voice", id: 7 });
    await waitFor(() => commandCalls.length === 1, 600);
    assert.deepEqual(commandCalls, ["toggle_voice"]);
    assert.ok(logs.some((entry) => entry.event === "capsule_stdout_malformed"));
  } finally {
    await handle.stop();
  }
});
test("stop is idempotent, escalates signals, and cleans process listeners", async () => {
  const baseline = process.listenerCount("exit");
  const child = makeFakeChild();
  const { handle } = await startFakeBridge({
    child,
    getState: async () => ({}),
    pollMs: 50,
    stopGraceMs: 20,
    killGraceMs: 20,
  });
  child.sendStdout(READY_LINE);
  await handle.ready;
  const first = await handle.stop();
  const second = await handle.stop();
  assert.equal(first.stopped, true);
  assert.equal(second.stopped, true);
  assert.equal(child.stdinEnded, true);
  assert.ok(child.kills.includes("SIGTERM"));
  assert.ok(child.kills.includes("SIGKILL"));
  assert.equal(process.listenerCount("exit"), baseline);
});
test("stop resolves cleanly when the child exits on stdin end", async () => {
  const child = makeFakeChild({ autoExitOnStdinEnd: true });
  const { handle } = await startFakeBridge({
    child,
    getState: async () => ({}),
    pollMs: 5000,
    stopGraceMs: 200,
    killGraceMs: 50,
  });
  child.sendStdout(READY_LINE);
  await handle.ready;
  const result = await handle.stop();
  assert.equal(result.stopped, true);
  assert.deepEqual(child.kills, []);
});
test("child exit before ready rejects handle.ready without hanging", async () => {
  const child = makeFakeChild();
  const { handle } = await startFakeBridge({
    child,
    getState: async () => ({}),
    readyTimeoutMs: 5000,
  });
  child.stdout.write("stderr-free early death\n");
  setTimeout(() => child.emitExit(3, null), 10);
  await assert.rejects(handle.ready, /child exited before ready/);
  const stopped = await handle.stop();
  assert.equal(stopped.stopped, true);
  assert.equal(handle.status().running, false);
});
test("ready timeout rejects and terminates the child", async () => {
  const child = makeFakeChild();
  const { handle } = await startFakeBridge({
    child,
    getState: async () => ({}),
    readyTimeoutMs: 30,
  });
  await assert.rejects(handle.ready, /no ready line within 30ms/);
  assert.ok(child.kills.includes("SIGTERM"));
  await handle.stop();
});
// Real Swift binary integration tests: every spawn runs with
// BRAID_CAPSULE_NO_SHOW=1 so no window is ever ordered on screen.
const swiftCacheRoot = mkdtempSync(join(tmpdir(), "capsule-swift-test-"));
after(() => rmSync(swiftCacheRoot, { recursive: true, force: true }));
const READY_VIEW = {
  state: "ready",
  label: "Ready",
  sublabel: "",
  detail: "",
  fullDetail: "",
  activeButtons: ["toggle_voice"],
  confirmId: null,
  expiresAtMs: null,
  voiceRunning: false,
  badgeTone: "neutral",
  bubble: null,
  folded: false,
};
function confirmView(overrides = {}) {
  const base = {
    state: "confirm",
    label: "Confirm action",
    sublabel: "Expires 20s",
    detail: "Run this shell command? ls -la /tmp",
    fullDetail: "Run this shell command? ls -la /tmp",
    activeButtons: ["allow", "deny", "fold"],
    confirmId: "cfm-1",
    expiresAtMs: Date.now() + 20000,
    voiceRunning: false,
    badgeTone: "blue",
    bubble: null,
    folded: false,
  };
  return { ...base, ...overrides };
}
let swiftBinaryPromise = null;
function swiftBinary() {
  if (!swiftBinaryPromise) {
    swiftBinaryPromise = Promise.resolve().then(
      () => ensureCapsuleBinary({ cacheRoot: swiftCacheRoot }).binary,
    );
  }
  return swiftBinaryPromise;
}
function spawnSwift(binary) {
  const child = spawn(binary, [], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, BRAID_CAPSULE_NO_SHOW: "1" },
  });
  child.stdoutLines = [];
  let buffer = "";
  let waiters = [];
  child.stderrText = "";
  child.stderr.on("data", (chunk) => {
    child.stderrText += String(chunk);
  });
  child.stdout.on("data", (chunk) => {
    buffer += String(chunk);
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
      if (!line.trim()) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      child.stdoutLines.push(parsed);
      const matching = waiters.filter((w) => w.pred(parsed));
      waiters = waiters.filter((w) => !matching.includes(w));
      for (const waiter of matching) waiter.resolve(parsed);
    }
  });
  child.waitLine = (pred, timeoutMs = 5000) =>
    new Promise((resolve, reject) => {
      const existing = child.stdoutLines.find(pred);
      if (existing) {
        resolve(existing);
        return;
      }
      const waiter = { pred, resolve };
      waiters.push(waiter);
      const timer = setTimeout(() => {
        waiters = waiters.filter((w) => w !== waiter);
        reject(
          new Error(
            `timed out waiting for capsule line; stderr=${child.stderrText}`,
          ),
        );
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
    });
  child.exited = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  child.send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
  return child;
}
function pidGone(pid) {
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err.code === "ESRCH") return true;
  }
  const ps = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
    encoding: "utf8",
  });
  if (ps.status !== 0) return true;
  const stat = String(ps.stdout ?? "").trim();
  return stat === "" || stat.startsWith("Z");
}
test(
  "real Swift binary compiles once and runs the headless protocol smoke",
  { timeout: 180000 },
  async () => {
    if (process.platform !== "darwin") return;
    const probe = spawnSync("swiftc", ["--version"], { encoding: "utf8" });
    if (probe.error || probe.status !== 0) return;
    const built = ensureCapsuleBinary({ cacheRoot: swiftCacheRoot });
    assert.equal(built.compiled, true);
    assert.match(built.binary, /capsule-[0-9a-f]{16}$/);
    assert.equal(existsSync(built.binary), true);
    const cached = ensureCapsuleBinary({ cacheRoot: swiftCacheRoot });
    assert.equal(cached.compiled, false);
    assert.equal(cached.binary, built.binary);
    const child = spawnSwift(built.binary);
    try {
      const ready = await child.waitLine((l) => l.type === "ready", 10000);
      assert.equal(ready.protocol, 1);
      assert.equal(ready.policy, "accessory");
      assert.equal(ready.noShow, true);
      process.kill(child.pid, 0);
      const states = [
        READY_VIEW,
        confirmView({
          sublabel: "Expires 18s",
          detail: "Открыть файл? Команда: ls -la /tmp",
          fullDetail: "Открыть файл? Команда: ls -la /tmp",
          confirmId: "cfm-1",
          expiresAtMs: Date.now() + 18000,
        }),
        {
          state: "takeover",
          label: "You have control",
          sublabel: "Paused",
          detail: "Agent paused while you use the computer.",
          fullDetail: "goal text",
          activeButtons: ["resume", "stop_action"],
          confirmId: null,
          expiresAtMs: null,
          voiceRunning: false,
          badgeTone: "blue",
          bubble: null,
          folded: false,
        },
      ];
      for (const state of states) {
        child.send({ type: "state", state });
        await sleep(120);
        assert.equal(child.exitCode, null);
      }
      child.send({ type: "stop" });
      const exited = await Promise.race([
        child.exited,
        sleep(4000).then(() => ({ timeout: true })),
      ]);
      assert.equal(exited.timeout, undefined);
      assert.equal(exited.code, 0);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  },
);
test(
  "stdin EOF exits the capsule within 2000ms with and without confirm state",
  { timeout: 60000 },
  async () => {
    if (process.platform !== "darwin") return;
    const binary = await swiftBinary();
    for (const withConfirm of [false, true]) {
      const child = spawnSwift(binary);
      try {
        await child.waitLine((l) => l.type === "ready", 10000);
        if (withConfirm) {
          child.send({
            type: "state",
            state: confirmView({ confirmId: "cfm-eof" }),
          });
          await sleep(120);
        }
        const started = Date.now();
        child.stdin.end();
        const result = await Promise.race([
          child.exited,
          sleep(2000).then(() => ({ timeout: true })),
        ]);
        const elapsed = Date.now() - started;
        assert.equal(
          result.timeout,
          undefined,
          `EOF exit timed out after ${elapsed}ms withConfirm=${withConfirm}`,
        );
        assert.equal(result.code, 0);
        assert.ok(elapsed < 2000);
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
      }
    }
  },
);
test(
  "parent-death ppid guard exits an orphan capsule within 5 seconds",
  { timeout: 30000 },
  async () => {
    if (process.platform !== "darwin") return;
    const binary = await swiftBinary();
    const dir = mkdtempSync(join(tmpdir(), "capsule-fifo-"));
    const fifo = join(dir, "stdin.fifo");
    execFileSync("mkfifo", [fifo]);
    const holderScript = `const fs=require("fs");fs.openSync(${JSON.stringify(
      fifo,
    )},"w");fs.writeSync(1,"WRITER_OPEN\\n");setInterval(()=>{},1000);`;
    const holder = spawn(process.execPath, ["-e", holderScript], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let capsulePid = null;
    try {
      const midScript = `const {spawn}=require("child_process");const fs=require("fs");const bin=process.argv[1];const fifo=process.argv[2];const fd=fs.openSync(fifo,fs.constants.O_RDONLY);const c=spawn(bin,[],{stdio:[fd,"pipe","pipe"],env:{...process.env,BRAID_CAPSULE_NO_SHOW:"1"}});c.stdout.once("data",()=>{fs.writeSync(1,"CAPSULE_PID="+c.pid+"\\n");process.exit(0);});setTimeout(()=>process.exit(0),10000);`;
      const mid = spawn(process.execPath, ["-e", midScript, binary, fifo], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let midOut = "";
      mid.stdout.on("data", (chunk) => {
        midOut += String(chunk);
      });
      const midExited = new Promise((resolve) => {
        mid.once("exit", resolve);
      });
      const deadline = Date.now() + 8000;
      while (capsulePid === null && Date.now() < deadline) {
        const match = /CAPSULE_PID=(\d+)/.exec(midOut);
        if (match) capsulePid = Number(match[1]);
        else await sleep(20);
      }
      assert.notEqual(capsulePid, null, "intermediate never printed pid");
      await midExited;
      const exitDeadline = Date.now() + 5000;
      let gone = false;
      while (Date.now() < exitDeadline) {
        if (pidGone(capsulePid)) {
          gone = true;
          break;
        }
        await sleep(100);
      }
      assert.equal(
        gone,
        true,
        `capsule pid ${capsulePid} still alive after its parent exited`,
      );
    } finally {
      try {
        holder.kill("SIGKILL");
      } catch {
        // Holder already gone.
      }
      if (capsulePid !== null && !pidGone(capsulePid)) {
        try {
          process.kill(capsulePid, "SIGKILL");
        } catch {
          // Orphan already gone.
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
test(
  "confirm test_click emits allow once, blocks while busy, then emits deny",
  { timeout: 60000 },
  async () => {
    if (process.platform !== "darwin") return;
    const binary = await swiftBinary();
    const child = spawnSwift(binary);
    try {
      await child.waitLine((l) => l.type === "ready", 10000);
      const confirmState = confirmView();
      child.send({ type: "state", state: confirmState });
      await sleep(80);
      child.send({ type: "test_click", button: "allow" });
      child.send({ type: "test_click", button: "allow" });
      const first = await child.waitLine((l) => l.type === "command", 3000);
      assert.equal(first.cmd, "allow");
      assert.equal(first.confirmId, "cfm-1");
      assert.equal(typeof first.id, "number");
      await sleep(150);
      assert.equal(
        child.stdoutLines.filter((l) => l.type === "command").length,
        1,
      );
      child.send({
        type: "state",
        state: {
          ...confirmState,
          busy: true,
          label: "Confirming...",
          activeButtons: [],
        },
      });
      await sleep(60);
      child.send({ type: "test_click", button: "allow" });
      await sleep(120);
      assert.equal(
        child.stdoutLines.filter((l) => l.type === "command").length,
        1,
      );
      child.send({ type: "state", state: confirmState });
      await sleep(60);
      child.send({ type: "test_click", button: "deny" });
      const second = await child.waitLine(
        (l) => l.type === "command" && l.cmd === "deny",
        3000,
      );
      assert.equal(second.confirmId, "cfm-1");
      assert.ok(second.id > first.id);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  },
);
