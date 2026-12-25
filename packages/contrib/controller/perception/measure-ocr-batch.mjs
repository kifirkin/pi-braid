// Measure one-shot vs --batch Vision OCR on the committed fixture screens.
// For each recognition level (accurate, fast): one warm-up pass over all four
// fixtures, then three measured runs of the full set in one-shot mode (one
// helper process per image) and in --batch mode (one helper process for all
// four paths). Writes fixtures/perception-batch-latency.json and prints a
// p50/min/max table. A batch process amortizes process start and framework
// load; it cannot amortize Vision's per-image recognition time, so the numbers
// show how much of the one-shot wall the warm process actually saves.
import { readFileSync, writeFileSync } from "node:fs";
import { arch, platform, release } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_LANGUAGES,
  ensureOcrBinary,
  ocrBatch,
  runOcr,
} from "./perception.mjs";
import { scoreAccuracy } from "./measure-ocr.mjs";

const PERCEPTION_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = join(PERCEPTION_DIR, "fixtures");
const MANIFEST_PATH = join(FIXTURE_DIR, "manifest.json");
const OUT_PATH = join(FIXTURE_DIR, "perception-batch-latency.json");

export const MODES = ["accurate", "fast"];
export const MEASURED_RUNS = 3;
// A per-image wall reduction below this fraction is treated as noise, not
// amortization: one-shot process startup on the fixture set is far smaller than
// Vision's own recognition time.
export const AMORTIZATION_THRESHOLD = 0.15;

function round3(value) {
  return Number(value.toFixed(3));
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx];
}

export function summaryStats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    runs: samples.map(round3),
    min: round3(sorted[0]),
    p50: round3(percentile(sorted, 50)),
    max: round3(sorted[sorted.length - 1]),
  };
}

// JSON key order from JSONSerialization is not stable across runs, so compare
// lines semantically rather than by raw stringification.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function linesEqual(a, b) {
  return canonical(a ?? []) === canonical(b ?? []);
}

function verdictFor(oneShotP50, batchPerImageP50) {
  const drop =
    oneShotP50 > 0 ? (oneShotP50 - batchPerImageP50) / oneShotP50 : 0;
  const savedMs = round3(oneShotP50 - batchPerImageP50);
  if (drop >= AMORTIZATION_THRESHOLD) {
    return {
      amortized: true,
      dropRatio: Number(drop.toFixed(3)),
      savedMs,
      summary: `batch cuts per-image wall by ${(drop * 100).toFixed(1)}% (${savedMs} ms); process start amortized`,
    };
  }
  return {
    amortized: false,
    dropRatio: Number(drop.toFixed(3)),
    savedMs,
    summary: `batch saves ${savedMs} ms per image (${(drop * 100).toFixed(1)}%); Vision recognition is the floor`,
  };
}

/** Measure one recognition level: warm-up pass then measured runs in one-shot
 *  and batch modes over the same fixture list. */
export function measureMode({
  mode,
  names,
  manifest,
  binary,
  languages = DEFAULT_LANGUAGES,
  runs = MEASURED_RUNS,
}) {
  const fast = mode === "fast";
  const paths = names.map((name) => join(FIXTURE_DIR, name));

  // Warm-up pass: prime the system model cache without recording timings.
  for (const path of paths) {
    runOcr({ image: path, languages, fast, binary });
  }
  ocrBatch(paths, { languages, fast, binary });

  const oneShotWall = Object.fromEntries(names.map((name) => [name, []]));
  const oneShotVision = Object.fromEntries(names.map((name) => [name, []]));
  let oneShotLast = {};
  for (let i = 0; i < runs; i++) {
    for (let index = 0; index < names.length; index++) {
      const name = names[index];
      const started = performance.now();
      const result = runOcr({ image: paths[index], languages, fast, binary });
      oneShotWall[name].push(performance.now() - started);
      oneShotVision[name].push(result.ms);
      oneShotLast = { ...oneShotLast, [name]: result };
    }
  }

  const batchTotalWall = [];
  const batchVision = Object.fromEntries(names.map((name) => [name, []]));
  let batchLast = {};
  let orderPreserved = true;
  for (let i = 0; i < runs; i++) {
    const started = performance.now();
    const results = ocrBatch(paths, { languages, fast, binary });
    batchTotalWall.push(performance.now() - started);
    for (let index = 0; index < names.length; index++) {
      const name = names[index];
      const item = results[index];
      orderPreserved =
        orderPreserved && item.path === paths[index] && item.ok === true;
      batchVision[name].push(item.ms);
      batchLast = { ...batchLast, [name]: item };
    }
  }

  const oneShotWallP50 = {};
  const oneShotVisionP50 = {};
  const batchVisionP50 = {};
  const perImage = {};
  for (const name of names) {
    const meta = manifest[name];
    const oneShotLines = oneShotLast[name]?.lines ?? [];
    const batchLines = batchLast[name]?.lines ?? [];
    oneShotWallP50[name] = summaryStats(oneShotWall[name]).p50;
    oneShotVisionP50[name] = summaryStats(oneShotVision[name]).p50;
    batchVisionP50[name] = summaryStats(batchVision[name]).p50;
    perImage[name] = {
      oneShotWallMs: summaryStats(oneShotWall[name]),
      oneShotVisionMs: summaryStats(oneShotVision[name]),
      batchVisionMs: summaryStats(batchVision[name]),
      oneShotAccuracy: scoreAccuracy(meta.expected, oneShotLines),
      batchAccuracy: scoreAccuracy(meta.expected, batchLines),
      batchLinesEqualOneShot: linesEqual(batchLines, oneShotLines),
    };
  }

  const oneShotTotal = Object.values(oneShotWallP50).reduce(
    (sum, value) => sum + value,
    0,
  );
  const batchTotalP50 = summaryStats(batchTotalWall).p50;
  const batchPerImageP50 = round3(batchTotalP50 / names.length);
  const oneShotPerImageP50 = round3(oneShotTotal / names.length);

  return {
    fast,
    runs,
    batchOrderPreserved: orderPreserved,
    batchMatchesOneShot: names.every(
      (name) => perImage[name].batchLinesEqualOneShot,
    ),
    oneShot: {
      perImage,
      totalP50Ms: round3(oneShotTotal),
      perImageP50Ms: oneShotPerImageP50,
    },
    batch: {
      batchWallMs: summaryStats(batchTotalWall),
      perImageVisionMs: Object.fromEntries(
        names.map((name) => [name, summaryStats(batchVision[name])]),
      ),
      perImageEffectiveWallMs: batchPerImageP50,
      perImage,
    },
    verdict: verdictFor(oneShotPerImageP50, batchPerImageP50),
  };
}

function main() {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  const names = Object.keys(manifest).sort();
  const compileStarted = performance.now();
  const built = ensureOcrBinary();
  const compileMs = round3(performance.now() - compileStarted);

  const modes = {};
  for (const mode of MODES) {
    modes[mode] = measureMode({
      mode,
      names,
      manifest,
      binary: built.binary,
    });
  }

  const report = {
    helper: {
      source: "perception/ocr.swift",
      compiledThisRun: built.compiled,
      compileMs,
    },
    machine: { platform: platform(), arch: arch(), release: release() },
    languages: DEFAULT_LANGUAGES,
    fixtures: names,
    warmupRuns: 1,
    measuredRuns: MEASURED_RUNS,
    modes,
  };
  writeFileSync(OUT_PATH, `${JSON.stringify(report, null, 2)}\n`);

  console.log(
    `mode     image                     one-shot wall p50/min/max   batch vision p50/min/max   batch wall total p50   accuracy one-shot/batch`,
  );
  for (const mode of MODES) {
    const info = modes[mode];
    for (const name of names) {
      const item = info.oneShot.perImage[name];
      const vision = info.batch.perImageVisionMs[name];
      console.log(
        `${mode.padEnd(8)} ${name.padEnd(24)} ${String(item.oneShotWallMs.p50).padStart(9)} / ${String(item.oneShotWallMs.min).padStart(8)} / ${String(item.oneShotWallMs.max).padStart(8)}   ${String(vision.p50).padStart(9)} / ${String(vision.min).padStart(8)} / ${String(vision.max).padStart(8)}   ${String(info.batch.batchWallMs.p50).padStart(10)}              ${item.oneShotAccuracy.present}/${item.oneShotAccuracy.expected} / ${item.batchAccuracy.present}/${item.batchAccuracy.expected}`,
      );
    }
    console.log(
      `${mode.padEnd(8)} per-image p50: one-shot ${info.oneShot.perImageP50Ms} ms, batch ${info.batch.perImageEffectiveWallMs} ms; batch order ${info.batchOrderPreserved ? "ok" : "BROKEN"}, lines equal one-shot ${info.batchMatchesOneShot ? "yes" : "NO"}; verdict: ${info.verdict.summary}`,
    );
  }
  console.log(JSON.stringify(report, null, 2));
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  return Boolean(entry) && entry.endsWith("measure-ocr-batch.mjs");
})();

if (invokedDirectly) {
  main();
}
