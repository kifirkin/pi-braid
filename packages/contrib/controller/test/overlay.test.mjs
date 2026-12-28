import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_OVERLAY_OPTIONS,
  buildActionOverlayEvent,
  buildVerifyOverlayEvent,
  cocoaPointFromTopLeft,
  createMoveCoalescer,
  createOverlay,
  ensureOverlayBinary,
  formatActionChip,
  formatActionSentence,
  formatKeyChord,
  formatModelBadge,
  isPasswordLabel,
  isSecureElement,
  localFlippedPointFromTopLeft,
  normalizeOverlayOptions,
  overlayArgsFor,
  routeTopLeftPoint,
  sanitizeTextPreview,
  shapeOverlayEvent,
  shouldMaskTypedText,
  truncateText,
} from "../overlay.mjs";
import { createControllerLoop } from "../loop.mjs";

// ── Pure formatters ─────────────────────────────────────────────────────────

test("formatKeyChord maps modifiers in Apple order and names keys", () => {
  assert.deepEqual(formatKeyChord("cmd+shift+z"), ["⇧", "⌘", "Z"]);
  assert.deepEqual(formatKeyChord("shift+ctrl+alt+cmd+c"), [
    "⌃",
    "⌥",
    "⇧",
    "⌘",
    "C",
  ]);
  assert.deepEqual(formatKeyChord("ctrl+c"), ["⌃", "C"]);
  assert.deepEqual(formatKeyChord("meta+space"), ["⌘", "Space"]);
  assert.deepEqual(formatKeyChord("Enter"), ["Enter"]);
  assert.deepEqual(formatKeyChord("esc"), ["Esc"]);
  assert.deepEqual(formatKeyChord("up"), ["↑"]);
  assert.deepEqual(formatKeyChord("f5"), ["F5"]);
  assert.deepEqual(formatKeyChord("cmd++"), ["⌘", "+"]);
  assert.deepEqual(formatKeyChord("cmd+plus"), ["⌘", "+"]);
  assert.deepEqual(formatKeyChord(""), []);
  assert.deepEqual(formatKeyChord(null), []);
});

test("truncateText and sanitizeTextPreview keep previews bounded", () => {
  assert.equal(truncateText("  hello   world  ", 60), "hello world");
  assert.equal(truncateText("abcdefghij", 5), "abcd…");
  assert.equal(truncateText("anything", 0), "");
  assert.equal(
    sanitizeTextPreview("Привет,\nмир! Проверка 123", 24),
    "Привет, мир! Проверка 1…",
  );
  const long = sanitizeTextPreview("a".repeat(80), 24);
  assert.equal(long.length, 24);
  assert.ok(long.endsWith("…"));
  assert.equal(sanitizeTextPreview("line1\u0007line2"), "line1 line2");
});

test("formatActionSentence covers every controller action kind", () => {
  assert.equal(
    formatActionSentence({
      kind: "click_element",
      app: "Calculator",
      label: "Multiply",
    }),
    'Click Calculator "Multiply"',
  );
  assert.equal(
    formatActionSentence({ kind: "click_element", target: "e3" }),
    "Click element e3",
  );
  assert.equal(
    formatActionSentence({ kind: "click_point", x: 100.4, y: 220.6 }),
    "Click at 100, 221",
  );
  assert.equal(
    formatActionSentence({ kind: "type_text", text: "hello world" }),
    'Type "hello world"',
  );
  assert.equal(
    formatActionSentence({ kind: "type_text", text: "secret", masked: true }),
    "Type •••",
  );
  assert.equal(
    formatActionSentence({ kind: "key", chord: "shift+cmd+z" }),
    "Press ⇧⌘Z",
  );
  assert.equal(formatActionSentence({ kind: "scroll", dy: -5 }), "Scroll down");
  assert.equal(formatActionSentence({ kind: "scroll", dy: 4 }), "Scroll up");
  assert.equal(
    formatActionSentence({ kind: "open_app", name: "TextEdit" }),
    "Open TextEdit",
  );
  assert.equal(
    formatActionSentence({ kind: "focus_window", title: "Calculator" }),
    'Focus "Calculator"',
  );
  assert.equal(
    formatActionSentence({ kind: "launch_binary", binary: "dosbox-x" }),
    "Launch dosbox-x",
  );
  assert.equal(
    formatActionSentence({ kind: "run_shell", command: "ls -la" }),
    "Run shell: ls -la",
  );
  assert.equal(
    formatActionSentence({ kind: "stop", reason: "goal_reached" }),
    "Done: goal reached",
  );
  assert.equal(
    formatActionSentence({ kind: "drag", x: 10, y: 20 }),
    "Drag to 10, 20",
  );
});

test("formatActionChip and formatModelBadge build short labels", () => {
  assert.equal(formatActionChip({ kind: "key", chord: "cmd+c" }), "⌘C");
  assert.equal(
    formatActionChip({ kind: "click_element", label: "Multiply" }),
    "Multiply",
  );
  assert.equal(
    formatActionChip({ kind: "type_text", text: "hi", masked: true }),
    "•••",
  );
  assert.equal(formatModelBadge({ plannerVlm: true }), "VLM assist");
  assert.equal(
    formatModelBadge({ provider: "agent-zero", model: "qwen3-vl-235b-a22b" }),
    "VLM assist",
  );
  assert.equal(
    formatModelBadge({ provider: "agent-zero", model: "jev-latest" }),
    "JEV",
  );
  assert.equal(formatModelBadge({ model: "custom-small" }), "custom-small");
  assert.equal(formatModelBadge({}), "JEV");
});

// ── Privacy masking ─────────────────────────────────────────────────────────

test("password labels and secure fields mask typed text when privacyMask is on", () => {
  assert.equal(isPasswordLabel("Password"), true);
  assert.equal(isPasswordLabel("Пароль"), true);
  assert.equal(isPasswordLabel("Username"), false);
  assert.equal(isSecureElement({ role: "AXSecureTextField" }), true);
  assert.equal(
    isSecureElement({ role: "AXTextField", subrole: "AXSecureTextField" }),
    true,
  );
  assert.equal(isSecureElement({ role: "AXButton", label: "OK" }), false);
  assert.equal(
    shouldMaskTypedText({ privacyMask: true, label: "Password" }),
    true,
  );
  assert.equal(
    shouldMaskTypedText({ privacyMask: true, label: "Email" }),
    false,
  );
  assert.equal(
    shouldMaskTypedText({ privacyMask: false, label: "Password" }),
    false,
  );
  assert.equal(
    shouldMaskTypedText({ privacyMask: true, secure: true, label: "Note" }),
    true,
  );

  const shaped = shapeOverlayEvent(
    {
      type: "action",
      id: "a1",
      kind: "type_text",
      text: "hunter2",
      secure: true,
      label: "Password",
    },
    DEFAULT_OVERLAY_OPTIONS,
    { goal: "Sign in" },
  );
  assert.equal(shaped.text, "•••");
  assert.equal(shaped.masked, true);
  assert.equal(shaped.sentence, "Type •••");
  assert.equal(shaped.keyHud, true);

  const visible = shapeOverlayEvent(
    {
      type: "action",
      id: "a2",
      kind: "type_text",
      text: "Привет, мир! Проверка 123",
      label: "Note",
    },
    DEFAULT_OVERLAY_OPTIONS,
    { goal: "Type a note" },
  );
  assert.equal(visible.masked, false);
  assert.equal(visible.text, "Привет, мир! Проверка 1…");
  assert.equal(visible.sentence, 'Type "Привет, мир! Проверка 123"');

  const unmasked = shapeOverlayEvent(
    {
      type: "action",
      id: "a3",
      kind: "type_text",
      text: "hunter2",
      secure: true,
    },
    { ...DEFAULT_OVERLAY_OPTIONS, privacyMask: false },
    { goal: "Sign in" },
  );
  assert.equal(unmasked.masked, false);
  assert.equal(unmasked.text, "hunter2");
});

// ── Coordinate conversion ───────────────────────────────────────────────────

test("coordinate math converts top-left screen points to Cocoa and local flipped points", () => {
  const primaryHeight = 1117;
  assert.deepEqual(cocoaPointFromTopLeft({ x: 100, y: 50 }, primaryHeight), {
    x: 100,
    y: 1067,
  });
  const primaryFrame = { x: 0, y: 0, w: 1728, h: 1117 };
  assert.deepEqual(
    localFlippedPointFromTopLeft(
      { x: 100, y: 50 },
      primaryHeight,
      primaryFrame,
    ),
    { x: 100, y: 50 },
  );
  const secondaryFrame = { x: -1280, y: 0, w: 1280, h: 800 };
  assert.deepEqual(
    localFlippedPointFromTopLeft(
      { x: -1180, y: 417 },
      primaryHeight,
      secondaryFrame,
    ),
    { x: 100, y: 100 },
  );
  const frames = [primaryFrame, secondaryFrame];
  assert.deepEqual(
    routeTopLeftPoint({ x: 100, y: 50 }, primaryHeight, frames),
    { index: 0, local: { x: 100, y: 50 } },
  );
  assert.deepEqual(
    routeTopLeftPoint({ x: -1180, y: 417 }, primaryHeight, frames),
    { index: 1, local: { x: 100, y: 100 } },
  );
  // Slightly off-screen routes to the nearest screen instead of dropping.
  const off = routeTopLeftPoint({ x: 1900, y: 50 }, primaryHeight, frames);
  assert.equal(off.index, 0);
  assert.equal(routeTopLeftPoint({ x: 0, y: 0 }, primaryHeight, []), null);
});

// ── Event builders and shaping ──────────────────────────────────────────────

test("buildActionOverlayEvent resolves target geometry, params and secure state", () => {
  const state = {
    app: "Calculator",
    window_title: "Calculator",
    elements: [
      {
        id: "e1",
        role: "AXButton",
        label: "Multiply",
        bbox: [100, 200, 60, 40],
      },
      {
        id: "e2",
        role: "AXSecureTextField",
        label: "Password",
        bbox: [10, 10, 200, 30],
      },
    ],
  };
  const click = buildActionOverlayEvent({
    record: {
      kind: "click_element",
      status: "executed",
      params: { target: "e1", label: "Multiply", bbox: [100, 200, 60, 40] },
      intent: { params: { target: "e1", label: "Multiply" } },
    },
    step: { action: "click_element", target: "e1" },
    state,
    attemptSeq: 3,
    meta: { provider: "agent-zero", model: "qwen3-vl", plannerVlm: true },
  });
  assert.equal(click.id, "a3");
  assert.equal(click.attemptSeq, 3);
  assert.equal(click.app, "Calculator");
  assert.equal(click.label, "Multiply");
  assert.deepEqual(click.point, { x: 130, y: 220 });
  assert.equal(click.plannerVlm, true);

  const typed = buildActionOverlayEvent({
    record: {
      kind: "type_text",
      status: "executed",
      params: { text: "[text:6]", target: "e2" },
      intent: { params: { text: "hunter2", target: "e2", label: "Password" } },
    },
    step: { action: "type_text", target: "e2" },
    state,
    attemptSeq: 4,
  });
  assert.equal(typed.text, "hunter2");
  assert.equal(typed.secure, true);

  const redactedOnly = buildActionOverlayEvent({
    record: {
      kind: "type_text",
      status: "refused",
      refused: true,
      reason: "safety_floor",
      params: { text: "[redacted]" },
    },
    step: { action: "type_text" },
    state,
    attemptSeq: 5,
  });
  assert.equal(redactedOnly.text, null);
  assert.equal(redactedOnly.outcome, "refused");
  assert.equal(redactedOnly.reason, "safety_floor");

  const key = buildActionOverlayEvent({
    record: {
      kind: "key",
      status: "executed",
      params: { chord: "cmd+c" },
    },
    step: { action: "key" },
    state,
    attemptSeq: 6,
  });
  assert.equal(key.chord, "cmd+c");

  const verify = buildVerifyOverlayEvent(
    { attemptSeq: 4 },
    { verified: true, reason: "ax_changed" },
  );
  assert.deepEqual(verify, {
    type: "verify",
    id: "a4",
    attemptSeq: 4,
    verified: true,
    reason: "ax_changed",
  });
  assert.equal(buildVerifyOverlayEvent({}, { verified: true }), null);
});

test("shapeOverlayEvent gates components from options and formats wire payloads", () => {
  const baseEvent = {
    type: "action",
    id: "a1",
    kind: "click_element",
    app: "Calculator",
    label: "Multiply",
    point: { x: 130, y: 220 },
    provider: "local",
    model: "jev",
  };
  const full = shapeOverlayEvent(baseEvent, DEFAULT_OVERLAY_OPTIONS, {
    goal: "Compute 380000 multiplied by 1.15 in Calculator",
  });
  assert.equal(full.type, "action");
  assert.equal(full.caption, "Compute 380000 multiplied by 1.15 in Calculator");
  assert.equal(full.badge, "JEV");
  assert.equal(full.sentence, 'Click Calculator "Multiply"');
  assert.equal(full.status, "executed");
  assert.equal(full.trail, true);
  assert.equal(full.ripple, true);
  assert.equal(full.keyHud, false);
  assert.equal(full.chip, "Multiply");

  const minimal = shapeOverlayEvent(baseEvent, {
    ...DEFAULT_OVERLAY_OPTIONS,
    cursorTrails: false,
    clickRipples: false,
    showGoal: false,
    showModelTag: false,
  });
  assert.equal(minimal.caption, "");
  assert.equal(minimal.badge, "");
  assert.equal(minimal.trail, false);
  assert.equal(minimal.ripple, false);

  const key = shapeOverlayEvent(
    { type: "action", id: "a2", kind: "key", chord: "shift+cmd+z" },
    DEFAULT_OVERLAY_OPTIONS,
  );
  assert.deepEqual(key.keycaps, ["⇧", "⌘", "Z"]);
  assert.equal(key.keyHud, true);
  assert.equal(key.ripple, false);
  assert.equal(key.trail, false);
  assert.equal(key.sentence, "Press ⇧⌘Z");

  const typeHudOff = shapeOverlayEvent(
    { type: "action", id: "a3", kind: "type_text", text: "hello" },
    { ...DEFAULT_OVERLAY_OPTIONS, keystrokeHud: false },
  );
  assert.equal(typeHudOff.keyHud, false);
  assert.equal(typeHudOff.text, "hello");

  const longGoal = shapeOverlayEvent(
    { type: "active", goal: "x".repeat(90), badge: "JEV" },
    DEFAULT_OVERLAY_OPTIONS,
  );
  assert.equal(longGoal.goal.length, 60);
  assert.ok(longGoal.goal.endsWith("…"));

  assert.deepEqual(shapeOverlayEvent({ type: "idle" }), { type: "idle" });
  assert.equal(shapeOverlayEvent({ type: "action", id: "x" }), null);
  assert.equal(shapeOverlayEvent(null), null);

  const drag = shapeOverlayEvent(
    {
      type: "action",
      id: "a4",
      kind: "drag",
      point: { x: 5, y: 5 },
      from: { x: 1, y: 2 },
      to: { x: 3, y: 4 },
    },
    DEFAULT_OVERLAY_OPTIONS,
  );
  assert.deepEqual(drag.drag, { from: { x: 1, y: 2 }, to: { x: 3, y: 4 } });
});

test("normalizeOverlayOptions fills defaults and overlayArgsFor serializes them", () => {
  const normalized = normalizeOverlayOptions({
    enabled: true,
    durationMs: 99999,
    position: "bogus",
    cursorTrails: "yes",
  });
  assert.equal(normalized.enabled, true);
  assert.equal(normalized.durationMs, 10000);
  assert.equal(normalized.position, "top-center");
  assert.equal(normalized.cursorTrails, false);
  assert.equal(normalized.privacyMask, true);
  const args = overlayArgsFor({
    enabled: true,
    position: "top-right",
    keyHudPosition: "bottom-left",
    durationMs: 2000,
    trailDurationMs: 500,
    cursorTrails: false,
    clickRipples: true,
    keystrokeHud: true,
    showGoal: true,
    showModelTag: false,
    privacyMask: true,
  });
  assert.deepEqual(args, [
    "--position",
    "top-right",
    "--key-hud-position",
    "bottom-left",
    "--duration-ms",
    "2000",
    "--trail-duration-ms",
    "500",
    "--cursor-trails",
    "0",
    "--click-ripples",
    "1",
    "--keystroke-hud",
    "1",
    "--show-goal",
    "1",
    "--show-model-tag",
    "0",
    "--privacy-mask",
    "1",
  ]);
});

test("createMoveCoalescer keeps one event per interval window", () => {
  let time = 1000;
  const coalescer = createMoveCoalescer({
    minIntervalMs: 33,
    now: () => time,
  });
  assert.equal(coalescer.shouldEmit(), true);
  time += 10;
  assert.equal(coalescer.shouldEmit(), false);
  time += 23;
  assert.equal(coalescer.shouldEmit(), true);
  coalescer.reset();
  assert.equal(coalescer.shouldEmit(), true);
});

// ── Binary cache and pipe lifecycle ─────────────────────────────────────────

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeChild() {
  const child = new EventEmitter();
  const writes = [];
  child.exitCode = null;
  child.destroyedStdin = false;
  child.stdin = new EventEmitter();
  child.stdin.destroyed = false;
  child.stdin.write = (chunk) => {
    writes.push(String(chunk));
    return true;
  };
  child.stdin.end = () => {
    child.stdin.destroyed = true;
    setImmediate(() => {
      child.exitCode = 0;
      child.emit("exit", 0);
    });
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {
    child.exitCode = 0;
    child.emit("exit", 0);
  };
  child.writes = writes;
  return child;
}

test("ensureOverlayBinary compiles once into a hash-keyed cache and reuses it", (t) => {
  const cacheRoot = tempDir(t, "overlay-bin-");
  const sourcePath = join(cacheRoot, "fake.swift");
  writeFileSync(sourcePath, "// fake swift source\n");
  let compileCalls = 0;
  const compile = (_source, output) => {
    compileCalls += 1;
    writeFileSync(output, "binary");
    return { status: 0, stderr: "" };
  };
  const first = ensureOverlayBinary({ sourcePath, cacheRoot, compile });
  assert.equal(first.compiled, true);
  assert.equal(existsSync(first.binary), true);
  assert.equal(compileCalls, 1);
  const second = ensureOverlayBinary({ sourcePath, cacheRoot, compile });
  assert.equal(second.compiled, false);
  assert.equal(second.binary, first.binary);
  assert.equal(compileCalls, 1);

  assert.throws(
    () =>
      ensureOverlayBinary({
        sourcePath,
        cacheRoot: join(cacheRoot, "fresh-cache"),
        compile: () => ({ status: 1, stderr: "syntax error" }),
      }),
    /swiftc failed with exit 1: syntax error/,
  );
});

test("createOverlay is inert when disabled and writes shaped NDJSON when enabled", async (t) => {
  const inert = createOverlay({ options: { enabled: false } });
  assert.equal(inert.enabled, false);
  assert.equal(inert.emit({ type: "idle" }), false);
  await inert.close();

  const dir = tempDir(t, "overlay-pipe-");
  const sourcePath = join(dir, "fake.swift");
  writeFileSync(sourcePath, "// source\n");
  const child = fakeChild();
  let spawned = null;
  const overlay = createOverlay({
    options: { enabled: true, durationMs: 1500 },
    sourcePath,
    cacheRoot: join(dir, "cache"),
    compile: (_source, output) => {
      writeFileSync(output, "binary");
      return { status: 0 };
    },
    spawnImpl: (binary, args) => {
      spawned = { binary, args };
      return child;
    },
  });
  assert.equal(overlay.enabled, true);
  assert.ok(spawned.args.includes("--duration-ms"));
  assert.equal(overlay.emit({ type: "active", goal: "Open Calculator" }), true);
  assert.equal(
    overlay.emit({
      type: "action",
      id: "a1",
      kind: "key",
      chord: "cmd+c",
    }),
    true,
  );
  const lines = child.writes.map((line) => JSON.parse(line.trim()));
  assert.equal(lines[0].type, "active");
  assert.equal(lines[0].goal, "Open Calculator");
  assert.equal(lines[1].type, "action");
  assert.deepEqual(lines[1].keycaps, ["⌘", "C"]);
  assert.equal(overlay.emit({ type: "unknown" }), false);

  // A destroyed pipe after helper exit never throws into the control loop.
  child.stdin.destroyed = true;
  assert.equal(overlay.emit({ type: "idle" }), false);
  // A write that throws is swallowed and marks the emitter dead.
  const originalWrite = child.stdin.write;
  child.stdin.destroyed = false;
  child.stdin.write = () => {
    throw new Error("EPIPE");
  };
  assert.equal(overlay.emit({ type: "idle" }), false);
  child.stdin.write = originalWrite;
  child.stdin.destroyed = false;

  await overlay.close();
  assert.equal(
    child.writes.some((line) => line.includes('"quit"')),
    true,
  );
});

test("createOverlay stays inert and logs when the helper cannot compile", () => {
  const logs = [];
  const overlay = createOverlay({
    options: { enabled: true },
    sourcePath: "/nonexistent/overlay.swift",
    log: (line) => logs.push(line),
  });
  assert.equal(overlay.enabled, false);
  assert.equal(overlay.emit({ type: "idle" }), false);
  assert.match(logs.join("\n"), /overlay disabled/);
});

test("ready handshake resolves on the helper ready line and status events reach listeners", async (t) => {
  const dir = tempDir(t, "overlay-ready-");
  const sourcePath = join(dir, "fake.swift");
  writeFileSync(sourcePath, "// source\n");
  const child = fakeChild();
  const overlay = createOverlay({
    options: { enabled: true },
    sourcePath,
    cacheRoot: join(dir, "cache"),
    compile: (_source, output) => {
      writeFileSync(output, "binary");
      return { status: 0 };
    },
    spawnImpl: () => child,
    readyTimeoutMs: 50,
  });
  const events = [];
  overlay.onEvent((message) => events.push(message));
  child.stdout.emit(
    "data",
    Buffer.from(
      `${JSON.stringify({ type: "ready", protocol: 1, screens: [{ x: 0, y: 0, w: 1440, h: 900 }] })}\n`,
    ),
  );
  const ready = await overlay.ready;
  assert.equal(ready.protocol, 1);
  assert.equal(ready.screens[0].w, 1440);
  child.stdout.emit(
    "data",
    Buffer.from(`${JSON.stringify({ type: "status" })}\n`),
  );
  assert.equal(events.length, 1);
  await overlay.close();
});

// ── Loop integration ────────────────────────────────────────────────────────

test("controller loop emits active, action, verify and idle overlay events", async () => {
  const events = [];
  const overlay = {
    emit(event) {
      events.push(event);
    },
  };
  const state = {
    app: "Calculator",
    window_title: "Calculator",
    elements: [
      {
        id: "e1",
        role: "AXButton",
        label: "Multiply",
        bbox: [100, 200, 60, 40],
      },
    ],
  };
  const frames = [
    { state, frame: { seq: 1, screenshot: { sha256: "frame-1" } } },
    { state, frame: { seq: 2, screenshot: { sha256: "frame-2" } } },
    { state, frame: { seq: 3, screenshot: { sha256: "frame-3" } } },
    { state, frame: { seq: 4, screenshot: { sha256: "frame-4" } } },
  ];
  let frameIndex = 0;
  let decisions = 0;
  const perceive = () => {
    if (frameIndex >= frames.length) return null;
    const next = frames[frameIndex++];
    return { state: next.state, frame: next.frame };
  };
  const decide = () => {
    decisions += 1;
    if (decisions === 1) {
      return {
        outcome: "act",
        action: "click_element",
        target: "e1",
        label: "Multiply",
        bbox: [100, 200, 60, 40],
        provider: "local",
        model: "jev",
      };
    }
    return { outcome: "stop", action: "stop", reason: "goal_reached" };
  };
  const executor = {
    execute: ({ decision }) => ({
      ok: true,
      refused: false,
      failed: false,
      kind: decision.action,
      action: decision.action,
      target: decision.target ?? null,
      params: { target: decision.target, label: decision.label },
      effect: { kind: "clicked", x: 130, y: 220 },
      status: "executed",
      intentId: "intent-1",
      at: 1000,
    }),
    verifyEffect: () => ({ verified: true, reason: "ax_changed" }),
  };
  const loop = createControllerLoop({
    goal: "Click Multiply in Calculator",
    perceive,
    decide,
    executor,
    limits: { maxSteps: 4 },
    overlay,
  });
  const result = await loop.run();
  assert.ok(
    ["done", "goal_reached", "stopped", "completed"].includes(result.status) ||
      result.status !== "running",
  );
  const types = events.map((event) => event.type);
  assert.equal(types[0], "active");
  assert.ok(types.includes("action"));
  assert.ok(types.includes("verify"));
  assert.equal(types[types.length - 1], "idle");
  const action = events.find((event) => event.type === "action");
  assert.equal(action.kind, "click_element");
  assert.equal(action.label, "Multiply");
  assert.deepEqual(action.point, { x: 130, y: 220 });
  assert.equal(action.provider, "local");
  assert.equal(action.model, "jev");
  const verify = events.find((event) => event.type === "verify");
  assert.equal(verify.id, action.id);
  assert.equal(verify.verified, true);
});

test("controller loop tolerates a throwing overlay emitter", async () => {
  const state = { app: "Finder", window_title: "Finder", elements: [] };
  let step = 0;
  const perceive = () => ({
    state,
    frame: { seq: ++step, screenshot: { sha256: `s-${step}` } },
  });
  const executor = {
    execute: () => ({
      ok: true,
      refused: false,
      failed: false,
      kind: "key",
      action: "key",
      params: { chord: "cmd+n" },
      effect: { kind: "key", key: "cmd+n" },
      status: "executed",
      intentId: "i1",
      at: 1000,
    }),
    verifyEffect: () => ({ verified: true, reason: "ax_changed" }),
  };
  let decisions = 0;
  const loop = createControllerLoop({
    goal: "Open a window",
    perceive,
    decide: () => {
      decisions += 1;
      if (decisions === 1) {
        return { outcome: "act", action: "key", key: "cmd+n" };
      }
      return { outcome: "stop", action: "stop", reason: "goal_reached" };
    },
    executor,
    limits: { maxSteps: 3 },
    overlay: {
      emit() {
        throw new Error("overlay broke");
      },
    },
  });
  const result = await loop.run();
  assert.notEqual(result.status, "running");
  assert.ok(result.summary.executed >= 1);
});
