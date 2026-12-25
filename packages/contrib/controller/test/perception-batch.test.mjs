import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_OCR,
  applyEnvOverrides,
  defaultConfig,
  validateConfig,
} from "../config.mjs";
import {
  ensureOcrBinary,
  loadAxFixture,
  ocrBatch,
  perceiveBatch,
  runOcr,
} from "../perception/perception.mjs";
import { scoreAccuracy } from "../perception/measure-ocr.mjs";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PERCEPTION_DIR = join(TEST_DIR, "..", "perception");
const FIXTURE_DIR = join(PERCEPTION_DIR, "fixtures");
const CLI_PATH = join(PERCEPTION_DIR, "..", "cli.mjs");
const MANIFEST = JSON.parse(
  readFileSync(join(FIXTURE_DIR, "manifest.json"), "utf8"),
);
const AX_SETTINGS = loadAxFixture(join(FIXTURE_DIR, "ax-settings.json"));
const NAMES = Object.keys(MANIFEST).sort();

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

function fixturePath(name) {
  return join(FIXTURE_DIR, name);
}

/** True only when every result belongs to its input path: same order, same
 *  path string, and for readable images the manifest width/height match. */
function resultsAligned(results, paths, manifest) {
  if (results.length !== paths.length) return false;
  for (let i = 0; i < paths.length; i++) {
    const item = results[i];
    if (item.path !== paths[i]) return false;
    const entry = manifest[paths[i]] ?? manifest[paths[i].split("/").pop()];
    if (item.ok && entry) {
      if (item.width !== entry.width || item.height !== entry.height)
        return false;
    }
  }
  return true;
}

test("ocrBatch parses injected NDJSON in input order and passes the compiled binary once", (t) => {
  const binary = ocrBinaryOrSkip(t);
  if (!binary) return;
  const paths = [
    fixturePath("settings-640x400.png"),
    fixturePath("confirm-640x400.png"),
  ];
  const calls = [];
  const stdout = [
    JSON.stringify({
      ok: true,
      width: 640,
      height: 400,
      ms: 12.5,
      lines: [
        {
          text: "Settings",
          confidence: 0.9,
          bbox: { x: 0, y: 0, w: 0.1, h: 0.1 },
        },
      ],
    }),
    JSON.stringify({ ok: false, error: "cannot read file at /nope.png" }),
    JSON.stringify({ ok: true, width: 640, height: 400, ms: 9, lines: [] }),
  ].join("\n");
  const run = (options) => {
    calls.push(options);
    return { status: 0, stdout, stderr: "" };
  };
  const results = ocrBatch([...paths, "/nope.png"], {
    languages: ["en-US"],
    fast: true,
    run,
  });
  assert.equal(calls.length, 1, "one helper spawn for the whole batch");
  assert.equal(calls[0].binary, binary, "uses the sha-cached compiled binary");
  assert.deepEqual(calls[0].args, [
    "--batch",
    "--languages",
    "en-US",
    "--fast",
  ]);
  assert.equal(
    calls[0].input,
    `${[...paths, "/nope.png"].map((p) => resolve(p)).join("\n")}\n`,
  );
  assert.equal(results.length, 3);
  assert.deepEqual(
    results.map((item) => item.path),
    [...paths, "/nope.png"],
  );
  assert.equal(results[0].ok, true);
  assert.equal(results[0].width, 640);
  assert.equal(results[0].height, 400);
  assert.equal(results[0].ms, 12.5);
  assert.equal(results[0].lines[0].text, "Settings");
  assert.equal(results[1].ok, false);
  assert.match(results[1].error, /cannot read file/);
  assert.equal("lines" in results[1], false);
  assert.equal(results[2].ok, true);
  assert.deepEqual(results[2].lines, []);
});

test("ocrBatch rejects a short or non-JSON helper response instead of misaligning paths", () => {
  assert.throws(
    () =>
      ocrBatch(["a.png", "b.png"], {
        binary: "/fake/ocr",
        run: () => ({
          status: 0,
          stdout: `${JSON.stringify({ ok: true, width: 1, height: 1, ms: 0, lines: [] })}\n`,
          stderr: "",
        }),
      }),
    /returned 1 results for 2 paths/,
  );
  assert.throws(
    () =>
      ocrBatch(["a.png"], {
        binary: "/fake/ocr",
        run: () => ({ status: 0, stdout: "not json\n", stderr: "" }),
      }),
    /is not JSON/,
  );
  assert.throws(
    () =>
      ocrBatch(["a.png"], {
        binary: "/fake/ocr",
        run: () => ({ status: 2, stdout: "", stderr: "ocr: boom" }),
      }),
    (err) => err.status === 2 && /boom/.test(err.message),
  );
});

test("ocrBatch over the fixtures matches single-mode lines, order and k/0 flags", (t) => {
  const binary = ocrBinaryOrSkip(t);
  if (!binary) return;
  const paths = NAMES.map(fixturePath);
  const batch = ocrBatch(paths, { binary });
  assert.equal(batch.length, NAMES.length);
  assert.ok(
    resultsAligned(batch, paths, MANIFEST),
    "batch results stay aligned with input paths in order",
  );
  for (let i = 0; i < NAMES.length; i++) {
    const name = NAMES[i];
    const single = runOcr({ image: paths[i], binary });
    const item = batch[i];
    assert.equal(item.ok, true);
    assert.equal(item.width, MANIFEST[name].width);
    assert.equal(item.height, MANIFEST[name].height);
    assert.ok(Number.isFinite(item.ms) && item.ms >= 0);
    assert.deepEqual(
      item.lines,
      single.lines,
      `${name}: batch lines equal single-mode lines (text, confidence, bbox)`,
    );
    const accuracy = scoreAccuracy(MANIFEST[name].expected, item.lines);
    assert.equal(
      accuracy.ratio,
      1,
      `${name}: batch keeps accurate-mode recall`,
    );
  }
});

test("ocrBatch honors --fast and --languages and keeps fast-mode results equal to single mode", (t) => {
  const binary = ocrBinaryOrSkip(t);
  if (!binary) return;
  const path = fixturePath("settings-640x400.png");
  const calls = [];
  const spy = (options) => {
    calls.push(options);
    return spawnSync(options.binary, options.args, {
      encoding: "utf8",
      input: options.input,
    });
  };
  const [fastItem] = ocrBatch([path], {
    binary,
    fast: true,
    languages: ["en-US"],
    run: spy,
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [
    "--batch",
    "--languages",
    "en-US",
    "--fast",
  ]);
  const singleFast = runOcr({ image: path, binary, fast: true });
  assert.deepEqual(fastItem.lines, singleFast.lines);
  const accuracy = scoreAccuracy(
    MANIFEST["settings-640x400.png"].expected,
    fastItem.lines,
  );
  assert.ok(accuracy.present >= 2, "fast batch reads the Latin strings");
});

test("batch tolerates a bad path in the middle and keeps the rest in order in one process", (t) => {
  const binary = ocrBinaryOrSkip(t);
  if (!binary) return;
  const paths = [
    fixturePath("settings-640x400.png"),
    fixturePath("does-not-exist.png"),
    fixturePath("confirm-640x400.png"),
  ];
  const calls = [];
  const run = (options) => {
    calls.push(options);
    return spawnSync(options.binary, options.args, {
      encoding: "utf8",
      input: options.input,
    });
  };
  const results = ocrBatch(paths, { binary, fast: true, run });
  assert.equal(
    calls.length,
    1,
    "all three paths went through one helper process",
  );
  assert.deepEqual(
    results.map((item) => item.path),
    paths,
  );
  assert.equal(results[0].ok, true);
  assert.equal(results[1].ok, false);
  assert.match(results[1].error, /cannot read file/);
  assert.equal(results[2].ok, true);
  assert.equal(results[2].width, MANIFEST["confirm-640x400.png"].width);
});

test("planted tamper: reversed results or an aborting helper redden the batch checks", (t) => {
  const binary = ocrBinaryOrSkip(t);
  if (!binary) return;
  const names = ["settings-640x400.png", "confirm-640x400.png"];
  const paths = names.map(fixturePath);
  const healthy = ocrBatch(paths, { binary, fast: true });
  assert.equal(resultsAligned(healthy, paths, MANIFEST), true);

  // Tamper 1: helper prints the two results in reverse. Paths are still
  // attached in input order, so the manifest dimension check catches the swap:
  // desktop is 640x400 and dense is 1280x800.
  const densePaths = [
    fixturePath("desktop-640x400.png"),
    fixturePath("dense-1280x800.png"),
  ];
  assert.equal(
    resultsAligned(
      ocrBatch(densePaths, { binary, fast: true }),
      densePaths,
      MANIFEST,
    ),
    true,
  );
  const swappedStdout = [
    JSON.stringify({
      ok: true,
      width: MANIFEST["dense-1280x800.png"].width,
      height: MANIFEST["dense-1280x800.png"].height,
      ms: 1,
      lines: [],
    }),
    JSON.stringify({
      ok: true,
      width: MANIFEST["desktop-640x400.png"].width,
      height: MANIFEST["desktop-640x400.png"].height,
      ms: 1,
      lines: [],
    }),
  ].join("\n");
  const swapped = ocrBatch(densePaths, {
    binary,
    run: () => ({ status: 0, stdout: swappedStdout, stderr: "" }),
  });
  assert.equal(
    resultsAligned(swapped, densePaths, MANIFEST),
    false,
    "reverse-ordered results fail the alignment assertion",
  );

  // Tamper 2: a helper that aborts on the first bad path exits non-zero or
  // drops the line; ocrBatch refuses both instead of returning partial output.
  assert.throws(
    () =>
      ocrBatch([...paths, "/missing.png"], {
        binary,
        run: () => ({
          status: 2,
          stdout: `${JSON.stringify({ ok: true, width: 640, height: 400, ms: 1, lines: [] })}\n`,
          stderr: "ocr: cannot read file",
        }),
      }),
    (err) => err.status === 2,
  );
  assert.throws(
    () =>
      ocrBatch([...paths, "/missing.png"], {
        binary,
        run: () => ({
          status: 0,
          stdout: `${JSON.stringify({ ok: true, width: 640, height: 400, ms: 1, lines: [] })}\n`,
          stderr: "",
        }),
      }),
    /returned 1 results for 3 paths/,
  );
});

test("perceiveBatch builds a state per readable fixture and leaves a bad path stateless", (t) => {
  const binary = ocrBinaryOrSkip(t);
  if (!binary) return;
  const paths = [
    fixturePath("settings-640x400.png"),
    fixturePath("confirm-640x400.png"),
  ];
  const { results } = perceiveBatch(paths, {
    binary,
    ax: AX_SETTINGS,
    app: "Settings",
    windowTitle: "Settings",
    caps: { maxElements: 120 },
  });
  assert.equal(results.length, 2);
  for (let i = 0; i < paths.length; i++) {
    const item = results[i];
    assert.equal(item.path, paths[i]);
    assert.equal(item.ok, true);
    assert.equal(item.width, 640);
    assert.equal(item.height, 400);
    assert.ok(item.state);
    assert.equal(item.state.app, "Settings");
    assert.equal(item.state.window_title, "Settings");
    assert.equal(item.state.elements.length > 0, true);
    assert.ok(item.buildMs >= 0 && item.buildMs < 1000);
  }
  const settingsState = results[0].state;
  const labels = settingsState.elements.map((e) => e.label);
  assert.ok(labels.includes("Dark Mode"));
  assert.ok(labels.includes("Turn On"));
  assert.equal(
    labels.filter((label) => label === "Settings").length,
    1,
    "AX Settings label deduplicated for the batch state too",
  );
  const confirmLabels = results[1].state.elements.map((e) => e.label);
  assert.ok(confirmLabels.some((label) => /^Delete/.test(label)));
  assert.ok(confirmLabels.includes("Удалить"));

  const withBad = perceiveBatch([paths[0], "/missing.png"], {
    binary,
    fast: true,
  });
  assert.equal(withBad.results[0].ok, true);
  assert.ok(withBad.results[0].state);
  assert.equal(withBad.results[1].ok, false);
  assert.equal("state" in withBad.results[1], false);
});

test("perceiveBatch returns an empty result list for no paths", () => {
  assert.deepEqual(perceiveBatch([]), { results: [] });
  assert.deepEqual(ocrBatch([], { binary: "/unused" }), []);
});

test("config ocr.persistent defaults false with strict validation and env override", () => {
  assert.equal(DEFAULT_OCR.persistent, false);
  assert.equal(defaultConfig().ocr.persistent, false);
  assert.equal(
    validateConfig({ ocr: { persistent: true } }).config.ocr.persistent,
    true,
  );
  assert.throws(
    () => validateConfig({ ocr: { persistent: "yes" } }),
    /ocr\.persistent/,
  );
  const base = defaultConfig();
  assert.equal(
    applyEnvOverrides(base, { env: { JEV_CONTROLLER_OCR_PERSISTENT: "true" } })
      .ocr.persistent,
    true,
  );
  assert.equal(
    applyEnvOverrides(base, { env: { JEV_CONTROLLER_OCR_PERSISTENT: "1" } }).ocr
      .persistent,
    true,
  );
  assert.equal(
    applyEnvOverrides(base, { env: { JEV_CONTROLLER_OCR_PERSISTENT: "0" } }).ocr
      .persistent,
    false,
  );
  assert.equal(base.ocr.persistent, false, "base config untouched");
  assert.throws(
    () =>
      applyEnvOverrides(base, {
        env: { JEV_CONTROLLER_OCR_PERSISTENT: "maybe" },
      }),
    /JEV_CONTROLLER_OCR_PERSISTENT/,
  );
});

function withTempEnv(fn) {
  const dir = mkdtempSync(join(tmpdir(), "jev-perception-batch-"));
  const env = { ...process.env, BRAID_HOME: dir };
  delete env.JEV_CONTROLLER_CONFIG;
  delete env.JEV_CONTROLLER_OCR_MODE;
  delete env.JEV_CONTROLLER_OCR_LANGUAGES;
  delete env.JEV_CONTROLLER_OCR_PERSISTENT;
  try {
    return fn(dir, env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("CLI perceive --batch exits 0 with per-image timing and state", (t) => {
  const binary = ocrBinaryOrSkip(t);
  if (!binary) return;
  withTempEnv((_dir, env) => {
    const paths = [
      fixturePath("settings-640x400.png"),
      fixturePath("confirm-640x400.png"),
    ];
    const run = spawnSync(
      process.execPath,
      [CLI_PATH, "perceive", "--batch", paths.join(","), "--fast"],
      { encoding: "utf8", env },
    );
    assert.equal(run.status, 0, run.stderr);
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.images, 2);
    assert.ok(payload.totalMs >= 0);
    assert.equal(payload.results.length, 2);
    for (let i = 0; i < paths.length; i++) {
      const item = payload.results[i];
      assert.equal(item.path, paths[i]);
      assert.equal(item.ok, true);
      assert.equal(item.width, 640);
      assert.equal(item.height, 400);
      assert.ok(item.ocrMs >= 0);
      assert.ok(item.buildMs >= 0);
      assert.equal(
        item.totalMs,
        Number((item.ocrMs + item.buildMs).toFixed(3)),
      );
      assert.equal(item.elements, item.state.elements.length);
      assert.equal(item.ocrLines > 0, true);
    }
  });
});

test("CLI perceive accepts repeated --image flags and keeps single --image output unchanged", (t) => {
  const binary = ocrBinaryOrSkip(t);
  if (!binary) return;
  withTempEnv((_dir, env) => {
    const settings = fixturePath("settings-640x400.png");
    const confirm = fixturePath("confirm-640x400.png");
    const repeated = spawnSync(
      process.execPath,
      [CLI_PATH, "perceive", "--image", settings, "--image", confirm, "--fast"],
      { encoding: "utf8", env },
    );
    assert.equal(repeated.status, 0, repeated.stderr);
    const batchPayload = JSON.parse(repeated.stdout);
    assert.equal(batchPayload.images, 2);
    assert.deepEqual(
      batchPayload.results.map((item) => item.path),
      [settings, confirm],
    );

    const single = spawnSync(
      process.execPath,
      [CLI_PATH, "perceive", "--image", settings, "--fast"],
      { encoding: "utf8", env },
    );
    assert.equal(single.status, 0, single.stderr);
    const singlePayload = JSON.parse(single.stdout);
    assert.equal("images" in singlePayload, false);
    assert.equal("results" in singlePayload, false);
    assert.ok(singlePayload.state);
    assert.ok(singlePayload.timing);
    assert.equal(singlePayload.ocrLines > 0, true);
  });
});
