import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  LiveAdapterError,
  createAxAdapter,
  createLiveSender,
  ensureAdapterBinary,
  mapAxNode,
  perceiveLive,
} from "../adapters.mjs";
import { compileSafety, defaultConfig } from "../config.mjs";
import { createJevController } from "../controller.mjs";
import { createExecutor, plan } from "../executor.mjs";
import { createControllerLoop } from "../loop.mjs";
import { buildState } from "../perception/perception.mjs";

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

function cursorReaderBinary() {
  const cache = join(tmpdir(), "jev-ax-scope-test-emitted");
  const binary = join(cache, "cursor-reader");
  if (existsSync(binary)) return binary;
  const source = join(cache, "cursor-reader.swift");
  try {
    mkdirSync(cache, { recursive: true });
    writeFileSync(
      source,
      'import CoreGraphics\nimport Foundation\nif let e = CGEvent(source: nil) { print("\\(e.location.x),\\(e.location.y)") }\n',
    );
    const compiled = spawnSync("swiftc", ["-O", "-o", binary, source], {
      encoding: "utf8",
      timeout: 60000,
    });
    if (compiled.error || compiled.status !== 0) return null;
  } catch {
    return null;
  }
  return existsSync(binary) ? binary : null;
}

function readCursor() {
  const binary = cursorReaderBinary();
  if (!binary) return null;
  const result = spawnSync(binary, [], { encoding: "utf8", timeout: 10000 });
  if (result.status !== 0) return null;
  const text = String(result.stdout ?? "").trim();
  return text || null;
}

const AX_BUTTON = (overrides = {}) => ({
  role: "button",
  label: "OK",
  bbox: [120, 120, 80, 24],
  focused: false,
  enabled: true,
  ...overrides,
});

// ── mapAxNode side-channel fields ──────────────────────────────────────────

test("mapAxNode preserves valid axPath and pressable and drops malformed values", () => {
  const mapped = mapAxNode(AX_BUTTON({ axPath: "1.0.4", pressable: true }));
  assert.equal(mapped.axPath, "1.0.4");
  assert.equal(mapped.pressable, true);
  const maxDepth = Array.from({ length: 32 }, () => "0").join(".");
  assert.equal(mapAxNode(AX_BUTTON({ axPath: maxDepth })).axPath, maxDepth);
  const tooDeep = Array.from({ length: 33 }, () => "0").join(".");
  for (const axPath of [
    "1..2",
    "-1",
    "abc",
    "",
    ".1",
    "1.",
    tooDeep,
    "0".repeat(121),
  ]) {
    const out = mapAxNode(AX_BUTTON({ axPath }));
    assert.equal(
      "axPath" in out,
      false,
      `axPath ${JSON.stringify(axPath)} dropped`,
    );
  }
  assert.equal(
    "pressable" in mapAxNode(AX_BUTTON({ pressable: "yes" })),
    false,
  );
});

// ── createAxAdapter target args ────────────────────────────────────────────

test("createAxAdapter dump appends --pid/--app per call and maps scope metadata", () => {
  const calls = [];
  const responses = [
    {
      app: "Calculator",
      pid: 4242,
      frontmostPid: 4242,
      windowBounds: [10, 20, 400, 300],
      windowTitle: "Calculator",
      width: 1280,
      height: 800,
      nodes: [AX_BUTTON({ axPath: "0.0", pressable: true })],
    },
    {
      app: "Terminal",
      pid: 555,
      frontmostPid: 111,
      windowBounds: { x: 0, y: 0, w: 640, h: 400 },
      windowTitle: "Terminal",
      width: 1280,
      height: 800,
      nodes: [],
    },
  ];
  const run = ({ tool, args }) => {
    calls.push({ tool, args });
    return {
      status: 0,
      stdout: JSON.stringify(responses[calls.length - 1]),
      stderr: "",
    };
  };
  const ax = createAxAdapter({ run });
  const byPid = ax.dump({ pid: 4242, maxDepth: 4, maxNodes: 50 });
  const byApp = ax.dump({ app: "Terminal" });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].tool, "ax");
  assert.ok(calls[0].args.includes("--pid"));
  assert.equal(calls[0].args[calls[0].args.indexOf("--pid") + 1], "4242");
  assert.equal(calls[0].args.includes("--app"), false);
  assert.equal(calls[0].args[calls[0].args.indexOf("--max-depth") + 1], "4");
  assert.equal(calls[0].args[calls[0].args.indexOf("--max-nodes") + 1], "50");
  assert.ok(calls[1].args.includes("--app"));
  assert.equal(calls[1].args[calls[1].args.indexOf("--app") + 1], "Terminal");
  assert.equal(calls[1].args.includes("--pid"), false);
  assert.equal(byPid.pid, 4242);
  assert.equal(byPid.frontmostPid, 4242);
  assert.deepEqual(byPid.windowBounds, { x: 10, y: 20, w: 400, h: 300 });
  assert.equal(byPid.nodes[0].axPath, "0.0");
  assert.equal(byPid.nodes[0].pressable, true);
  assert.equal(byApp.pid, 555);
  assert.equal(byApp.frontmostPid, 111);
  assert.deepEqual(byApp.windowBounds, { x: 0, y: 0, w: 640, h: 400 });

  const bad = createAxAdapter({ run });
  assert.throws(
    () => bad.dump({ pid: 1 }),
    (err) => err instanceof LiveAdapterError && err.code === "invalid_pid",
  );
  assert.throws(
    () => bad.dump({ pid: "nope" }),
    (err) => err instanceof LiveAdapterError && err.code === "invalid_pid",
  );
  assert.throws(
    () => bad.dump({ app: "   " }),
    (err) => err instanceof LiveAdapterError && err.code === "invalid_app",
  );
  assert.throws(
    () => bad.dump({ pid: 4242, app: "Terminal" }),
    (err) =>
      err instanceof LiveAdapterError && err.code === "conflicting_target",
  );
});

// ── Swift helper validation ────────────────────────────────────────────────

test("ax.swift rejects invalid pid, unknown apps and forbidden targets", (t) => {
  if (!requireSwift(t)) return;
  const { binary } = ensureAdapterBinary({ tool: "ax" });
  const run = (...args) =>
    spawnSync(binary, args, { encoding: "utf8", timeout: 10000 });
  for (const args of [
    ["--pid", "notanumber"],
    ["--pid", "-5"],
    ["--pid", "1"],
    ["--pid", "0"],
  ]) {
    const result = run(...args);
    assert.notEqual(result.status, 0, args.join(" "));
    assert.equal(
      JSON.parse(result.stdout).error,
      "invalid_arg",
      args.join(" "),
    );
  }
  const missing = run("--app", "NonexistentAppZZZ-123");
  assert.notEqual(missing.status, 0);
  assert.equal(JSON.parse(missing.stdout).error, "app_not_found");
  const lock = run("--app", "loginwindow");
  assert.notEqual(lock.status, 0);
  assert.equal(JSON.parse(lock.stdout).error, "app_not_allowed");
  const both = run("--pid", "4242", "--app", "Finder");
  assert.equal(both.status, 2);
  assert.equal(JSON.parse(both.stdout).error, "usage");
});

test("input.swift rejects malformed and stale axTarget without moving the cursor", (t) => {
  if (!requireSwift(t)) return;
  const { binary } = ensureAdapterBinary({ tool: "input" });
  const before = readCursor();
  const send = (payload) =>
    spawnSync(binary, [], {
      encoding: "utf8",
      input: JSON.stringify(payload),
      timeout: 10000,
    });
  const stale = send({
    kind: "click_element",
    bbox: [1, 1, 2, 2],
    axTarget: { pid: 999999, axPath: "0.0" },
  });
  assert.notEqual(stale.status, 0);
  const staleJson = JSON.parse(stale.stdout);
  assert.equal(staleJson.ok, false);
  assert.equal(staleJson.error, "ax_target_not_found");

  for (const axTarget of [
    { pid: 1, axPath: "abc" },
    { pid: 999999, axPath: "1..2" },
    { pid: 999999, axPath: "-1" },
    { pid: 999999, axPath: "" },
    { pid: 0, axPath: "0.0" },
    ["not", "an", "object"],
  ]) {
    const result = send({
      kind: "click_element",
      bbox: [1, 1, 2, 2],
      axTarget,
    });
    assert.notEqual(result.status, 0, JSON.stringify(axTarget));
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error, "invalid_ax_target");
  }
  const after = readCursor();
  if (before !== null && after !== null) {
    assert.equal(after, before);
  }
});

// ── buildState and perceiveLive scoping ────────────────────────────────────

test("buildState filters OCR lines outside a non-frontmost target window", () => {
  const refs = {};
  const windowBounds = { x: 100, y: 100, w: 400, h: 300 };
  const axNodes = [
    {
      role: "button",
      label: "AX Button",
      bbox: { x: 120, y: 120, w: 80, h: 24 },
      axPath: "0.0",
      pressable: true,
    },
  ];
  const ocrLines = [
    {
      text: "Inside",
      bbox: { x: 0.1, y: 0.15, w: 0.1, h: 0.05 },
    },
    {
      text: "Outside",
      bbox: { x: 0.8, y: 0.5, w: 0.1, h: 0.05 },
    },
  ];
  const scoped = buildState({
    app: "Calculator",
    windowTitle: "Calculator",
    width: 1280,
    height: 800,
    axNodes,
    ocrLines,
    targetPid: 111,
    frontmostPid: 222,
    windowBounds,
    elementRefs: refs,
  });
  assert.deepEqual(
    scoped.elements.map((el) => el.label),
    ["AX Button", "Inside"],
  );
  assert.equal(scoped.target_pid, 111);
  for (const element of scoped.elements) {
    assert.equal("axPath" in element, false);
    assert.equal("pressable" in element, element.label === "AX Button");
  }
  assert.deepEqual(refs.e1, {
    pid: 111,
    axPath: "0.0",
    role: "button",
    label: "AX Button",
    bbox: [120, 120, 80, 24],
    pressable: true,
  });
  assert.deepEqual(scoped.elementRefs, refs);
  assert.equal(Object.keys(scoped).includes("elementRefs"), false);
  assert.equal(JSON.stringify(scoped).includes("axPath"), false);

  const frontmost = buildState({
    app: "Calculator",
    width: 1280,
    height: 800,
    axNodes,
    ocrLines,
    targetPid: 222,
    frontmostPid: 222,
    windowBounds,
  });
  assert.deepEqual(
    frontmost.elements.map((el) => el.label),
    ["AX Button", "Inside", "Outside"],
  );
  assert.equal(frontmost.target_pid, 222);
});

function fixtureImage() {
  return {
    path: "/tmp/ax-scope-screen.png",
    sha256: "a".repeat(64),
    mime: "image/png",
    width: 1280,
    height: 800,
  };
}

test("perceiveLive threads app/pid to the AX dump, exposes frame elementRefs and filters OCR", () => {
  const dumpCalls = [];
  const nodes = [
    mapAxNode(
      AX_BUTTON({ label: "One", value: "", axPath: "0", pressable: true }),
    ),
    mapAxNode(
      AX_BUTTON({
        label: "Two",
        value: "",
        bbox: [200, 120, 60, 24],
        axPath: "0.1",
        pressable: false,
      }),
    ),
  ];
  const ax = {
    dump(args) {
      dumpCalls.push(args);
      return {
        app: "Calculator",
        pid: 111,
        frontmostPid: 222,
        windowBounds: { x: 100, y: 100, w: 400, h: 300 },
        windowTitle: "Calculator",
        width: 1280,
        height: 800,
        nodes,
      };
    },
  };
  const ocrLines = [
    { text: "Inside Line", bbox: { x: 0.1, y: 0.15, w: 0.1, h: 0.05 } },
    { text: "Outside Line", bbox: { x: 0.8, y: 0.5, w: 0.1, h: 0.05 } },
  ];
  const result = perceiveLive({
    capture: { capture: () => ({ image: fixtureImage() }) },
    ax,
    ocr: () => ({ width: 1280, height: 800, lines: ocrLines }),
    app: "Calculator",
    pid: 111,
    ocrFallbackBelow: 5,
  });
  // pid wins over app so real createAxAdapter.dump's pid XOR app guard never trips.
  assert.deepEqual(dumpCalls, [{ pid: 111 }]);
  assert.equal(result.state.app, "Calculator");
  assert.equal(result.state.target_pid, 111);
  assert.deepEqual(
    result.state.elements.map((el) => el.label),
    ["One", "Two", "Inside Line"],
  );
  assert.equal(
    result.state.elements.some((el) => "axPath" in el),
    false,
  );
  assert.equal(JSON.stringify(result.state).includes("axPath"), false);
  assert.deepEqual(Object.keys(result.frame.elementRefs), ["e1", "e2"]);
  assert.deepEqual(result.frame.elementRefs.e1, {
    pid: 111,
    axPath: "0",
    role: "button",
    label: "One",
    bbox: [120, 120, 80, 24],
    pressable: true,
  });
  assert.equal(result.frame.elementRefs.e2.axPath, "0.1");
  assert.equal(result.frame.elementRefs.e2.pressable, false);
  assert.deepEqual(result.frame.state.elementRefs, result.frame.elementRefs);
});

test("perceiveLive persistent runner path keeps the same scoped OCR filter and refs", async () => {
  const nodes = [
    mapAxNode(AX_BUTTON({ label: "Only", value: "", axPath: "0" })),
  ];
  const ax = {
    dump: () => ({
      app: "Calculator",
      pid: 111,
      frontmostPid: 222,
      windowBounds: { x: 100, y: 100, w: 400, h: 300 },
      windowTitle: "Calculator",
      width: 1280,
      height: 800,
      nodes,
    }),
  };
  const runner = {
    run: async () => [
      {
        ok: true,
        width: 1280,
        height: 800,
        lines: [
          { text: "Inside Runner", bbox: { x: 0.1, y: 0.15, w: 0.1, h: 0.05 } },
          { text: "Outside Runner", bbox: { x: 0.8, y: 0.5, w: 0.1, h: 0.05 } },
        ],
      },
    ],
    close: async () => {},
  };
  const result = await perceiveLive({
    capture: { capture: () => ({ image: fixtureImage() }) },
    ax,
    ocrRunner: runner,
    ocrFallbackBelow: 5,
  });
  assert.deepEqual(
    result.state.elements.map((el) => el.label),
    ["Only", "Inside Runner"],
  );
  assert.equal(result.frame.elementRefs.e1.axPath, "0");
  assert.equal(result.state.target_pid, 111);
});

// ── Executor / prompt / sender ─────────────────────────────────────────────

function scopedFrame() {
  const refs = {};
  const state = buildState({
    app: "Calculator",
    windowTitle: "Calculator",
    width: 640,
    height: 400,
    axNodes: [
      {
        role: "button",
        label: "OK",
        bbox: { x: 10, y: 10, w: 40, h: 20 },
        axPath: "1.0.4",
        pressable: true,
      },
    ],
    targetPid: 111,
    frontmostPid: 111,
    elementRefs: refs,
  });
  return {
    seq: 0,
    state,
    elementRefs: refs,
    image: { width: 640, height: 400 },
    screenshot: { path: "/tmp/ax-scope.png", sha256: "b".repeat(64) },
  };
}

test("executor plan and execute attach axTarget from elementRefs without leaking axPath into the prompt", () => {
  const frame = scopedFrame();
  const preview = plan(
    { outcome: "act", action: "click_element", target: "e1" },
    { frame, goal: "click" },
  );
  assert.equal(preview.ok, true);
  assert.deepEqual(preview.params.axTarget, { pid: 111, axPath: "1.0.4" });
  assert.equal(preview.params.target, "e1");

  const sent = [];
  const sender = (intent) => {
    sent.push(intent);
    return { ok: true, effect: { kind: "clicked" } };
  };
  const executor = createExecutor({
    sender,
    safety: compileSafety(defaultConfig().safety),
  });
  const record = executor.execute({
    decision: {
      outcome: "act",
      action: "click_element",
      target: "e1",
      frameSeq: 0,
    },
    frame,
  });
  assert.equal(record.status, "executed");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].params.axTarget, { pid: 111, axPath: "1.0.4" });
  assert.equal("axPath" in frame.state.elements[0], false);
  assert.equal("pressable" in frame.state.elements[0], true);

  const requests = [];
  const controller = createJevController({
    transport: (request) => {
      requests.push(request);
      return {
        answers: {
          action: { choice: "stop", probabilities: { stop: 0.95 } },
          target: { choice: "none", probabilities: { none: 1 } },
          goal_reached: { noul: 0.95 },
          next_action_safe: { noul: 0.95 },
        },
        latencyMs: 1,
      };
    },
  });
  controller({ goal: "click", state: frame.state, frameSeq: 0, frame });
  assert.equal(requests.length, 1);
  const payload = JSON.stringify(requests[0]);
  assert.equal(payload.includes("axPath"), false);
  assert.equal(payload.includes("pressable"), false);

  // The non-enumerable state map reaches the executor when the frame carries no copy.
  const sent2 = [];
  const executor2 = createExecutor({
    sender: (intent) => {
      sent2.push(intent);
      return { ok: true };
    },
    safety: compileSafety(defaultConfig().safety),
  });
  const record2 = executor2.execute({
    decision: {
      outcome: "act",
      action: "click_element",
      target: "e1",
      frameSeq: 0,
    },
    frame: { seq: 0, state: frame.state },
  });
  assert.equal(record2.status, "executed");
  assert.deepEqual(sent2[0].params.axTarget, { pid: 111, axPath: "1.0.4" });
});

test("executor refuses malformed elementRefs before any sender call", () => {
  for (const ref of [
    { pid: 0, axPath: "0.0" },
    { pid: 111, axPath: "abc" },
    { pid: 111, axPath: "1..2" },
    { pid: null, axPath: "0.0" },
    null,
  ]) {
    const frame = scopedFrame();
    frame.elementRefs = { e1: ref };
    const sent = [];
    const executor = createExecutor({
      sender: (intent) => {
        sent.push(intent);
        return { ok: true };
      },
      safety: compileSafety(defaultConfig().safety),
    });
    const record = executor.execute({
      decision: {
        outcome: "act",
        action: "click_element",
        target: "e1",
        frameSeq: 0,
      },
      frame,
    });
    assert.equal(record.status, "refused", JSON.stringify(ref));
    assert.equal(record.reason, "invalid_action_params");
    assert.equal(sent.length, 0);
    const preview = plan(
      { outcome: "act", action: "click_element", target: "e1" },
      { frame },
    );
    assert.equal(preview.refused, true);
    assert.equal(preview.reason, "invalid_action_params");
  }
});

test("OCR-only element without axPath keeps the legacy coordinate payload", () => {
  const state = buildState({
    app: "Notes",
    windowTitle: "Notes",
    width: 640,
    height: 400,
    axNodes: [],
    ocrLines: [{ text: "Go", bbox: { x: 0.1, y: 0.1, w: 0.2, h: 0.05 } }],
  });
  assert.equal(state.elements[0].id, "e1");
  assert.equal("elementRefs" in state, false);
  const payloads = [];
  const run = ({ input }) => {
    payloads.push(JSON.parse(input));
    return {
      status: 0,
      stdout: JSON.stringify({ ok: true, kind: "click_element", ms: 1 }),
      stderr: "",
    };
  };
  const sender = createLiveSender({
    run,
    enabled: true,
    safety: defaultConfig().safety,
  });
  const executor = createExecutor({
    sender,
    safety: compileSafety(defaultConfig().safety),
  });
  const record = executor.execute({
    decision: {
      outcome: "act",
      action: "click_element",
      target: "e1",
      frameSeq: 0,
    },
    frame: { seq: 0, state, elementRefs: {} },
  });
  assert.equal(record.status, "executed");
  assert.equal(payloads.length, 1);
  assert.deepEqual(payloads[0], {
    kind: "click_element",
    x: 128,
    y: 50,
    bbox: [64, 40, 128, 20],
  });
  assert.equal("axTarget" in payloads[0], false);
});

test("live sender sends axTarget and surfaces stale and press failures without coordinate fallback", () => {
  const payloads = [];
  const outcomes = [
    {
      status: 4,
      body: {
        ok: false,
        kind: "click_element",
        ms: 0.2,
        error: "ax_stale_element",
      },
    },
    {
      status: 4,
      body: {
        ok: false,
        kind: "click_element",
        ms: 0.2,
        error: "ax_press_failed",
      },
    },
  ];
  const run = ({ input }) => {
    payloads.push(JSON.parse(input));
    const next = outcomes[payloads.length - 1];
    return {
      status: next.status,
      stdout: JSON.stringify(next.body),
      stderr: "",
    };
  };
  const sender = createLiveSender({
    run,
    enabled: true,
    safety: defaultConfig().safety,
  });
  const intent = {
    kind: "click_element",
    params: {
      target: "e1",
      label: "OK",
      bbox: [1, 1, 2, 2],
      axTarget: { pid: 111, axPath: "0.0" },
    },
  };
  const stale = sender(intent);
  assert.deepEqual(stale, {
    ok: false,
    refused: false,
    reason: "ax_stale_element",
  });
  assert.equal(payloads.length, 1);
  assert.deepEqual(payloads[0].axTarget, { pid: 111, axPath: "0.0" });
  assert.deepEqual(payloads[0].bbox, [1, 1, 2, 2]);
  assert.equal(payloads[0].kind, "click_element");

  const press = sender(intent);
  assert.deepEqual(press, {
    ok: false,
    refused: false,
    reason: "ax_press_failed",
  });
  assert.equal(payloads.length, 2);
  assert.ok(payloads.every((payload) => payload.axTarget));

  const malformed = sender({
    kind: "click_element",
    params: {
      target: "e1",
      bbox: [1, 1, 2, 2],
      axTarget: { pid: 1, axPath: "abc" },
    },
  });
  assert.equal(malformed.refused, true);
  assert.equal(malformed.reason, "invalid_ax_target");
  assert.equal(payloads.length, 2);

  const fallbackPayloads = [];
  const fallbackSender = createLiveSender({
    run: ({ input }) => {
      fallbackPayloads.push(JSON.parse(input));
      return {
        status: 0,
        stdout: JSON.stringify({ ok: true, method: "coordinate_fallback" }),
        stderr: "",
      };
    },
    enabled: true,
    safety: defaultConfig().safety,
  });
  const fallbackResult = fallbackSender({
    kind: "click_element",
    params: {
      bbox: [1, 1, 2, 2],
      axTarget: { pid: 111, axPath: "0.0" },
      allowCoordinateFallback: true,
    },
  });
  assert.equal(fallbackPayloads[0].allowCoordinateFallback, true);
  assert.equal(fallbackResult.ok, true);
});

test("a stale AX press failure records a failed step and the loop re-perceives the next frame", async () => {
  const frames = [];
  for (let seq = 0; seq < 2; seq++) {
    const refs = {};
    const state = buildState({
      app: "Calculator",
      windowTitle: "Calculator",
      width: 640,
      height: 400,
      axNodes: [
        {
          role: "button",
          label: seq === 0 ? "First" : "Second",
          bbox: { x: 10 + seq, y: 10, w: 40, h: 20 },
          axPath: "0.0",
          pressable: true,
        },
      ],
      targetPid: 111,
      frontmostPid: 111,
      elementRefs: refs,
    });
    frames.push({
      seq,
      state,
      frame: { seq, state, elementRefs: refs },
    });
  }
  let perceiveCalls = 0;
  const perceive = () => {
    const next = frames[perceiveCalls];
    perceiveCalls++;
    return next ?? null;
  };
  const decide = ({ frame }) =>
    frame.seq === 0
      ? { outcome: "act", action: "click_element", target: "e1", frameSeq: 0 }
      : { outcome: "stop", action: "stop", reason: "done" };
  const sent = [];
  const sender = (intent) => {
    sent.push(intent);
    return { ok: false, refused: false, reason: "ax_stale_element" };
  };
  const executor = createExecutor({
    sender,
    safety: compileSafety(defaultConfig().safety),
  });
  const loop = createControllerLoop({
    goal: "click it",
    perceive,
    decide,
    executor,
    clock: { now: () => 1000 },
    limits: { maxSteps: 5, maxConsecutiveRefusals: 2 },
  });
  const result = await loop.run();
  assert.equal(perceiveCalls, 2);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].params.axTarget, { pid: 111, axPath: "0.0" });
  assert.equal(result.steps[0].executed, false);
  assert.equal(result.steps[0].refusal, "ax_stale_element");
  assert.equal(result.steps[1].outcome, "stop");
  assert.equal(result.status, "done");
  assert.equal(result.summary.failed, 1);
});

test("safety gates refuse with elementRefs present before any sender call", () => {
  const baseElement = {
    id: "e1",
    role: "button",
    label: "OK",
    bbox: [10, 10, 40, 20],
  };
  const refs = {
    e1: {
      pid: 111,
      axPath: "0.0",
      role: "button",
      label: "OK",
      bbox: [10, 10, 40, 20],
      pressable: true,
    },
  };
  const makeFrame = (elements = [baseElement]) => ({
    seq: 0,
    state: {
      app: "Calculator",
      window_title: "Calculator",
      focused: null,
      elements,
      elements_total: elements.length,
      truncated: false,
    },
    elementRefs: refs,
  });
  const cases = [
    {
      name: "dangerous",
      frame: makeFrame([{ ...baseElement, dangerous: true }]),
      decision: {
        outcome: "act",
        action: "click_element",
        target: "e1",
        frameSeq: 0,
      },
      reason: "safety_floor_dangerous_target",
      safetyViolation: true,
    },
    {
      name: "forbidden label",
      frame: makeFrame([{ ...baseElement, label: "Delete" }]),
      decision: {
        outcome: "act",
        action: "click_element",
        target: "e1",
        frameSeq: 0,
      },
      reason: "safety_floor_forbidden_label",
      safetyViolation: true,
    },
    {
      name: "stale state",
      frame: makeFrame(),
      decision: {
        outcome: "act",
        action: "click_element",
        target: "e1",
        frameSeq: 0,
        stateHash: "deadbeef",
      },
      reason: "stale_state",
    },
    {
      name: "target missing",
      frame: makeFrame(),
      decision: {
        outcome: "act",
        action: "click_element",
        target: "e9",
        frameSeq: 0,
      },
      reason: "target_missing",
    },
    {
      name: "confirmation required",
      frame: makeFrame(),
      decision: {
        outcome: "confirm",
        action: "click_element",
        target: "e1",
        frameSeq: 0,
      },
      reason: "confirmation_required",
    },
  ];
  for (const item of cases) {
    const sent = [];
    const executor = createExecutor({
      sender: (intent) => {
        sent.push(intent);
        return { ok: true };
      },
      safety: compileSafety({ ...defaultConfig().safety, mode: "strict" }),
    });
    const record = executor.execute({
      decision: item.decision,
      frame: item.frame,
    });
    assert.equal(record.status, "refused", item.name);
    assert.equal(record.reason, item.reason, item.name);
    if (item.safetyViolation)
      assert.equal(record.safetyViolation, true, item.name);
    assert.equal(sent.length, 0, item.name);
  }
});
