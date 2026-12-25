import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

import { mapAxNode, perceiveLive } from "../adapters.mjs";
import { runPerceive } from "../cli.mjs";
import {
  ensureOcrBinary,
  perceiveBatchPersistent,
} from "../perception/perception.mjs";
import {
  OcrHelperError,
  createPersistentOcrRunner,
} from "../perception/ocr-helper.mjs";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const CONTROLLER_DIR = join(TEST_DIR, "..");
const PERCEPTION_DIR = join(CONTROLLER_DIR, "perception");
const FIXTURE_DIR = join(PERCEPTION_DIR, "fixtures");
const CLI_PATH = join(CONTROLLER_DIR, "cli.mjs");
const SETTINGS_PNG = join(FIXTURE_DIR, "settings-640x400.png");
const CONFIRM_PNG = join(FIXTURE_DIR, "confirm-640x400.png");
const DENSE_PNG = join(FIXTURE_DIR, "dense-1280x800.png");
const HELPER_MODULE = pathToFileURL(
  join(PERCEPTION_DIR, "ocr-helper.mjs"),
).href;

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "jev-ocr-persistent-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

async function waitFor(predicate, timeoutMs = 1500, stepMs = 15) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, stepMs));
  }
  return predicate();
}

const FAKE_HELPER_SOURCE = `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const CONFIG = __CONFIG__;
if (CONFIG.spawnLog) fs.appendFileSync(CONFIG.spawnLog, process.pid + "\\n");
if (CONFIG.pidFile) {
  try { fs.writeFileSync(CONFIG.pidFile, String(process.pid)); } catch {}
}
let spawnIndex = 1;
if (CONFIG.countFile) {
  let prev = 0;
  try { prev = parseInt(fs.readFileSync(CONFIG.countFile, "utf8"), 10) || 0; } catch {}
  spawnIndex = prev + 1;
  fs.writeFileSync(CONFIG.countFile, String(spawnIndex));
}
if (
  CONFIG.exitOnSpawn === "always" ||
  (Array.isArray(CONFIG.exitOnSpawn) && CONFIG.exitOnSpawn.includes(spawnIndex))
) {
  process.exit(7);
}
function payloadFor(req) {
  const rawPath = String(req.path || "image.png");
  const base = path.basename(rawPath);
  if (rawPath.includes("bad")) {
    return { ok: false, error: "cannot read file at " + rawPath };
  }
  const dense = base.includes("dense");
  return {
    ok: true,
    width: dense ? 1280 : 640,
    height: dense ? 800 : 400,
    ms: 7.5,
    lines: [
      {
        text: "Fake " + base,
        confidence: 0.9,
        bbox: { x: 0.1, y: 0.1, w: 0.4, h: 0.1 },
      },
    ],
  };
}
const splitQueue = [];
let splitBusy = false;
function pumpSplit() {
  if (splitBusy || !splitQueue.length) return;
  splitBusy = true;
  const line = splitQueue.shift();
  const mid = Math.max(1, Math.floor(line.length / 2));
  process.stdout.write(line.slice(0, mid));
  setTimeout(() => {
    process.stdout.write(line.slice(mid));
    splitBusy = false;
    pumpSplit();
  }, 15);
}
function send(obj, split) {
  const line = JSON.stringify(obj) + "\\n";
  if (split) {
    splitQueue.push(line);
    pumpSplit();
  } else {
    process.stdout.write(line);
  }
}
let requestIndex = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (raw) => {
  const trimmed = raw.trim();
  if (!trimmed) return;
  requestIndex += 1;
  let req;
  try { req = JSON.parse(trimmed); } catch { req = { path: trimmed }; }
  const id = req.id;
  if (CONFIG.exitOnFirstLine && spawnIndex === 1) process.exit(7);
  const base = payloadFor(req);
  const response =
    id === undefined
      ? base
      : { id: CONFIG.tamperId ? String(id) + "-tampered" : id, ...base };
  if (CONFIG.wrongShape) {
    send({ id: id === undefined ? "none" : id, ok: true, width: 640, height: 400, ms: 1 }, false);
    return;
  }
  if (CONFIG.splitChunks) {
    send(response, true);
    return;
  }
  if (CONFIG.reverse) {
    const delay = requestIndex === 1 ? 60 : 10;
    setTimeout(() => send(response, false), delay);
    return;
  }
  send(response, false);
});
rl.on("close", () => process.exit(0));
`;

function makeFakeHelper(
  dir,
  { config = {}, name = "fake-ocr", script = null } = {},
) {
  const binary = join(dir, name);
  const spawnLog = join(dir, `${name}.spawns`);
  const countFile = join(dir, `${name}.count`);
  const pidFile = join(dir, `${name}.pid`);
  const merged = { spawnLog, countFile, pidFile, ...config };
  const source = (script ?? FAKE_HELPER_SOURCE).replace(
    "__CONFIG__",
    JSON.stringify(merged),
  );
  writeFileSync(binary, source);
  chmodSync(binary, 0o755);
  return { binary, spawnLog, countFile, pidFile };
}

function spawnCount(spawnLog) {
  try {
    return readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

let cachedRealBinary;
function realBinaryOrSkip(t) {
  if (process.platform !== "darwin") {
    t.skip("macOS-only OCR helper; skipped on " + process.platform);
    return null;
  }
  if (cachedRealBinary === undefined) {
    const probe = spawnSync("swiftc", ["--version"], { encoding: "utf8" });
    if (probe.error || probe.status !== 0) cachedRealBinary = null;
    else cachedRealBinary = ensureOcrBinary().binary;
  }
  if (!cachedRealBinary) {
    t.skip("swiftc not available; real OCR helper tests skipped");
    return null;
  }
  return cachedRealBinary;
}

function tempEnv(dir, extra = {}) {
  const env = { ...process.env, BRAID_HOME: dir, ...extra };
  delete env.JEV_CONTROLLER_CONFIG;
  delete env.JEV_CONTROLLER_OCR_MODE;
  delete env.JEV_CONTROLLER_OCR_LANGUAGES;
  delete env.JEV_CONTROLLER_OCR_PERSISTENT;
  return env;
}

test("persistent runner shares one spawn, serializes concurrent calls and correlates out-of-order responses", async (t) => {
  const dir = tempDir(t);
  const { binary, spawnLog } = makeFakeHelper(dir, {
    config: { reverse: true },
  });
  const runner = createPersistentOcrRunner({ binary, idleTimeoutMs: 0 });
  const [first, second] = await Promise.all([
    runner.run([SETTINGS_PNG, DENSE_PNG], { fast: true }),
    runner.run([CONFIRM_PNG], { fast: true }),
  ]);
  assert.equal(first.length, 2);
  assert.deepEqual(
    first.map((item) => item.path),
    [SETTINGS_PNG, DENSE_PNG],
  );
  assert.deepEqual(
    first.map((item) => item.lines[0].text),
    ["Fake settings-640x400.png", "Fake dense-1280x800.png"],
  );
  assert.equal(first[1].width, 1280);
  assert.equal(second.length, 1);
  assert.equal(second[0].path, CONFIRM_PNG);
  assert.equal(second[0].lines[0].text, "Fake confirm-640x400.png");
  const info = runner.stats();
  assert.equal(info.spawns, 1);
  assert.equal(info.requests, 3);
  assert.equal(info.responses, 3);
  assert.equal(spawnCount(spawnLog), 1, "one helper process serves every call");
  await runner.close();
  assert.equal(runner.stats().active, false);
});

test("a helper error is a result in place and the resident process keeps serving the next call", async (t) => {
  const dir = tempDir(t);
  const { binary, spawnLog } = makeFakeHelper(dir);
  const runner = createPersistentOcrRunner({ binary, idleTimeoutMs: 0 });
  try {
    const withBad = await runner.run([SETTINGS_PNG, "/tmp/bad-missing.png"]);
    assert.equal(withBad[0].ok, true);
    assert.equal(withBad[1].ok, false);
    assert.equal(withBad[1].path, "/tmp/bad-missing.png");
    assert.match(withBad[1].error, /cannot read file/);
    assert.equal("lines" in withBad[1], false);
    const next = await runner.run([CONFIRM_PNG]);
    assert.equal(next[0].ok, true);
    assert.equal(next[0].lines[0].text, "Fake confirm-640x400.png");
    const info = runner.stats();
    assert.equal(info.spawns, 1, "error path did not spawn a new helper");
    assert.equal(info.errors, 1);
    assert.equal(info.crashes, 0);
    assert.equal(spawnCount(spawnLog), 1);
  } finally {
    await runner.close();
  }
});

test("partial lines split across stdout chunks are reassembled before parsing", async (t) => {
  const dir = tempDir(t);
  const { binary } = makeFakeHelper(dir, { config: { splitChunks: true } });
  const runner = createPersistentOcrRunner({ binary, idleTimeoutMs: 0 });
  try {
    const results = await runner.run([SETTINGS_PNG, CONFIRM_PNG], {
      fast: true,
    });
    assert.deepEqual(
      results.map((item) => item.lines[0].text),
      ["Fake settings-640x400.png", "Fake confirm-640x400.png"],
    );
    const info = runner.stats();
    assert.equal(info.protocolErrors, 0);
    assert.equal(info.responses, 2);
    assert.equal(info.spawns, 1);
  } finally {
    await runner.close();
  }
});

test("a helper that exits mid-run triggers one respawn and the call succeeds", async (t) => {
  const dir = tempDir(t);
  const { binary, spawnLog } = makeFakeHelper(dir, {
    config: { exitOnFirstLine: true },
  });
  const runner = createPersistentOcrRunner({ binary, idleTimeoutMs: 0 });
  try {
    const results = await runner.run([SETTINGS_PNG, CONFIRM_PNG], {
      fast: true,
    });
    assert.deepEqual(
      results.map((item) => item.ok),
      [true, true],
    );
    assert.deepEqual(
      results.map((item) => item.lines[0].text),
      ["Fake settings-640x400.png", "Fake confirm-640x400.png"],
    );
    const info = runner.stats();
    assert.equal(info.spawns, 2, "crashed child replaced by one respawn");
    assert.equal(info.respawns, 1);
    assert.ok(info.crashes >= 1);
    assert.equal(spawnCount(spawnLog), 2);
  } finally {
    await runner.close();
  }
});

test("a helper that crashes on every spawn surfaces the error after one respawn", async (t) => {
  const dir = tempDir(t);
  const { binary } = makeFakeHelper(dir, {
    config: { exitOnSpawn: "always" },
  });
  const runner = createPersistentOcrRunner({ binary, idleTimeoutMs: 0 });
  try {
    await assert.rejects(
      () => runner.run([SETTINGS_PNG]),
      (err) => err instanceof OcrHelperError && /OCR helper/.test(err.message),
    );
    const info = runner.stats();
    assert.equal(info.spawns, 2);
    assert.equal(info.respawns, 1);
    assert.ok(info.crashes >= 1);
  } finally {
    await runner.close();
  }
});

test("close terminates the child, clears the idle timer, and idle timeout closes an unused child", async (t) => {
  const dir = tempDir(t);
  const { binary } = makeFakeHelper(dir);
  const runner = createPersistentOcrRunner({ binary, idleTimeoutMs: 120 });
  const results = await runner.run([SETTINGS_PNG]);
  assert.equal(results[0].ok, true);
  const pid = runner.stats().pid;
  assert.equal(pidAlive(pid), true);
  await runner.close();
  assert.equal(runner.stats().active, false);
  assert.equal(runner.stats().pid, null);
  assert.equal(
    await waitFor(() => !pidAlive(pid), 800),
    true,
    "close reaped the child",
  );
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 180));
  assert.equal(
    runner.stats().idleCloses,
    0,
    "close cleared the idle timer before it could fire",
  );

  const idleRunner = createPersistentOcrRunner({
    binary,
    idleTimeoutMs: 80,
  });
  try {
    const first = await idleRunner.run([SETTINGS_PNG]);
    assert.equal(first[0].ok, true);
    const idlePid = idleRunner.stats().pid;
    const closed = await waitFor(
      () => idleRunner.stats().idleCloses === 1 && !idleRunner.stats().active,
      1500,
    );
    assert.equal(closed, true, "idle timeout closed the unused helper");
    assert.equal(await waitFor(() => !pidAlive(idlePid), 800), true);
  } finally {
    await idleRunner.close();
  }
});

test("an idle runner does not keep the host process alive", async (t) => {
  const dir = tempDir(t);
  const { binary } = makeFakeHelper(dir);
  const scriptPath = join(dir, "host.mjs");
  writeFileSync(
    scriptPath,
    `import { createPersistentOcrRunner } from ${JSON.stringify(HELPER_MODULE)};
const runner = createPersistentOcrRunner({ binary: ${JSON.stringify(binary)} });
const results = await runner.run([${JSON.stringify(SETTINGS_PNG)}], { fast: true });
console.log(JSON.stringify({ ok: results[0].ok, pid: runner.stats().pid }));
`,
  );
  const child = spawn(process.execPath, [scriptPath], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolvePromise) => {
    child.on("exit", (code, signal) => resolvePromise({ code, signal }));
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 4000);
  const outcome = await exited;
  clearTimeout(timer);
  assert.equal(outcome.code, 0, stderr);
  const payload = JSON.parse(stdout.trim());
  assert.equal(payload.ok, true);
  assert.equal(await waitFor(() => !pidAlive(payload.pid), 1500), true);
});

test("the child key includes options and the binary mtime, so both force a respawn", async (t) => {
  const dir = tempDir(t);
  const { binary, spawnLog } = makeFakeHelper(dir);
  const runner = createPersistentOcrRunner({ binary, idleTimeoutMs: 0 });
  try {
    await runner.run([SETTINGS_PNG], { fast: true });
    assert.equal(runner.stats().spawns, 1);
    await runner.run([SETTINGS_PNG], { fast: true });
    assert.equal(runner.stats().spawns, 1, "same key reuses the process");
    await runner.run([SETTINGS_PNG], { fast: false });
    assert.equal(
      runner.stats().spawns,
      2,
      "mode change spawns a process keyed to the new options",
    );
    await runner.run([SETTINGS_PNG], { fast: false });
    assert.equal(runner.stats().spawns, 2);
    const future = new Date(Date.now() + 5000);
    utimesSync(binary, future, future);
    await runner.run([SETTINGS_PNG], { fast: false });
    assert.equal(
      runner.stats().spawns,
      3,
      "binary mtime change forces a new keyed child",
    );
    assert.equal(spawnCount(spawnLog), 3);
  } finally {
    await runner.close();
  }
});

test("planted tamper: broken id correlation reddens the correlation check while the healthy helper passes", async (t) => {
  const dir = tempDir(t);
  const healthy = makeFakeHelper(dir, {
    name: "healthy-ocr",
    config: { reverse: true },
  });
  const runner = createPersistentOcrRunner({
    binary: healthy.binary,
    idleTimeoutMs: 0,
  });
  const results = await runner.run([SETTINGS_PNG, DENSE_PNG], { fast: true });
  assert.deepEqual(
    results.map((item) => item.lines[0].text),
    ["Fake settings-640x400.png", "Fake dense-1280x800.png"],
    "healthy out-of-order responses stay correlated to their paths",
  );
  assert.equal(runner.stats().spawns, 1);
  await runner.close();

  const tampered = makeFakeHelper(dir, {
    name: "tampered-ocr",
    config: { tamperId: true },
  });
  const tamperedRunner = createPersistentOcrRunner({
    binary: tampered.binary,
    idleTimeoutMs: 0,
  });
  await assert.rejects(
    () => tamperedRunner.run([SETTINGS_PNG]),
    (err) =>
      err instanceof OcrHelperError &&
      /did not match a pending request/.test(err.message),
  );
  assert.ok(tamperedRunner.stats().protocolErrors >= 1);
  await tamperedRunner.close();

  const wrongShape = makeFakeHelper(dir, {
    name: "wrong-shape-ocr",
    config: { wrongShape: true },
  });
  const shapeRunner = createPersistentOcrRunner({
    binary: wrongShape.binary,
    idleTimeoutMs: 0,
  });
  await assert.rejects(
    () => shapeRunner.run([SETTINGS_PNG]),
    (err) =>
      err instanceof OcrHelperError &&
      /needs \{ ok: true, lines: \[\] \}/.test(err.message),
  );
  await shapeRunner.close();
});

test("runner rejects invalid paths and an empty run spawns nothing", async (t) => {
  const dir = tempDir(t);
  const { binary } = makeFakeHelper(dir);
  const runner = createPersistentOcrRunner({ binary, idleTimeoutMs: 0 });
  try {
    await assert.rejects(
      () => runner.run("not-an-array"),
      /paths must be an array/,
    );
    await assert.rejects(() => runner.run([""]), /non-empty strings/);
    assert.deepEqual(await runner.run([]), []);
    assert.equal(runner.stats().spawns, 0);
  } finally {
    await runner.close();
  }
});

test("perceiveBatchPersistent builds states over a resident runner and leaves a refused path stateless", async (t) => {
  const dir = tempDir(t);
  const { binary } = makeFakeHelper(dir);
  const runner = createPersistentOcrRunner({ binary, idleTimeoutMs: 0 });
  try {
    const { results } = await perceiveBatchPersistent(
      runner,
      [SETTINGS_PNG, "/tmp/bad-image.png"],
      { fast: true, app: "Settings", windowTitle: "Settings" },
    );
    assert.equal(results.length, 2);
    assert.equal(results[0].ok, true);
    assert.equal(results[0].state.app, "Settings");
    assert.ok(
      results[0].state.elements.some(
        (element) => element.label === "Fake settings-640x400.png",
      ),
    );
    assert.equal(results[1].ok, false);
    assert.equal("state" in results[1], false);
    assert.equal(runner.stats().spawns, 1);
  } finally {
    await runner.close();
  }
});

test("perceiveLive accepts a persistent runner handle for the OCR fallback and stays sync with injected ocr", async (t) => {
  const dir = tempDir(t);
  const { binary } = makeFakeHelper(dir);
  const runner = createPersistentOcrRunner({ binary, idleTimeoutMs: 0 });
  t.after(() => runner.close());
  const image = {
    path: SETTINGS_PNG,
    sha256: "a".repeat(64),
    mime: "image/png",
    width: 640,
    height: 400,
  };
  const nodes = [
    mapAxNode({ role: "button", label: "One", bbox: [0, 0, 10, 10] }),
  ];
  const capture = { capture: () => ({ image }) };
  const ax = {
    dump: () => ({
      app: "Demo",
      windowTitle: "Window",
      width: 640,
      height: 400,
      nodes,
    }),
  };
  const result = await perceiveLive({
    capture,
    ax,
    ocrRunner: runner,
    fast: true,
    seq: 4,
    ocrFallbackBelow: 5,
  });
  assert.equal(result.frame.seq, 4);
  assert.ok(result.timing.ocrMs >= 0);
  assert.ok(
    result.state.elements.some(
      (element) => element.label === "Fake settings-640x400.png",
    ),
  );
  assert.equal(runner.stats().spawns, 1);

  const sync = perceiveLive({
    capture,
    ax,
    ocr: () => ({
      width: 640,
      height: 400,
      lines: [
        {
          text: "Sync Line",
          confidence: 0.9,
          bbox: { x: 0.1, y: 0.1, w: 0.2, h: 0.1 },
        },
      ],
    }),
    seq: 5,
    ocrFallbackBelow: 5,
  });
  assert.equal(typeof sync.then, "undefined");
  assert.ok(
    sync.state.elements.some((element) => element.label === "Sync Line"),
  );
});

test("CLI perceive --batch selects the resident runner only with --persistent or config ocr.persistent, keeping the default per-call path", async (t) => {
  const binary = realBinaryOrSkip(t);
  if (!binary) return;
  const dir = tempDir(t);
  const env = tempEnv(dir);
  const fakesDir = join(dir, "fakes");
  mkdirSync(fakesDir, { recursive: true });
  const fs = makeFakeHelper(fakesDir, {});
  const calls = [];
  let runCalls = 0;
  const createRunner = () => {
    const runner = createPersistentOcrRunner({
      binary: fs.binary,
      idleTimeoutMs: 0,
    });
    calls.push(runner);
    return {
      run: (...args) => {
        runCalls += 1;
        return runner.run(...args);
      },
      close: () => runner.close(),
      stats: () => runner.stats(),
    };
  };
  const collect = () => {
    const lines = [];
    return { lines, log: (line) => lines.push(line) };
  };
  const baseArgs = ["--batch", `${SETTINGS_PNG},${CONFIRM_PNG}`, "--fast"];

  const defaultLog = collect();
  const defaultPayload = runPerceive(baseArgs, {
    env,
    log: defaultLog.log,
    createRunner,
  });
  assert.equal(defaultPayload.images, 2);
  assert.equal(calls.length, 0, "default config keeps the non-persistent path");
  assert.equal(runCalls, 0);

  const flagLog = collect();
  const flagPayload = await runPerceive([...baseArgs, "--persistent"], {
    env,
    log: flagLog.log,
    createRunner,
  });
  assert.equal(calls.length, 1);
  assert.equal(runCalls, 1, "the flag drives one resident run over the batch");
  assert.equal(flagPayload.images, 2);
  assert.equal(calls[0].stats().spawns, 1);
  assert.equal(calls[0].stats().closes, 1);

  mkdirSync(join(dir, "controller"), { recursive: true });
  writeFileSync(
    join(dir, "controller", "config.json"),
    JSON.stringify({ ocr: { persistent: true } }),
  );
  const configLog = collect();
  const configPayload = await runPerceive(baseArgs, {
    env,
    log: configLog.log,
    createRunner,
  });
  assert.equal(calls.length, 2, "config ocr.persistent selects the runner");
  assert.equal(runCalls, 2);
  assert.equal(configPayload.images, 2);
});

test("CLI perceive --batch --persistent matches non-persistent text output on the fixtures", (t) => {
  const binary = realBinaryOrSkip(t);
  if (!binary) return;
  const dir = tempDir(t);
  const env = tempEnv(dir);
  const batch = `${SETTINGS_PNG},${CONFIRM_PNG}`;
  const plain = spawnSync(
    process.execPath,
    [CLI_PATH, "perceive", "--batch", batch, "--fast"],
    { encoding: "utf8", env },
  );
  assert.equal(plain.status, 0, plain.stderr);
  const persistent = spawnSync(
    process.execPath,
    [CLI_PATH, "perceive", "--batch", batch, "--fast", "--persistent"],
    { encoding: "utf8", env },
  );
  assert.equal(persistent.status, 0, persistent.stderr);
  const a = JSON.parse(plain.stdout);
  const b = JSON.parse(persistent.stdout);
  assert.equal(a.images, b.images);
  for (let i = 0; i < a.results.length; i++) {
    assert.equal(a.results[i].path, b.results[i].path);
    assert.equal(a.results[i].ocrLines, b.results[i].ocrLines);
    assert.equal(a.results[i].elements, b.results[i].elements);
    assert.deepEqual(a.results[i].state, b.results[i].state);
  }
});

test("real ocr.swift --batch accepts framed requests with ids and per-request options beside plain paths", (t) => {
  const binary = realBinaryOrSkip(t);
  if (!binary) return;
  const input = [
    JSON.stringify({ id: "req-1", path: SETTINGS_PNG, fast: true }),
    CONFIRM_PNG,
    JSON.stringify({ id: "req-2", path: "/tmp/missing-image.png" }),
    "{not valid json",
  ].join("\n");
  const result = spawnSync(binary, ["--batch"], {
    encoding: "utf8",
    input: `${input}\n`,
  });
  assert.equal(result.status, 0, result.stderr);
  const rows = result.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(rows.length, 4);
  assert.equal(rows[0].id, "req-1");
  assert.equal(rows[0].ok, true);
  assert.equal(rows[0].width, 640);
  assert.equal(rows[0].height, 400);
  assert.ok(rows[0].lines.length > 0);
  assert.equal(
    "id" in rows[1],
    false,
    "plain path response keeps the legacy shape",
  );
  assert.equal(rows[1].ok, true);
  assert.ok(rows[1].lines.length > 0);
  assert.equal(rows[2].id, "req-2");
  assert.equal(rows[2].ok, false);
  assert.match(rows[2].error, /cannot read file/);
  assert.equal("id" in rows[3], false);
  assert.equal(rows[3].ok, false);
  assert.match(rows[3].error, /invalid request JSON/);
});

test("persistent runner over the real ocr.swift helper reuses one process and matches single-mode lines", async (t) => {
  const binary = realBinaryOrSkip(t);
  if (!binary) return;
  const runner = createPersistentOcrRunner({ binary, idleTimeoutMs: 0 });
  try {
    const first = await runner.run([SETTINGS_PNG, CONFIRM_PNG], {
      fast: true,
    });
    const second = await runner.run([DENSE_PNG], { fast: true });
    assert.deepEqual(
      first.map((item) => item.ok),
      [true, true],
    );
    assert.equal(second[0].ok, true);
    assert.equal(second[0].width, 1280);
    assert.equal(second[0].height, 800);
    const info = runner.stats();
    assert.equal(info.spawns, 1);
    assert.equal(info.responses, 3);
    assert.equal(info.protocolErrors, 0);
  } finally {
    await runner.close();
  }
});
