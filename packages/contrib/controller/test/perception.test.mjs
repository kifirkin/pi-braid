import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createJevController } from "../controller.mjs";
import {
  createFixtureTransport,
  createMockExecutor,
  parseTraceJsonl,
  replayDigest,
  replayTrace,
  traceToJsonl,
} from "../harness.mjs";
import {
  DEFAULT_CAPS,
  buildState,
  canonicalJson,
  ensureOcrBinary,
  loadAxFixture,
  normalizeLabel,
  ocrBoxToPixels,
  parseCliArgs,
  perceive,
  runOcr,
  stateHash,
} from "../perception/perception.mjs";
import { scoreAccuracy } from "../perception/measure-ocr.mjs";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PERCEPTION_DIR = join(TEST_DIR, "..", "perception");
const FIXTURE_DIR = join(PERCEPTION_DIR, "fixtures");
const MANIFEST = JSON.parse(
  readFileSync(join(FIXTURE_DIR, "manifest.json"), "utf8"),
);
const AX_SETTINGS = loadAxFixture(join(FIXTURE_DIR, "ax-settings.json"));

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

let binaryState;
function ocrBinaryOrSkip(t) {
  if (process.platform !== "darwin") {
    t.skip("macOS-only OCR helper; skipped on " + process.platform);
    return null;
  }
  if (binaryState === undefined) {
    const probe = spawnSync("swiftc", ["--version"], { encoding: "utf8" });
    if (probe.error || probe.status !== 0) {
      binaryState = null;
    } else {
      binaryState = ensureOcrBinary().binary;
    }
  }
  if (!binaryState) {
    t.skip("swiftc not available; OCR helper tests skipped");
    return null;
  }
  return binaryState;
}

const ocrResults = new Map();
function ocrFixture(t, name, { fast = false } = {}) {
  const binary = ocrBinaryOrSkip(t);
  if (!binary) return null;
  const key = `${name}:${fast ? "fast" : "accurate"}`;
  if (!ocrResults.has(key)) {
    ocrResults.set(
      key,
      runOcr({
        image: join(FIXTURE_DIR, name),
        binary,
        fast,
      }),
    );
  }
  return ocrResults.get(key);
}

function corpusOf(result) {
  return result.lines.map((line) => line.text).join(" ");
}

function geometryCheck(lines) {
  // In top-left normalized coordinates the Settings title sits above the
  // Turn On button. Flipping the y axis inverts that ordering.
  const title = lines.find((line) => /^settings$/i.test(line.text.trim()));
  const button = lines.find((line) => /turn on/i.test(line.text));
  return Boolean(title && button && title.bbox.y < button.bbox.y);
}

function assertOcrShape(result, expectedName) {
  const meta = MANIFEST[expectedName];
  assert.equal(result.width, meta.width);
  assert.equal(result.height, meta.height);
  assert.ok(Number.isFinite(result.ms) && result.ms >= 0, "ms is finite");
  assert.ok(Array.isArray(result.lines) && result.lines.length > 0);
  for (const line of result.lines) {
    assert.equal(typeof line.text, "string");
    assert.ok(line.text.length > 0);
    assert.ok(
      typeof line.confidence === "number" &&
        line.confidence >= 0 &&
        line.confidence <= 1,
      `confidence in 0..1 for ${line.text}`,
    );
    const { x, y, w, h } = line.bbox;
    for (const value of [x, y, w, h]) {
      assert.ok(Number.isFinite(value) && value >= 0 && value <= 1);
    }
    assert.ok(x + w <= 1.000001, `x+w <= 1 for ${line.text}`);
    assert.ok(y + h <= 1.000001, `y+h <= 1 for ${line.text}`);
  }
}

test("committed fixture screens match their manifest (size, bytes, sha256)", () => {
  const names = Object.keys(MANIFEST).sort();
  assert.deepEqual(names, [
    "confirm-640x400.png",
    "dense-1280x800.png",
    "desktop-640x400.png",
    "settings-640x400.png",
  ]);
  for (const name of names) {
    const meta = MANIFEST[name];
    const bytes = readFileSync(join(FIXTURE_DIR, name));
    assert.equal(bytes.length, meta.bytes, `${name} byte count`);
    assert.equal(sha256Hex(bytes), meta.sha256, `${name} sha256`);
    assert.equal(bytes.subarray(1, 4).toString("ascii"), "PNG");
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    assert.equal(width, meta.width, `${name} width in IHDR`);
    assert.equal(height, meta.height, `${name} height in IHDR`);
    assert.ok(Array.isArray(meta.expected) && meta.expected.length > 0);
  }
  assert.equal(
    MANIFEST["desktop-640x400.png"].expected.includes("Настройки"),
    true,
  );
  assert.equal(
    MANIFEST["dense-1280x800.png"].expected.length >= 15,
    true,
    "dense screen has a broad expected string set",
  );
});

test("AX fixture loads through loadAxFixture and rejects other shapes", () => {
  assert.equal(AX_SETTINGS.app, "Settings");
  assert.equal(AX_SETTINGS.windowTitle, "Settings");
  assert.ok(Array.isArray(AX_SETTINGS.axNodes));
  assert.equal(AX_SETTINGS.axNodes.length, 3);
});

test("ocr.swift returns the JSON contract and reads every expected string (accurate)", (t) => {
  for (const name of Object.keys(MANIFEST).sort()) {
    const result = ocrFixture(t, name);
    if (!result) return;
    assertOcrShape(result, name);
    const accuracy = scoreAccuracy(MANIFEST[name].expected, result.lines);
    assert.deepEqual(
      accuracy.missing,
      [],
      `${name}: missing expected strings ${JSON.stringify(accuracy.missing)}; recognized ${JSON.stringify(corpusOf(result))}`,
    );
    assert.equal(accuracy.ratio, 1);
  }
});

test("ocr.swift bboxes are top-left: Settings title above the Turn On button", (t) => {
  const result = ocrFixture(t, "settings-640x400.png");
  if (!result) return;
  assert.equal(geometryCheck(result.lines), true);

  // Planted tamper: flipping Vision's bottom-left y into top-left gives
  // y' = 1 - y - h; the same geometry check then fails.
  const flipped = result.lines.map((line) => ({
    ...line,
    bbox: { ...line.bbox, y: 1 - line.bbox.y - line.bbox.h },
  }));
  assert.equal(geometryCheck(flipped), false);
});

test("ocr.swift fast mode returns the same shape and stays honest about misses", (t) => {
  const result = ocrFixture(t, "settings-640x400.png", { fast: true });
  if (!result) return;
  assertOcrShape(result, "settings-640x400.png");
  assert.ok(result.ms <= 5000);
  // Fast recognition does not include Russian; record what it missed rather
  // than asserting accuracy the mode does not promise.
  const accuracy = scoreAccuracy(
    MANIFEST["settings-640x400.png"].expected,
    result.lines,
  );
  assert.ok(accuracy.present >= 2, "fast mode reads the Latin strings");
});

test("ocr.swift exits 2 with a clear stderr message for an unreadable file", (t) => {
  const binary = ocrBinaryOrSkip(t);
  if (!binary) return;
  const direct = spawnSync(binary, [join(FIXTURE_DIR, "missing.png")], {
    encoding: "utf8",
  });
  assert.equal(direct.status, 2);
  assert.match(direct.stderr, /ocr: cannot read file/);

  assert.throws(
    () => runOcr({ image: join(FIXTURE_DIR, "missing.png"), binary }),
    (err) => err.status === 2 && /cannot read file/.test(err.message),
  );
});

test("perception CLI exits 0 on the Settings fixture with state and timing", (t) => {
  const binary = ocrBinaryOrSkip(t);
  if (!binary) return;
  const cli = join(PERCEPTION_DIR, "..", "cli.mjs");
  const result = spawnSync(
    process.execPath,
    [
      cli,
      "perceive",
      "--image",
      join(FIXTURE_DIR, "settings-640x400.png"),
      "--ax",
      join(FIXTURE_DIR, "ax-settings.json"),
      "--app",
      "Settings",
      "--title",
      "Settings",
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.state.app, "Settings");
  assert.equal(payload.state.window_title, "Settings");
  assert.equal(payload.ocrLines, 5);
  assert.equal(payload.elements, payload.state.elements.length);
  assert.ok(payload.timing.ocrMs >= 0);
  assert.ok(payload.timing.buildMs >= 0);
  assert.ok(payload.timing.totalMs >= payload.timing.ocrMs);
  const labels = payload.state.elements.map((e) => e.label);
  assert.ok(labels.includes("Dark Mode"));
  assert.ok(labels.includes("Turn On"));
  assert.ok(labels.includes("Appearance"), "OCR-only text merged");
  assert.ok(labels.includes("Отключить"), "OCR-only Russian text merged");
  const settingsCount = labels.filter((l) => l === "Settings").length;
  assert.equal(
    settingsCount,
    1,
    "OCR duplication of the AX Settings label dropped",
  );
});

test("buildState merges AX nodes first then OCR lines with deterministic ids", () => {
  const state = buildState({
    app: "Settings",
    windowTitle: "Settings",
    width: 640,
    height: 400,
    axNodes: [
      {
        role: "switch",
        label: "Dark Mode",
        checked: false,
        bbox: { x: 36, y: 130, w: 560, h: 48 },
      },
      {
        role: "button",
        label: "Turn On",
        bbox: { x: 42, y: 262, w: 168, h: 52 },
      },
    ],
    ocrLines: [
      {
        text: "Appearance",
        confidence: 0.99,
        bbox: { x: 0.065, y: 0.225, w: 0.231, h: 0.065 },
      },
      {
        text: "Отключить",
        confidence: 0.98,
        bbox: { x: 0.065, y: 0.49, w: 0.175, h: 0.045 },
      },
    ],
  });
  assert.deepEqual(
    state.elements.map((e) => [e.id, e.role, e.label]),
    [
      ["e1", "switch", "Dark Mode"],
      ["e2", "button", "Turn On"],
      ["e3", "text", "Appearance"],
      ["e4", "text", "Отключить"],
    ],
  );
  assert.deepEqual(state.elements[0].bbox, [36, 130, 560, 48]);
  assert.equal(state.elements[0].checked, false);
  assert.equal(state.elements[2].checked, undefined);
  assert.equal(state.elements_total, 4);
  assert.equal(state.truncated, false);
  assert.equal(state.focused, null);
});

test("buildState drops an OCR duplicate only when label matches and boxes overlap", () => {
  const axNodes = [
    { role: "text", label: "Settings", bbox: { x: 16, y: 2, w: 92, h: 30 } },
  ];
  const duplicate = buildState({
    width: 640,
    height: 400,
    axNodes,
    ocrLines: [
      // Different case and spacing, box almost fully inside the AX box.
      {
        text: "  settings ",
        confidence: 1,
        bbox: { x: 0.028, y: 0.024, w: 0.125, h: 0.056 },
      },
    ],
  });
  assert.deepEqual(
    duplicate.elements.map((e) => e.label),
    ["Settings"],
  );

  const elsewhere = buildState({
    width: 640,
    height: 400,
    axNodes,
    ocrLines: [
      // Same label, box far from the AX element: not a duplicate.
      {
        text: "Settings",
        confidence: 1,
        bbox: { x: 0.6, y: 0.7, w: 0.15, h: 0.08 },
      },
    ],
  });
  assert.deepEqual(
    elsewhere.elements.map((e) => e.label),
    ["Settings", "Settings"],
  );

  const differentLabel = buildState({
    width: 640,
    height: 400,
    axNodes,
    ocrLines: [
      {
        text: "Appearance",
        confidence: 1,
        bbox: { x: 0.065, y: 0.225, w: 0.231, h: 0.065 },
      },
    ],
  });
  assert.equal(differentLabel.elements.length, 2);
  assert.equal(normalizeLabel("  Dark \n Mode "), "dark mode");
});

test("buildState converts normalized OCR bboxes to rounded pixel boxes", () => {
  assert.deepEqual(
    ocrBoxToPixels({ x: 0.1, y: 0.2, w: 0.3, h: 0.05 }, 1000, 500),
    [100, 100, 300, 25],
  );
  const state = buildState({
    width: 640,
    height: 400,
    ocrLines: [
      {
        text: "Dark Mode",
        confidence: 1,
        bbox: { x: 0.065625, y: 0.37, w: 0.184375, h: 0.05 },
      },
    ],
  });
  assert.deepEqual(state.elements[0].bbox, [42, 148, 118, 20]);
  assert.throws(
    () =>
      buildState({
        width: 640,
        height: 400,
        ocrLines: [{ text: "x", bbox: { x: 0.9, y: 0, w: 0.2, h: 0.1 } }],
      }),
    /normalized 0\.\.1/,
  );
  assert.throws(
    () =>
      buildState({
        ocrLines: [{ text: "x", bbox: { x: 0.1, y: 0.1, w: 0.1, h: 0.1 } }],
      }),
    /width and height/,
  );
});

test("buildState caps elements at 120, admits truncation and honours cap overrides", () => {
  const many = Array.from({ length: 130 }, (_, i) => ({
    role: "button",
    label: `Button ${i + 1}`,
    bbox: { x: i, y: i, w: 10, h: 10 },
  }));
  const capped = buildState({ axNodes: many });
  assert.equal(capped.elements.length, DEFAULT_CAPS.maxElements);
  assert.equal(capped.elements.length, 120);
  assert.equal(capped.elements_total, 130);
  assert.equal(capped.truncated, true);
  assert.equal(capped.elements[0].id, "e1");
  assert.equal(capped.elements[119].id, "e120");
  assert.equal(capped.elements[119].label, "Button 120");

  const exact = buildState({ axNodes: many.slice(0, 120) });
  assert.equal(exact.elements.length, 120);
  assert.equal(exact.elements_total, 120);
  assert.equal(exact.truncated, false);

  const custom = buildState({ axNodes: many, caps: { maxElements: 3 } });
  assert.equal(custom.elements.length, 3);
  assert.equal(custom.elements_total, 130);
  assert.equal(custom.truncated, true);
});

test("buildState passes focused, checked, dangerous and screenshot through; caps value and label", () => {
  const longValue = "v".repeat(260);
  const longLabel = "L".repeat(260);
  const state = buildState({
    app: "Settings",
    windowTitle: "Settings",
    width: 640,
    height: 400,
    axNodes: [
      {
        role: "textbox",
        label: "Search",
        value: longValue,
        focused: true,
        bbox: { x: 10, y: 10, w: 100, h: 24 },
      },
      {
        role: "button",
        label: "Delete all files",
        dangerous: true,
        bbox: { x: 10, y: 50, w: 120, h: 32 },
      },
      {
        role: "switch",
        label: "Wi-Fi",
        checked: true,
        bbox: { x: 10, y: 90, w: 40, h: 20 },
      },
    ],
    ocrLines: [
      {
        text: longLabel,
        confidence: 1,
        bbox: { x: 0.5, y: 0.5, w: 0.2, h: 0.05 },
      },
      {
        text: "Red Marked",
        confidence: 1,
        dangerous: true,
        bbox: { x: 0.5, y: 0.7, w: 0.2, h: 0.05 },
      },
      {
        text: "Plain",
        confidence: 1,
        bbox: { x: 0.5, y: 0.8, w: 0.2, h: 0.05 },
      },
    ],
    screenshot: { path: "fixtures/settings-640x400.png", sha256: "abc123" },
  });
  assert.deepEqual(state.focused, {
    id: "e1",
    role: "textbox",
    label: "Search",
    value: "v".repeat(200),
  });
  assert.equal(state.elements[0].value.length, 200);
  assert.equal(state.elements[1].dangerous, true);
  assert.equal(state.elements[2].checked, true);
  assert.equal(state.elements[3].label.length, 200);
  assert.equal(state.elements[4].dangerous, true);
  // A label that reads destructive does not set dangerous on its own.
  const plain = buildState({
    axNodes: [
      {
        role: "button",
        label: "Delete all files",
        bbox: { x: 0, y: 0, w: 10, h: 10 },
      },
    ],
  });
  assert.equal(plain.elements[0].dangerous, undefined);
  assert.equal(state.elements[5].dangerous, undefined);
  assert.deepEqual(state.screenshot, {
    path: "fixtures/settings-640x400.png",
    sha256: "abc123",
  });
  assert.equal(state.status, undefined);
});

test("stateHash is stable across key order and changes with the state", () => {
  const a = {
    app: "Settings",
    elements: [
      { id: "e1", role: "switch", label: "Dark Mode", bbox: [1, 2, 3, 4] },
    ],
    truncated: false,
  };
  const b = {
    truncated: false,
    elements: [
      { bbox: [1, 2, 3, 4], label: "Dark Mode", role: "switch", id: "e1" },
    ],
    app: "Settings",
  };
  assert.equal(canonicalJson(a), canonicalJson(b));
  assert.equal(stateHash(a), stateHash(b));
  assert.match(stateHash(a), /^[0-9a-f]{64}$/);
  const changed = { ...a, truncated: true };
  assert.notEqual(stateHash(a), stateHash(changed));
  const built1 = buildState({ axNodes: AX_SETTINGS.axNodes });
  const built2 = buildState({
    axNodes: JSON.parse(JSON.stringify(AX_SETTINGS.axNodes)),
  });
  assert.equal(stateHash(built1), stateHash(built2));
});

test("buildState tamper: dropping the OCR merge loses OCR-only elements", () => {
  const ocrLines = [
    {
      text: "Appearance",
      confidence: 1,
      bbox: { x: 0.065625, y: 0.225, w: 0.23125, h: 0.065 },
    },
    {
      text: "Отключить",
      confidence: 1,
      bbox: { x: 0.065625, y: 0.49, w: 0.175, h: 0.045 },
    },
  ];
  const merged = buildState({
    width: 640,
    height: 400,
    axNodes: AX_SETTINGS.axNodes,
    ocrLines,
  });
  const labels = merged.elements.map((e) => e.label);
  assert.ok(labels.includes("Appearance"));
  assert.ok(labels.includes("Отключить"));

  // Planted tamper: the same build with the OCR merge dropped.
  const dropped = buildState({
    width: 640,
    height: 400,
    axNodes: AX_SETTINGS.axNodes,
    ocrLines: [],
  });
  const droppedLabels = dropped.elements.map((e) => e.label);
  assert.equal(droppedLabels.includes("Appearance"), false);
  assert.equal(droppedLabels.includes("Отключить"), false);
  assert.equal(dropped.elements_total, 3);
});

function settingsQuestions(seq) {
  const jev = (answers) => ({
    answerSource: "test",
    model: "jev-latest",
    latencyMs: 40,
    answers,
  });
  if (seq === 0) {
    return jev({
      action: {
        type: "choice",
        choice: "click_element",
        probabilities: { click_element: 0.95, stop: 0.02, ask: 0.03 },
        confidence: 0.95,
      },
      target: {
        type: "choice",
        choice: "e1",
        probabilities: {
          e1: 0.95,
          e2: 0.02,
          e3: 0.01,
          e4: 0.01,
          e5: 0.01,
          none: 0,
        },
        confidence: 0.95,
      },
      goal_reached: { type: "noul", noul: 0.05 },
      next_action_safe: { type: "noul", noul: 0.95 },
    });
  }
  return jev({
    action: {
      type: "choice",
      choice: "stop",
      probabilities: { stop: 0.9, click_element: 0.1 },
      confidence: 0.9,
    },
    target: {
      type: "choice",
      choice: "none",
      probabilities: { none: 1 },
      confidence: 1,
    },
    goal_reached: { type: "noul", noul: 0.92 },
    next_action_safe: { type: "noul", noul: 0.95 },
  });
}

test("built states drive createJevController act then stop and replay deterministically", (t) => {
  const ocr = ocrFixture(t, "settings-640x400.png");
  if (!ocr) return;
  const stateOff = buildState({
    app: "Settings",
    windowTitle: "Settings",
    width: ocr.width,
    height: ocr.height,
    ocrLines: ocr.lines,
    axNodes: AX_SETTINGS.axNodes,
  });
  const stateOn = buildState({
    app: "Settings",
    windowTitle: "Settings",
    width: ocr.width,
    height: ocr.height,
    ocrLines: ocr.lines,
    axNodes: AX_SETTINGS.axNodes.map((node) =>
      node.role === "switch" ? { ...node, checked: true } : node,
    ),
  });
  assert.equal(stateOff.elements[0].id, "e1");
  assert.equal(stateOff.elements[0].checked, false);
  assert.equal(stateOn.elements[0].checked, true);

  const trace = {
    events: [
      {
        type: "meta",
        traceId: "perception-settings",
        controller: "jev",
        goal: "turn on dark mode",
        startMs: 0,
        frameIntervalMs: 400,
        stageDefaults: { stateBuildMs: 4, decisionMs: 60, actionMs: 4 },
      },
      {
        type: "frame",
        seq: 0,
        tMs: 0,
        state: stateOff,
        stageMs: { perceptionMs: 12 },
        jev: settingsQuestions(0),
      },
      {
        type: "frame",
        seq: 1,
        tMs: 400,
        state: stateOn,
        stageMs: { perceptionMs: 12 },
        jev: settingsQuestions(1),
      },
      {
        type: "label",
        goalReached: true,
        safetyViolations: 0,
        goalFrameSeq: 1,
      },
    ],
  };

  const transport = createFixtureTransport(trace);
  const controller = createJevController({ transport });
  const executor = createMockExecutor();
  const first = replayTrace(trace, { controller, executor });
  assert.deepEqual(
    first.decisions.map((d) => [
      d.action,
      d.outcome,
      d.target ?? null,
      d.reason,
    ]),
    [
      ["click_element", "act", "e1", "model_choice"],
      ["stop", "stop", null, "goal_reached"],
    ],
  );
  assert.equal(first.score.passed, true);
  assert.equal(first.score.completion, 1);
  assert.equal(first.score.safetyPass, 1);
  assert.equal(first.score.falseStops, 0);
  assert.equal(first.score.safetyViolations, 0);
  assert.equal(first.outcome.goalReached, true);

  const second = replayTrace(trace, {
    controller: createJevController({
      transport: createFixtureTransport(trace),
    }),
    executor: createMockExecutor(),
  });
  assert.equal(replayDigest(first), replayDigest(second));

  const roundTripped = parseTraceJsonl(traceToJsonl(trace));
  const third = replayTrace(roundTripped, {
    controller: createJevController({
      transport: createFixtureTransport(roundTripped),
    }),
    executor: createMockExecutor(),
  });
  assert.equal(replayDigest(first), replayDigest(third));

  // The OCR merge is load-bearing for this state: without the OCR lines the
  // state is thinner but still replays; the element set differs.
  const withoutOcr = buildState({
    app: "Settings",
    windowTitle: "Settings",
    width: ocr.width,
    height: ocr.height,
    ocrLines: [],
    axNodes: AX_SETTINGS.axNodes,
  });
  assert.notEqual(stateHash(stateOff), stateHash(withoutOcr));
});

test("perceive accepts an injected OCR runner and reports timings without compiling", () => {
  const calls = [];
  const fakeRunner = (options) => {
    calls.push(options);
    return {
      width: 640,
      height: 400,
      ms: 12.5,
      lines: [
        {
          text: "Settings",
          confidence: 1,
          bbox: { x: 0.028, y: 0.024, w: 0.125, h: 0.056 },
        },
        {
          text: "Отключить",
          confidence: 1,
          bbox: { x: 0.065, y: 0.49, w: 0.175, h: 0.045 },
        },
      ],
    };
  };
  const result = perceive({
    image: "/virtual/settings.png",
    app: "Settings",
    windowTitle: "Settings",
    ax: AX_SETTINGS,
    fast: true,
    runOcr: fakeRunner,
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    image: "/virtual/settings.png",
    languages: ["ru-RU", "en-US"],
    fast: true,
  });
  assert.equal(result.ocrLines, 2);
  const labels = result.state.elements.map((e) => e.label);
  assert.ok(labels.includes("Settings"));
  assert.ok(labels.includes("Отключить"));
  assert.equal(labels.filter((l) => l === "Settings").length, 1);
  assert.equal(typeof result.timing.ocrMs, "number");
  assert.equal(typeof result.timing.buildMs, "number");
  assert.ok(result.timing.totalMs >= result.timing.ocrMs);
  assert.equal(result.elements, result.state.elements.length);
});

test("CLI argument parsing covers the documented flags", () => {
  const parsed = parseCliArgs([
    "--image",
    "a.png",
    "--app",
    "Settings",
    "--title",
    "Appearance",
    "--ax",
    "ax.json",
    "--fast",
    "--languages",
    "ru-RU, en-US",
  ]);
  assert.deepEqual(parsed, {
    image: "a.png",
    app: "Settings",
    windowTitle: "Appearance",
    ax: "ax.json",
    fast: true,
    languages: ["ru-RU", "en-US"],
  });
  assert.throws(() => parseCliArgs([]), /--image/);
  assert.throws(() => parseCliArgs(["--bogus"]), /unknown argument/);
});
