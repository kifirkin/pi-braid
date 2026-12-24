// Measure the Vision OCR helper on the committed fixture screens at both
// recognition levels and score recognized text against each image's expected
// strings. Writes fixtures/perception-latency.json: one warm-up run then three
// timed runs per image and level, with wall latency (including helper process
// start) and the helper's own recognition time.
import { readFileSync, writeFileSync } from "node:fs";
import { arch, platform, release } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_LANGUAGES,
  buildState,
  ensureOcrBinary,
  normalizeLabel,
  runOcr,
} from "./perception.mjs";

const PERCEPTION_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = join(PERCEPTION_DIR, "fixtures");
const MANIFEST_PATH = join(FIXTURE_DIR, "manifest.json");
const OUT_PATH = join(FIXTURE_DIR, "perception-latency.json");

export const MODES = ["accurate", "fast"];
export const MEASURED_RUNS = 3;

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

export function latencyStats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    runs: samples.map(round3),
    min: round3(sorted[0]),
    p50: round3(percentile(sorted, 50)),
    p95: round3(percentile(sorted, 95)),
  };
}

/** Normalized text used for substring matching: lowercase one line. */
export function normalizeText(text) {
  return normalizeLabel(text);
}

export function scoreAccuracy(expected, lines) {
  const corpus = normalizeText(lines.map((line) => line.text).join(" "));
  const present = [];
  const missing = [];
  for (const string of expected) {
    if (corpus.includes(normalizeText(string))) present.push(string);
    else missing.push(string);
  }
  return {
    expected: expected.length,
    present: present.length,
    missing,
    ratio: expected.length
      ? Number((present.length / expected.length).toFixed(3))
      : 1,
  };
}

export function measureFixture({
  imagePath,
  manifestEntry,
  binary,
  languages = DEFAULT_LANGUAGES,
  runs = MEASURED_RUNS,
}) {
  const result = {
    width: manifestEntry.width,
    height: manifestEntry.height,
    expected: manifestEntry.expected,
    modes: {},
  };
  for (const mode of MODES) {
    const fast = mode === "fast";
    // One warm-up run primes the system model cache and is not recorded.
    const warmup = runOcr({ image: imagePath, languages, fast, binary });
    const wallSamples = [];
    const visionSamples = [];
    const lineCounts = [];
    let last = warmup;
    for (let i = 0; i < runs; i++) {
      const started = performance.now();
      last = runOcr({ image: imagePath, languages, fast, binary });
      wallSamples.push(performance.now() - started);
      visionSamples.push(last.ms);
      lineCounts.push(last.lines.length);
    }
    const state = buildState({
      width: manifestEntry.width,
      height: manifestEntry.height,
      ocrLines: last.lines,
    });
    result.modes[mode] = {
      wallMs: latencyStats(wallSamples),
      visionMs: latencyStats(visionSamples),
      lines: lineCounts,
      elements: state.elements.length,
      truncated: state.truncated,
      accuracy: scoreAccuracy(manifestEntry.expected, last.lines),
    };
  }
  return result;
}

function main() {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  const compileStarted = performance.now();
  const built = ensureOcrBinary();
  const compileMs = round3(performance.now() - compileStarted);
  const images = {};
  for (const name of Object.keys(manifest).sort()) {
    images[name] = measureFixture({
      imagePath: join(FIXTURE_DIR, name),
      manifestEntry: manifest[name],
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
    warmupRuns: 1,
    measuredRuns: MEASURED_RUNS,
    images,
  };
  writeFileSync(OUT_PATH, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  return Boolean(entry) && entry.endsWith("measure-ocr.mjs");
})();

if (invokedDirectly) {
  main();
}
