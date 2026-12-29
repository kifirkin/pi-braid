import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ADAPTERS_DIR,
  LiveAdapterError,
  adapterBinaryPath,
  createAxAdapter,
  createCaptureAdapter,
  createInputAdapter,
  createLiveSender,
  createThinTextVerifier,
  ensureAdapterBinary,
  mapAxNode,
  perceiveLive,
} from "../adapters.mjs";
import { runLive, runPerceive } from "../cli.mjs";
import {
  applyEnvOverrides,
  compileSafety,
  defaultConfig,
  validateConfig,
} from "../config.mjs";
import { createExecutor } from "../executor.mjs";
import { buildState } from "../perception/perception.mjs";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const MODULE_DIR = join(TEST_DIR, "..");
const FIXTURES = join(MODULE_DIR, "perception", "fixtures");
const DENSE_FIXTURE = join(FIXTURES, "dense-1280x800.png");

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "jev-live-adapters-test-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let swiftReady;
function requireSwift(t) {
  if (process.platform !== "darwin") {
    t.skip("macOS-only Swift helpers; skipped on " + process.platform);
    return false;
  }
  if (swiftReady === undefined) {
    const probe = spawnSync("swiftc", ["--version"], { encoding: "utf8" });
    swiftReady = !probe.error && probe.status === 0;
  }
  if (!swiftReady) {
    t.skip("swiftc not available; Swift helper tests skipped");
    return false;
  }
  return true;
}

function makeRun(handler) {
  const calls = [];
  const run = (call) => {
    calls.push(call);
    return handler(call);
  };
  run.calls = calls;
  return run;
}

function okJson(value) {
  return { status: 0, stdout: JSON.stringify(value), stderr: "" };
}

function captureJson(
  outPath,
  bytes,
  { width = 1280, height = 800, mode = "live" } = {},
) {
  return {
    width,
    height,
    bytes: bytes.length,
    ms: 1.5,
    sha256: sha256Hex(bytes),
    path: outPath,
    mode,
  };
}

// ── Swift helper compile and preflight gates ───────────────────────────────

test("the three Swift helpers compile with swiftc and cache by source sha", (t) => {
  if (!requireSwift(t)) return;
  for (const tool of ["capture", "ax", "input"]) {
    const path = adapterBinaryPath({ tool });
    assert.match(path.binary, new RegExp(`${tool}-[0-9a-f]{16}$`));
    assert.ok(path.sourcePath.startsWith(ADAPTERS_DIR));
    const first = ensureAdapterBinary({ tool });
    assert.equal(existsSync(first.binary), true);
    const second = ensureAdapterBinary({ tool });
    assert.equal(second.binary, first.binary);
  }
});

test("--status on each helper exits 0 with boolean JSON and no prompt", (t) => {
  if (!requireSwift(t)) return;
  const expected = {
    capture: ["screenRecording"],
    ax: ["accessibilityTrusted"],
    input: ["accessibilityTrusted", "postEventAccess"],
  };
  for (const tool of ["capture", "ax", "input"]) {
    const { binary } = ensureAdapterBinary({ tool });
    const started = Date.now();
    const result = spawnSync(binary, ["--status"], {
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(result.status, 0, `${tool} --status exit`);
    const parsed = JSON.parse(result.stdout);
    for (const field of expected[tool]) {
      assert.equal(
        typeof parsed[field],
        "boolean",
        `${tool} --status ${field} must be boolean`,
      );
    }
    assert.ok(Date.now() - started < 10000, `${tool} --status must be fast`);
  }
});

test("capture --input transforms the 1280x800 fixture to bounded JPEG and PNG", (t) => {
  if (!requireSwift(t)) return;
  withTempDir((dir) => {
    const { binary } = ensureAdapterBinary({ tool: "capture" });
    const jpgPath = join(dir, "frame.jpg");
    const jpg = spawnSync(
      binary,
      [
        "--input",
        DENSE_FIXTURE,
        "--out",
        jpgPath,
        "--max-edge",
        "1280",
        "--jpeg-quality",
        "80",
      ],
      { encoding: "utf8" },
    );
    assert.equal(jpg.status, 0, jpg.stdout + jpg.stderr);
    const jpgJson = JSON.parse(jpg.stdout);
    assert.equal(jpgJson.mode, "file");
    assert.equal(jpgJson.width, 1280);
    assert.equal(jpgJson.height, 800);
    assert.ok(Math.max(jpgJson.width, jpgJson.height) <= 1280);
    assert.ok(Math.min(jpgJson.width, jpgJson.height) >= 320);
    assert.ok(jpgJson.bytes > 0);
    assert.equal(jpgJson.path, jpgPath);
    assert.ok(typeof jpgJson.ms === "number" && jpgJson.ms >= 0);
    const jpgBytes = readFileSync(jpgPath);
    assert.equal(jpgBytes.length, jpgJson.bytes);
    assert.equal(sha256Hex(jpgBytes), jpgJson.sha256);
    assert.equal(jpgBytes.subarray(0, 2).toString("hex"), "ffd8");

    const pngPath = join(dir, "scaled.png");
    const png = spawnSync(
      binary,
      ["--input", DENSE_FIXTURE, "--out", pngPath, "--max-edge", "640"],
      { encoding: "utf8" },
    );
    assert.equal(png.status, 0, png.stdout + png.stderr);
    const pngJson = JSON.parse(png.stdout);
    assert.equal(pngJson.width, 640);
    assert.equal(pngJson.height, 400);
    const pngBytes = readFileSync(pngPath);
    assert.equal(sha256Hex(pngBytes), pngJson.sha256);
    assert.equal(pngBytes.subarray(0, 4).toString("hex"), "89504e47");
  });
});

// ── Capture adapter ────────────────────────────────────────────────────────

test("createCaptureAdapter transforms with injected run and verifies the file", () => {
  withTempDir((dir) => {
    const outPath = join(dir, "out.jpg");
    const bytes = Buffer.from("fake-jpeg-bytes");
    const run = makeRun(({ tool, args }) => {
      assert.equal(tool, "capture");
      assert.ok(args.includes("--input"));
      assert.ok(args.includes("--out"));
      writeFileSync(outPath, bytes);
      return okJson(captureJson(outPath, bytes, { mode: "file" }));
    });
    const capture = createCaptureAdapter({ run });
    const result = capture.transformFile(DENSE_FIXTURE, outPath);
    assert.equal(result.width, 1280);
    assert.equal(result.height, 800);
    assert.equal(result.bytes, bytes.length);
    assert.equal(result.sha256, sha256Hex(bytes));
    assert.equal(result.path, outPath);
    assert.equal(result.mode, "file");
    assert.equal(result.mime, "image/jpeg");
    assert.ok(run.calls[0].args.includes("--max-edge"));
    assert.equal(
      run.calls[0].args[run.calls[0].args.indexOf("--max-edge") + 1],
      "640",
    );
    assert.equal(
      run.calls[0].args[run.calls[0].args.indexOf("--jpeg-quality") + 1],
      "60",
    );
  });
});

test("live capture defaults are 1280/80 and CLI and config overrides still win", () => {
  withTempDir((dir) => {
    const runTransform = (args, env) => {
      const outPath = join(dir, "out.jpg");
      const bytes = Buffer.from("fake-jpeg-bytes");
      const run = makeRun(({ tool, args: helperArgs }) => {
        assert.equal(tool, "capture");
        writeFileSync(outPath, bytes);
        return okJson(captureJson(outPath, bytes, { mode: "file" }));
      });
      const result = runLive(
        ["transform", "--input", DENSE_FIXTURE, "--out", outPath, ...args],
        { env, log: () => {}, run },
      );
      assert.equal(result.mode, "file");
      const recorded = run.calls[0].args;
      return {
        maxEdge: recorded[recorded.indexOf("--max-edge") + 1],
        jpegQuality: recorded[recorded.indexOf("--jpeg-quality") + 1],
      };
    };
    const baseEnv = { BRAID_HOME: dir, HOME: dir };
    assert.deepEqual(runTransform([], baseEnv), {
      maxEdge: "1280",
      jpegQuality: "80",
    });
    assert.deepEqual(
      runTransform(["--max-edge", "960", "--jpeg-quality", "55"], baseEnv),
      { maxEdge: "960", jpegQuality: "55" },
    );
    const configured = join(dir, "configured.json");
    writeFileSync(
      configured,
      JSON.stringify({ live: { captureMaxEdge: 800, jpegQuality: 70 } }),
    );
    assert.deepEqual(
      runTransform([], { ...baseEnv, JEV_CONTROLLER_CONFIG: configured }),
      { maxEdge: "800", jpegQuality: "70" },
    );
  });
});

test("capture adapter maps exit 3 to screen_recording_not_granted", () => {
  const run = makeRun(() => ({
    status: 3,
    stdout: JSON.stringify({ error: "screen_recording_not_granted" }),
    stderr: "",
  }));
  const capture = createCaptureAdapter({ run });
  assert.throws(
    () => capture.capture(),
    (err) =>
      err instanceof LiveAdapterError &&
      err.code === "screen_recording_not_granted",
  );
  assert.throws(
    () => capture.transformFile(DENSE_FIXTURE, "/tmp/unused.jpg"),
    (err) =>
      err instanceof LiveAdapterError &&
      err.code === "screen_recording_not_granted",
  );
  assert.equal(run.calls.length, 2);
});

test("createCaptureAdapter rejects a short side below 320", () => {
  withTempDir((dir) => {
    const outPath = join(dir, "wide.jpg");
    const bytes = Buffer.from("wide");
    const run = makeRun(() => {
      writeFileSync(outPath, bytes);
      return okJson(captureJson(outPath, bytes, { width: 1280, height: 300 }));
    });
    const capture = createCaptureAdapter({ run });
    assert.throws(
      () => capture.capture({ outPath }),
      (err) =>
        err instanceof LiveAdapterError &&
        err.code === "short_side_below_minimum",
    );
  });
});

test("capture adapter status wraps --status and survives helper failure", () => {
  const run = makeRun(({ tool, args }) => {
    assert.equal(tool, "capture");
    assert.deepEqual(args, ["--status"]);
    return okJson({ screenRecording: false });
  });
  const capture = createCaptureAdapter({ run });
  assert.deepEqual(capture.status(), {
    available: true,
    screenRecording: false,
  });
  const broken = createCaptureAdapter({
    run: () => ({ status: 2, stdout: "", stderr: "boom" }),
  });
  const status = broken.status();
  assert.equal(status.available, false);
  assert.equal(status.screenRecording, false);
});

// ── AX adapter ─────────────────────────────────────────────────────────────

test("AX node mapping converts helper bboxes into perception's axNodes shape", () => {
  const button = mapAxNode({
    role: "button",
    label: "Turn On",
    value: "",
    bbox: [42, 262, 168, 52],
    focused: true,
    enabled: true,
  });
  assert.deepEqual(button, {
    role: "button",
    label: "Turn On",
    bbox: { x: 42, y: 262, w: 168, h: 52 },
    focused: true,
    enabled: true,
  });
  const toggle = mapAxNode({
    role: "switch",
    label: "Dark Mode",
    value: "0",
    bbox: [36, 130, 560, 48],
    focused: false,
    enabled: true,
  });
  assert.equal(toggle.checked, false);
  assert.equal("value" in toggle, false);
  const text = mapAxNode({
    role: "text",
    label: "Settings",
    value: "Settings",
    bbox: [16, 2, 92, 30],
    focused: false,
    enabled: true,
  });
  assert.equal(text.value, "Settings");
  const state = buildState({
    app: "Settings",
    windowTitle: "Settings",
    width: 640,
    height: 400,
    axNodes: [button, toggle, text],
  });
  assert.equal(state.elements.length, 3);
  assert.deepEqual(state.elements[0].bbox, [42, 262, 168, 52]);
  assert.equal(state.elements[1].checked, false);
});

test("createAxAdapter dump maps nodes and maps exit 3 to accessibility_not_granted", () => {
  const run = makeRun(() =>
    okJson({
      app: "Settings",
      windowTitle: "Appearance",
      width: 1280,
      height: 800,
      nodes: [
        {
          role: "switch",
          label: "Dark Mode",
          value: "0",
          bbox: [36, 130, 560, 48],
          focused: false,
          enabled: true,
        },
      ],
    }),
  );
  const ax = createAxAdapter({ run, maxDepth: 8, maxNodes: 200 });
  const dumped = ax.dump();
  assert.equal(dumped.app, "Settings");
  assert.equal(dumped.windowTitle, "Appearance");
  assert.equal(dumped.nodes.length, 1);
  assert.deepEqual(dumped.nodes[0].bbox, { x: 36, y: 130, w: 560, h: 48 });
  assert.equal(dumped.nodes[0].checked, false);
  assert.ok(run.calls[0].args.includes("--max-depth"));
  assert.ok(run.calls[0].args.includes("--max-nodes"));

  const denied = createAxAdapter({
    run: () => ({
      status: 3,
      stdout: JSON.stringify({ error: "accessibility_not_granted" }),
      stderr: "",
    }),
  });
  assert.throws(
    () => denied.dump(),
    (err) =>
      err instanceof LiveAdapterError &&
      err.code === "accessibility_not_granted",
  );
});

test("ax and input adapters status wrap --status booleans", () => {
  const ax = createAxAdapter({
    run: makeRun(() => okJson({ accessibilityTrusted: true })),
  });
  assert.deepEqual(ax.status(), {
    available: true,
    accessibilityTrusted: true,
  });
  const input = createInputAdapter({
    run: makeRun(() =>
      okJson({ accessibilityTrusted: true, postEventAccess: false }),
    ),
  });
  assert.deepEqual(input.status(), {
    available: true,
    accessibilityTrusted: true,
    postEventAccess: false,
  });
});

// ── Live sender ────────────────────────────────────────────────────────────

test("live sender is disabled by default and never invokes the helper", () => {
  const run = makeRun(() => {
    throw new Error("helper must not run while disabled");
  });
  const sender = createLiveSender({ run });
  assert.equal(sender.enabled, false);
  assert.deepEqual(sender({ kind: "click_point", params: { x: 10, y: 20 } }), {
    ok: false,
    refused: true,
    reason: "live_disabled",
  });
  assert.equal(run.calls.length, 0);
});

test("enabled live sender maps click_element, type_text, key, scroll and open_app", () => {
  const run = makeRun(({ tool, args, input }) => {
    assert.equal(tool, "input");
    return okJson({ ok: true, kind: JSON.parse(input).kind, ms: 2 });
  });
  const sender = createLiveSender({
    run,
    enabled: true,
    safety: defaultConfig().safety,
  });
  const payloads = [];
  const cases = [
    [
      {
        kind: "click_element",
        params: { target: "e1", label: "Turn On", bbox: [42, 262, 168, 52] },
      },
      { kind: "click_element", x: 126, y: 288, bbox: [42, 262, 168, 52] },
    ],
    [
      { kind: "type_text", params: { text: "hello world" } },
      { kind: "type_text", text: "hello world" },
    ],
    [
      { kind: "key", params: { chord: "cmd+space" } },
      { kind: "key", chord: "cmd+space" },
    ],
    [
      { kind: "scroll", params: { dx: 0, dy: -480 } },
      { kind: "scroll", dx: 0, dy: -480 },
    ],
    [
      { kind: "open_app", params: { name: "Settings" } },
      { kind: "open_app", name: "Settings" },
    ],
    [{ kind: "read_screen", params: {} }, { kind: "read_screen" }],
  ];
  for (const [intent, expected] of cases) {
    const result = sender(intent);
    assert.equal(result.ok, true, JSON.stringify(result));
    const call = run.calls[run.calls.length - 1];
    const payload = JSON.parse(call.input);
    payloads.push(payload);
    assert.deepEqual(payload, expected);
  }
  assert.equal(run.calls.length, cases.length);
});

test("enabled live sender re-checks the safety floor before any helper call", () => {
  const run = makeRun(() => okJson({ ok: true, kind: "click_element", ms: 1 }));
  const safety = compileSafety({ ...defaultConfig().safety, mode: "strict" });
  const sender = createLiveSender({ run, enabled: true, safety });
  const dangerous = sender({
    kind: "click_element",
    params: {
      target: "e1",
      label: "OK",
      bbox: [0, 0, 10, 10],
      dangerous: true,
    },
  });
  assert.equal(dangerous.refused, true);
  assert.equal(dangerous.safetyViolation, true);
  assert.equal(dangerous.reason, "safety_floor_dangerous_target");
  const label = sender({
    kind: "click_element",
    params: { target: "e2", label: "Delete", bbox: [0, 0, 10, 10] },
  });
  assert.equal(label.reason, "safety_floor_forbidden_label");
  const text = sender({ kind: "type_text", params: { text: "rm -rf /" } });
  assert.equal(text.reason, "safety_floor_forbidden_text");
  const name = sender({ kind: "open_app", params: { name: "Install" } });
  assert.equal(name.reason, "safety_floor_forbidden_name");
  assert.equal(run.calls.length, 0);

  const confirmedLabel = sender({
    kind: "click_element",
    outcome: "confirm",
    confirmed: true,
    params: { target: "e2", label: "Delete", bbox: [0, 0, 10, 10] },
  });
  assert.notEqual(confirmedLabel.reason, "safety_floor_forbidden_label");
  assert.equal(run.calls.length, 1);

  const confirmedDanger = sender({
    kind: "click_element",
    outcome: "confirm",
    confirmed: true,
    params: {
      target: "e1",
      label: "OK",
      bbox: [0, 0, 10, 10],
      dangerous: true,
    },
  });
  assert.equal(confirmedDanger.reason, "safety_floor_dangerous_target");
  assert.equal(run.calls.length, 1);
});

test("live sender maps helper exit 3 and helper error codes", () => {
  const denied = createLiveSender({
    run: () => ({
      status: 3,
      stdout: JSON.stringify({ error: "accessibility_not_granted" }),
      stderr: "",
    }),
    enabled: true,
    safety: defaultConfig().safety,
  });
  const deniedResult = denied({ kind: "click_point", params: { x: 1, y: 2 } });
  assert.deepEqual(deniedResult, {
    ok: false,
    refused: false,
    reason: "accessibility_not_granted",
  });
  const failed = createLiveSender({
    run: () => ({
      status: 2,
      stdout: JSON.stringify({
        ok: false,
        kind: "key",
        ms: 0.2,
        error: "unknown_key_chord",
      }),
      stderr: "",
    }),
    enabled: true,
    safety: defaultConfig().safety,
  });
  const failedResult = failed({ kind: "key", params: { chord: "cmd+nope" } });
  assert.equal(failedResult.ok, false);
  assert.equal(failedResult.reason, "unknown_key_chord");
});

test("live sender surfaces helper crash signals and non-JSON stderr instead of hiding them", (t) => {
  const safety = defaultConfig().safety;
  const segv = createLiveSender({
    run: () => ({ status: null, signal: "SIGSEGV", stdout: "", stderr: "" }),
    enabled: true,
    safety,
  })({ kind: "click_point", params: { x: 1, y: 2 } });
  assert.equal(segv.ok, false);
  assert.equal(segv.refused, false);
  assert.equal(segv.reason, "input_signal_SIGSEGV");
  assert.equal(segv.signal, "SIGSEGV");

  const abort = createLiveSender({
    run: () => ({
      status: -1,
      signal: "SIGABRT",
      stdout: "",
      stderr: "Fatal error: precondition failed",
    }),
    enabled: true,
    safety,
  })({ kind: "click_point", params: { x: 1, y: 2 } });
  assert.equal(abort.reason, "input_signal_SIGABRT");
  assert.match(String(abort.error || ""), /Fatal error: precondition failed/);

  const nonzero = createLiveSender({
    run: () => ({ status: 1, stdout: "", stderr: "non-json stderr detail" }),
    enabled: true,
    safety,
  })({ kind: "click_point", params: { x: 1, y: 2 } });
  assert.equal(nonzero.reason, "input_failed_1");
  assert.equal(nonzero.error, "non-json stderr detail");

  // Default makeRunner path over a real child process that terminates itself by signal.
  const dir = mkdtempSync(join(tmpdir(), "jev-signal-script-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "self-signal.sh");
  writeFileSync(script, "#!/bin/sh\nkill -SEGV $$\n");
  chmodSync(script, 0o755);
  const realSpawn = createLiveSender({
    binary: script,
    enabled: true,
    safety,
  })({ kind: "click_point", params: { x: 1, y: 2 } });
  assert.equal(realSpawn.ok, false);
  assert.equal(realSpawn.signal, "SIGSEGV");
  assert.equal(realSpawn.reason, "input_signal_SIGSEGV");
});

test("compiled input helper prevalidates click_element axTarget without crashing on its global deny list", (t) => {
  if (!requireSwift(t)) return;
  const dir = mkdtempSync(join(tmpdir(), "jev-input-prevalidate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { binary } = ensureAdapterBinary({ tool: "input", cacheRoot: dir });
  // Finder/Dock has a non-nil NSRunningApplication so isForbiddenApp runs.
  // Out-of-range axPath (99999) guarantees resolution fails before any AXPress or event.
  let targetPid = NaN;
  for (const appName of ["Finder", "Dock"]) {
    const pgrep = spawnSync("pgrep", ["-x", appName], { encoding: "utf8" });
    const candidate = Number.parseInt(
      String(pgrep.stdout).trim().split("\n")[0],
      10,
    );
    if (Number.isInteger(candidate) && candidate > 1) {
      targetPid = candidate;
      break;
    }
  }
  assert.ok(
    Number.isInteger(targetPid) && targetPid > 1,
    "Finder or Dock pid found",
  );
  const result = spawnSync(binary, [], {
    input: JSON.stringify({
      kind: "click_element",
      x: 1,
      y: 1,
      axTarget: { pid: targetPid, axPath: "99999" },
    }),
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(
    result.signal,
    null,
    `helper terminated by signal ${result.signal}: ${result.stderr}`,
  );
  assert.equal(
    result.status !== 0,
    true,
    "must not click an out-of-range path",
  );
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(typeof parsed.error, "string");
});

test("input.swift focusWindow and ensureTargetFrontmost fall back to AX frontmost activation after NSRunningApplication.activate fails", () => {
  const src = readFileSync(join(MODULE_DIR, "adapters", "input.swift"), "utf8");
  const helperIdx = src.indexOf("func activateViaAxFrontmost(");
  assert.ok(helperIdx >= 0, "activateViaAxFrontmost helper present");
  const helperBody = src.slice(
    helperIdx,
    src.indexOf("\nfunc ", helperIdx + 1),
  );
  assert.ok(helperBody.includes("kAXFrontmostAttribute as CFString"));

  const etfStart = src.indexOf("func ensureTargetFrontmost(");
  const etfEnd = src.indexOf("\nfunc modifierEntries(", etfStart);
  const etfBody = src.slice(etfStart, etfEnd);
  assert.ok(etfBody.includes("_ = activateViaAxFrontmost(app)"));
  assert.ok(etfBody.includes("activate(options: activationOptions())"));
  assert.ok(
    etfBody.includes("activate(options: activationOptions(allWindows: true))"),
  );
  assert.equal(etfBody.includes("activate(options: [])"), false);

  const fwStart = src.indexOf("func focusWindow(");
  const fwEnd = src.indexOf("\nvar outcome = Outcome()", fwStart);
  const fwBody = src.slice(fwStart, fwEnd);
  assert.ok(fwBody.includes("_ = activateViaAxFrontmost(running)"));
  assert.ok(
    fwBody.includes(
      'raiseError == .success ? "ax_raise" : "ax_focus_attributes"',
    ),
  );
});

test("input.swift keyCodes includes f1-f12 function keys with standard macOS virtual keycodes", () => {
  const src = readFileSync(join(MODULE_DIR, "adapters", "input.swift"), "utf8");
  const start = src.indexOf("let keyCodes:");
  const end = src.indexOf("\n]", start);
  assert.ok(start >= 0 && end > start);
  const body = src.slice(start, end);
  for (const pair of [
    '"f1": 122',
    '"f2": 120',
    '"f3": 99',
    '"f4": 118',
    '"f5": 96',
    '"f6": 97',
    '"f7": 98',
    '"f8": 100',
    '"f9": 101',
    '"f10": 109',
    '"f11": 103',
    '"f12": 111',
  ]) {
    assert.ok(body.includes(pair), `missing keycode entry ${pair}`);
  }
});

test("input.swift typeText posts layout keycodes per character with unicode on both events and virtualKey 0 fallback", () => {
  const src = readFileSync(join(MODULE_DIR, "adapters", "input.swift"), "utf8");
  const start = src.indexOf("func typeText(");
  const end = src.indexOf("\nlet keyCodes:", start);
  const helperStart = src.indexOf("func postOneTypedKey(");
  assert.ok(
    start >= 0 && end > start && helperStart > 0 && helperStart < start,
  );
  const body = src.slice(start, end);
  const helper = src.slice(helperStart, start);
  assert.ok(body.includes("for character in text {"));
  assert.ok(body.includes("layoutKeyMapping()"));
  assert.equal(
    body.includes("chunks.append(current)"),
    false,
    "typeText must not merge multiple characters into one CGEvent",
  );
  assert.match(body, /postOneTypedKey\(entry\.0,\s*needsShift: entry\.1/);
  assert.match(body, /postOneTypedKey\(0, needsShift: false, units: chunk\)/);
  assert.ok(
    helper.includes("down.flags = flags") &&
      helper.includes("up.flags = flags"),
  );
  assert.ok(helper.includes("needsShift ? CGEventFlags.maskShift : []"));
  const unicodeCalls = helper.match(/\.keyboardSetUnicodeString\(/g) || [];
  assert.equal(
    unicodeCalls.length,
    2,
    "both keyDown and keyUp must carry keyboardSetUnicodeString",
  );
  const downPost = helper.indexOf("postEvent(down)");
  const upPost = helper.indexOf("postEvent(up)");
  assert.ok(downPost > 0 && upPost > downPost);
});

test("input.swift focusWindow tries focus attributes before failing on a failed AXRaise", () => {
  const src = readFileSync(join(MODULE_DIR, "adapters", "input.swift"), "utf8");
  const start = src.indexOf("func focusWindow(");
  const end = src.indexOf("\nvar outcome = Outcome()", start);
  assert.ok(start >= 0 && end > start);
  const body = src.slice(start, end);
  const winBranch = body.slice(body.indexOf("if let window = target"));
  const attrSet = winBranch.indexOf("AXUIElementSetAttributeValue");
  const raiseFail = winBranch.indexOf('"raise_failed"');
  assert.ok(attrSet >= 0 && raiseFail >= 0);
  assert.ok(
    attrSet < raiseFail,
    "focus attribute fallback must run before raise_failed is assigned",
  );
  assert.ok(
    body.includes(
      'raiseError == .success ? "ax_raise" : "ax_focus_attributes"',
    ),
    "reported method must distinguish AXRaise from attribute fallback",
  );
  assert.ok(
    body.includes("activateIgnoringOtherApps") ||
      src
        .slice(src.indexOf("func activationOptions("), start)
        .includes("activateIgnoringOtherApps"),
    "focusWindow activation path must request activateIgnoringOtherApps so a non-frontmost caller can focus a game window",
  );
  assert.ok(
    body.includes("waitUntilFrontmost("),
    "focusWindow must verify frontmostApplication via waitUntilFrontmost before reporting ok",
  );
});

test("input.swift ensureTargetFrontmost activates ignoring other apps with bounded retry", () => {
  const src = readFileSync(join(MODULE_DIR, "adapters", "input.swift"), "utf8");
  const start = src.indexOf("func ensureTargetFrontmost(");
  const end = src.indexOf("\nfunc modifierEntries(", start);
  assert.ok(start >= 0 && end > start);
  const body = src.slice(start, end);
  assert.ok(body.includes("activate(options: activationOptions())"));
  assert.ok(
    body.includes("activate(options: activationOptions(allWindows: true))"),
  );
  assert.equal(body.includes("activate(options: [])"), false);
  assert.ok(body.includes("waitUntilFrontmost("));
});

test("live sender plugs into the executor as its injected sender", () => {
  const run = makeRun(({ input }) =>
    okJson({ ok: true, kind: JSON.parse(input).kind, ms: 1 }),
  );
  const sender = createLiveSender({
    run,
    enabled: true,
    safety: defaultConfig().safety,
  });
  const executor = createExecutor({
    sender,
    safety: compileSafety(defaultConfig().safety),
  });
  const frame = {
    seq: 0,
    state: {
      app: "Settings",
      window_title: "Settings",
      focused: null,
      elements: [
        {
          id: "e1",
          role: "button",
          label: "Turn On",
          bbox: [42, 262, 168, 52],
        },
      ],
    },
  };
  const result = executor.execute({
    decision: {
      outcome: "act",
      action: "click_element",
      target: "e1",
      frameSeq: 0,
    },
    frame,
  });
  assert.equal(result.status, "executed");
  assert.equal(result.ok, true);
  assert.equal(run.calls.length, 1);
  const payload = JSON.parse(run.calls[0].input);
  assert.equal(payload.kind, "click_element");
  assert.equal(payload.x, 126);
  assert.equal(payload.y, 288);
});

// ── perceiveLive ───────────────────────────────────────────────────────────

function fixtureImage() {
  const bytes = readFileSync(DENSE_FIXTURE);
  return {
    path: DENSE_FIXTURE,
    sha256: sha256Hex(bytes),
    mime: "image/png",
    width: 1280,
    height: 800,
  };
}

function axNode(i, extra = {}) {
  return {
    role: "button",
    label: `Control ${i}`,
    value: "",
    bbox: [10 + i * 20, 20 + i * 12, 80, 24],
    focused: false,
    enabled: true,
    ...extra,
  };
}

test("perceiveLive wires capture and AX into state and frame without OCR above threshold", () => {
  const image = fixtureImage();
  const nodes = Array.from({ length: 6 }, (_, i) => mapAxNode(axNode(i)));
  let ocrCalls = 0;
  const result = perceiveLive({
    capture: { capture: () => ({ image }) },
    ax: {
      dump: () => ({
        app: "Settings",
        windowTitle: "Settings",
        width: 1280,
        height: 800,
        nodes,
      }),
    },
    ocr: () => {
      ocrCalls++;
      return { width: 1280, height: 800, lines: [] };
    },
    ocrFallbackBelow: 5,
  });
  assert.equal(ocrCalls, 0);
  assert.equal(result.state.app, "Settings");
  assert.equal(result.state.window_title, "Settings");
  assert.equal(result.state.elements.length, 6);
  assert.equal(result.state.elements[0].label, "Control 0");
  assert.deepEqual(result.state.screenshot, {
    path: image.path,
    sha256: image.sha256,
  });
  assert.equal(result.frame.seq, 0);
  assert.deepEqual(result.frame.image, image);
  assert.equal(result.frame.state, result.state);
  for (const key of ["captureMs", "axMs", "ocrMs", "buildMs", "totalMs"]) {
    assert.equal(typeof result.timing[key], "number");
  }
});

test("perceiveLive runs OCR fallback only below the node threshold", () => {
  const image = fixtureImage();
  const nodes = Array.from({ length: 2 }, (_, i) => mapAxNode(axNode(i)));
  let ocrCalls = 0;
  const seen = [];
  const result = perceiveLive({
    capture: () => ({ image }),
    ax: () => ({
      app: "Settings",
      windowTitle: "Settings",
      width: 1280,
      height: 800,
      nodes,
    }),
    ocr: (options) => {
      ocrCalls++;
      seen.push(options);
      return {
        width: 1280,
        height: 800,
        lines: [
          { text: "Fallback Line", bbox: { x: 0.5, y: 0.5, w: 0.25, h: 0.05 } },
        ],
      };
    },
    ocrFallbackBelow: 5,
    app: "Override App",
    windowTitle: "Override Title",
  });
  assert.equal(ocrCalls, 1);
  assert.equal(seen[0].image, image.path);
  assert.equal(result.state.app, "Override App");
  assert.equal(result.state.window_title, "Override Title");
  const labels = result.state.elements.map((el) => el.label);
  assert.ok(labels.includes("Control 0"));
  assert.ok(labels.includes("Fallback Line"));
  assert.equal(result.state.elements.length, 3);
  assert.ok(result.timing.ocrMs >= 0);
});

test("perceiveLive composes injected capture and AX adapters end to end", () => {
  withTempDir((dir) => {
    const outPath = join(dir, "live.jpg");
    const bytes = Buffer.from("fake-live-jpeg");
    const run = makeRun(({ tool, args }) => {
      if (tool === "capture") {
        assert.equal(args[args.indexOf("--out") + 1], outPath);
        writeFileSync(outPath, bytes);
        return okJson({
          width: 1280,
          height: 800,
          bytes: bytes.length,
          ms: 2,
          sha256: sha256Hex(bytes),
          path: outPath,
          mode: "live",
        });
      }
      if (tool === "ax") {
        return okJson({
          app: "Settings",
          windowTitle: "Appearance",
          width: 1280,
          height: 800,
          nodes: Array.from({ length: 5 }, (_, i) => axNode(i)),
        });
      }
      throw new Error(`unexpected tool ${tool}`);
    });
    const capture = createCaptureAdapter({ run });
    const ax = createAxAdapter({ run });
    const result = perceiveLive({
      capture: { capture: () => capture.capture({ outPath }) },
      ax,
      ocr: () => ({ width: 1280, height: 800, lines: [] }),
      ocrFallbackBelow: 5,
    });
    assert.equal(result.state.app, "Settings");
    assert.equal(result.state.window_title, "Appearance");
    assert.equal(result.state.elements.length, 5);
    assert.equal(result.frame.image.path, outPath);
    assert.equal(result.frame.image.width, 1280);
    assert.equal(result.frame.image.height, 800);
    assert.equal(result.frame.image.mime, "image/jpeg");
    assert.equal(result.frame.image.sha256, sha256Hex(bytes));
    assert.deepEqual(result.frame.screenshot, {
      path: outPath,
      sha256: sha256Hex(bytes),
    });
  });
});

// ── Config live section ────────────────────────────────────────────────────

test("live config defaults, env override and strict validation", () => {
  const config = defaultConfig();
  assert.deepEqual(config.live, {
    enabled: false,
    captureMaxEdge: 1280,
    jpegQuality: 80,
    axMaxDepth: 8,
    axMaxNodes: 200,
    ocrFallbackBelow: 5,
    userTakeover: true,
    userTakeoverPx: 15,
    escStop: true,
  });
  const enabled = applyEnvOverrides(config, {
    env: { JEV_CONTROLLER_LIVE_ENABLED: "true" },
  });
  assert.equal(enabled.live.enabled, true);
  const disabled = applyEnvOverrides(enabled, {
    env: { JEV_CONTROLLER_LIVE_ENABLED: "0" },
  });
  assert.equal(disabled.live.enabled, false);
  assert.throws(
    () =>
      applyEnvOverrides(config, {
        env: { JEV_CONTROLLER_LIVE_ENABLED: "maybe" },
      }),
    /JEV_CONTROLLER_LIVE_ENABLED/,
  );
  assert.throws(
    () => validateConfig({ live: { enabled: "yes" } }),
    /live\.enabled/,
  );
  assert.throws(
    () => validateConfig({ live: { captureMaxEdge: 100 } }),
    /live\.captureMaxEdge/,
  );
  assert.throws(
    () => validateConfig({ live: { jpegQuality: 101 } }),
    /live\.jpegQuality/,
  );
  const warned = validateConfig({ live: { mystery: 1 } });
  assert.ok(warned.warnings.some((line) => line.includes("live.mystery")));
});

// ── CLI gates with injected runners ────────────────────────────────────────

test("live CLI refuses live_disabled by default and status never runs capture", () => {
  const logs = [];
  const run = makeRun(({ tool, args }) => {
    assert.deepEqual(args, ["--status"]);
    if (tool === "capture") return okJson({ screenRecording: false });
    if (tool === "ax") return okJson({ accessibilityTrusted: false });
    if (tool === "input") {
      return okJson({ accessibilityTrusted: false, postEventAccess: false });
    }
    throw new Error(`unexpected tool ${tool}`);
  });
  const env = { HOME: "/nonexistent", BRAID_HOME: "" };
  const captureRefusal = runLive(["capture"], {
    env,
    log: (line) => logs.push(line),
    run,
  });
  assert.equal(captureRefusal.refused, true);
  assert.equal(captureRefusal.reason, "live_disabled");
  const axRefusal = runLive(["ax"], {
    env,
    log: (line) => logs.push(line),
    run,
  });
  assert.equal(axRefusal.reason, "live_disabled");
  const sendRefusal = runLive(
    ["send", "--action", JSON.stringify({ kind: "click_point", x: 1, y: 2 })],
    { env, log: (line) => logs.push(line), run },
  );
  assert.equal(sendRefusal.reason, "live_disabled");
  assert.equal(run.calls.length, 0);
  const perceiveRefusal = runPerceive(["--live"], {
    env,
    log: (line) => logs.push(line),
    run,
  });
  assert.equal(perceiveRefusal.reason, "live_disabled");
  assert.equal(run.calls.length, 0);

  const status = runLive(["status"], {
    env,
    log: (line) => logs.push(line),
    run,
  });
  assert.equal(status.enabled, false);
  assert.equal(status.capture.available, true);
  assert.equal(status.capture.screenRecording, false);
  assert.equal(status.ax.available, true);
  assert.equal(status.ax.accessibilityTrusted, false);
  assert.equal(status.input.available, true);
  assert.equal(status.input.postEventAccess, false);
  assert.equal(run.calls.length, 3);
  const printed = JSON.parse(logs[logs.length - 1]);
  assert.equal(printed.config.enabled, false);
});

// ── Planted tamper: the guards are proven to be what reddens the tests ─────

function loadMutatedAdapter(t, source) {
  const dir = mkdtempSync(join(tmpdir(), "jev-live-tamper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fromKeyword = "from ";
  const relativeImport = new RegExp(`${fromKeyword}"\\.\\/([^"]+)"`, "g");
  const remapped = source.replace(relativeImport, (_, rel) => {
    return `${fromKeyword}"${pathToFileURL(join(MODULE_DIR, rel)).href}"`;
  });
  const target = join(dir, "adapters-mutant.mjs");
  writeFileSync(target, remapped);
  return import(pathToFileURL(target).href);
}

test("planted tamper: dropping the live-disabled gate or the short-side check reddens the matching test", async (t) => {
  const source = readFileSync(join(MODULE_DIR, "adapters.mjs"), "utf8");

  // Unmutated baseline: disabled sender refuses and short side rejects.
  const baseline = await loadMutatedAdapter(t, source);
  const baselineRun = makeRun(() =>
    okJson({ ok: true, kind: "click_point", ms: 1 }),
  );
  const baselineSender = baseline.createLiveSender({ run: baselineRun });
  assert.equal(
    baselineSender({ kind: "click_point", params: { x: 1, y: 2 } }).reason,
    "live_disabled",
  );
  assert.equal(baselineRun.calls.length, 0);

  const liveGate = `    if (enabled !== true) {
      return { ok: false, refused: true, reason: "live_disabled" };
    }`;
  assert.ok(source.includes(liveGate), "live-disabled gate text must exist");
  const noGate = await loadMutatedAdapter(
    t,
    source.replace(
      liveGate,
      '    if (false) {\n      return { ok: false, refused: true, reason: "live_disabled" };\n    }',
    ),
  );
  const mutatedRun = makeRun(() =>
    okJson({ ok: true, kind: "click_point", ms: 1 }),
  );
  const mutatedSender = noGate.createLiveSender({ run: mutatedRun });
  const mutatedResult = mutatedSender({
    kind: "click_point",
    params: { x: 1, y: 2 },
  });
  assert.equal(mutatedResult.ok, true);
  assert.equal(mutatedRun.calls.length, 1);

  const shortCheck = "  if (short < MIN_SHORT_SIDE) {";
  assert.ok(source.includes(shortCheck), "short-side check text must exist");
  const noShortCheck = await loadMutatedAdapter(
    t,
    source.replace(shortCheck, "  if (false) {"),
  );
  await withTempDirAsync(async (dir) => {
    const outPath = join(dir, "wide.jpg");
    const bytes = Buffer.from("wide");
    const run = makeRun(() => {
      writeFileSync(outPath, bytes);
      return okJson(captureJson(outPath, bytes, { width: 1280, height: 300 }));
    });
    const capture = noShortCheck.createCaptureAdapter({ run });
    const result = capture.capture({ outPath });
    assert.equal(result.image.height, 300);
    const baselineCapture = baseline.createCaptureAdapter({
      run: makeRun(() => {
        writeFileSync(outPath, bytes);
        return okJson(
          captureJson(outPath, bytes, { width: 1280, height: 300 }),
        );
      }),
    });
    assert.throws(
      () => baselineCapture.capture({ outPath }),
      (err) => err.code === "short_side_below_minimum",
    );
  });
});

async function withTempDirAsync(fn) {
  const dir = mkdtempSync(join(tmpdir(), "jev-live-adapters-async-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("createThinTextVerifier uses window capture and injected OCR and cleans temp files", async () => {
  const seen = [];
  let capturedPath = null;
  const capture = (target) => {
    seen.push(target);
    capturedPath = target.outPath;
    writeFileSync(capturedPath, Buffer.from("fake-jpeg"));
    return {
      image: {
        path: capturedPath,
        sha256: "abc123",
        width: 1024,
        height: 768,
      },
    };
  };
  const ocrRunner = {
    async run(paths, options) {
      assert.deepEqual(paths, [capturedPath]);
      assert.equal(options.fast, false);
      return [
        {
          ok: true,
          lines: [{ text: "C:\\>cd DUNE2" }, { text: "C:\\>" }],
        },
      ];
    },
  };
  const verifyThinText = createThinTextVerifier({ capture, ocrRunner });
  const result = await verifyThinText({ targetText: "cd DUNE2", pid: 4242 });
  assert.deepEqual(result, { ok: true, text: "C:\\>cd DUNE2\nC:\\>" });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].pid, 4242);
  assert.equal(seen[0].maxEdge, 1280);
  assert.equal(existsSync(capturedPath), false);
});

test("createThinTextVerifier bounds hanging OCR and cleans its temp directory", async () => {
  let capturedPath = null;
  const verifyThinText = createThinTextVerifier({
    capture: (target) => {
      capturedPath = target.outPath;
      writeFileSync(capturedPath, Buffer.from("jpeg"));
      return {
        image: {
          path: capturedPath,
          sha256: "abc123",
          width: 800,
          height: 600,
        },
      };
    },
    ocrRunner: { run: () => new Promise(() => {}) },
    timeoutMs: 30,
  });
  const result = await verifyThinText({ targetText: "dir", pid: 77 });
  assert.deepEqual(result, { ok: false, reason: "ocr_timeout" });
  assert.equal(existsSync(capturedPath), false);
});
