// Measure resident-helper OCR against the one-shot and per-call batch
// baselines on the committed fixture screens. For each recognition level
// (accurate, fast) and all four fixtures: one-shot reference, a fresh --batch
// spawn per call, a resident helper's first (cold) call, and resident warm
// calls (both one call over all paths and per-image single calls on the same
// process). The resident helper keeps one ocr.swift process alive across
// calls, so the warm numbers show what an already-started helper costs per
// image. Writes fixtures/ocr-persistent-latency.json and prints the verdict
// against the 600 ms interactive budget.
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
import { createPersistentOcrRunner } from "./ocr-helper.mjs";
import { scoreAccuracy } from "./measure-ocr.mjs";

const PERCEPTION_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = join(PERCEPTION_DIR, "fixtures");
const MANIFEST_PATH = join(FIXTURE_DIR, "manifest.json");
const OUT_PATH = join(FIXTURE_DIR, "ocr-persistent-latency.json");

export const MODES = ["accurate", "fast"];
export const MEASURED_RUNS = 3;
export const WARMUP_RUNS = 1;
export const INTERACTIVE_BUDGET_MS = 600;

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
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    runs: samples.map(round3),
    min: round3(sorted[0]),
    p50: round3(percentile(sorted, 50)),
    p95: round3(percentile(sorted, 95)),
    max: round3(sorted[sorted.length - 1]),
    mean: round3(sum / sorted.length),
  };
}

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

function accuracyFor(manifest, name, lines) {
  return scoreAccuracy(manifest[name].expected, lines ?? []);
}

function meanOf(values) {
  return values.reduce((total, value) => total + value, 0) / values.length;
}

function verdictFor({ baselinePerImageP50, warmSequentialP50, warmSequentialP95 }) {
  const fitsBudget = warmSequentialP95 <= INTERACTIVE_BUDGET_MS;
  const drop =
    baselinePerImageP50 > 0
      ? (baselinePerImageP50 - warmSequentialP50) / baselinePerImageP50
      : 0;
  return {
    budgetMs: INTERACTIVE_BUDGET_MS,
    fitsBudget,
    p50Ms: round3(warmSequentialP50),
    p95Ms: round3(warmSequentialP95),
    baselinePerCallPerImageP50Ms: round3(baselinePerImageP50),
    savedMs: round3(baselinePerImageP50 - warmSequentialP50),
    dropRatio: Number(drop.toFixed(3)),
    summary: fitsBudget
      ? `resident warm per-image wall p95 ${round3(warmSequentialP95)} ms fits the ${INTERACTIVE_BUDGET_MS} ms budget (p50 ${round3(warmSequentialP50)} ms, ${(drop * 100).toFixed(1)}% below per-call batch)`
      : `resident warm per-image wall p95 ${round3(warmSequentialP95)} ms stays above the ${INTERACTIVE_BUDGET_MS} ms budget (p50 ${round3(warmSequentialP50)} ms, ${(drop * 100).toFixed(1)}% below per-call batch)`,
  };
}

/** Measure one recognition level: one-shot reference, per-call batch spawn,
 *  resident cold first call, and resident warm calls over the same fixtures. */
export async function measureMode({
  mode,
  names,
  manifest,
  binary,
  languages = DEFAULT_LANGUAGES,
  runs = MEASURED_RUNS,
  warmupRuns = WARMUP_RUNS,
}) {
  const fast = mode === "fast";
  const paths = names.map((name) => join(FIXTURE_DIR, name));

  // Warm-up pass: prime the system model cache without recording timings.
  for (const path of paths) {
    runOcr({ image: path, languages, fast, binary });
  }
  ocrBatch(paths, { languages, fast, binary });

  // One-shot reference: one helper process per image.
  const oneShotWall = Object.fromEntries(names.map((name) => [name, []]));
  let oneShotLines = {};
  for (let i = 0; i < runs; i++) {
    for (let index = 0; index < names.length; index++) {
      const name = names[index];
      const started = performance.now();
      const result = runOcr({
        image: paths[index],
        languages,
        fast,
        binary,
      });
      oneShotWall[name].push(performance.now() - started);
      oneShotLines = { ...oneShotLines, [name]: result.lines };
    }
  }

  // Per-call batch spawn: one fresh --batch process for every call.
  const batchTotalWall = [];
  const batchVision = Object.fromEntries(names.map((name) => [name, []]));
  let batchLines = {};
  let batchOrderPreserved = true;
  for (let i = 0; i < runs; i++) {
    const started = performance.now();
    const results = ocrBatch(paths, { languages, fast, binary });
    batchTotalWall.push(performance.now() - started);
    for (let index = 0; index < names.length; index++) {
      const name = names[index];
      const item = results[index];
      batchOrderPreserved =
        batchOrderPreserved && item.path === paths[index] && item.ok === true;
      batchVision[name].push(item.ms);
      batchLines = { ...batchLines, [name]: item.lines };
    }
  }

  // Resident cold: a fresh runner's very first call over all paths.
  const coldTotalWall = [];
  const coldVision = Object.fromEntries(names.map((name) => [name, []]));
  let coldLines = {};
  let coldOrderPreserved = true;
  for (let i = 0; i < runs; i++) {
    const runner = createPersistentOcrRunner({ binary });
    try {
      const started = performance.now();
      const results = await runner.run(paths, { fast, languages });
      coldTotalWall.push(performance.now() - started);
      for (let index = 0; index < names.length; index++) {
        const name = names[index];
        const item = results[index];
        coldOrderPreserved =
          coldOrderPreserved && item.path === paths[index] && item.ok === true;
        coldVision[name].push(item.ms);
        coldLines = { ...coldLines, [name]: item.lines };
      }
    } finally {
      await runner.close();
    }
  }

  // Resident warm: one process warmed once, then measured calls over all
  // paths and sequential single-image calls on the same process.
  const runner = createPersistentOcrRunner({ binary });
  const warmTotalWall = [];
  const warmVision = Object.fromEntries(names.map((name) => [name, []]));
  const warmSequentialWall = Object.fromEntries(
    names.map((name) => [name, []]),
  );
  let warmLines = {};
  let warmOrderPreserved = true;
  let warmSequentialLines = {};
  let warmSequentialOrderPreserved = true;
  let warmStats = null;
  try {
    for (let i = 0; i < warmupRuns; i++) {
      await runner.run(paths, { fast, languages });
    }
    for (let i = 0; i < runs; i++) {
      const started = performance.now();
      const results = await runner.run(paths, { fast, languages });
      warmTotalWall.push(performance.now() - started);
      for (let index = 0; index < names.length; index++) {
        const name = names[index];
        const item = results[index];
        warmOrderPreserved =
          warmOrderPreserved && item.path === paths[index] && item.ok === true;
        warmVision[name].push(item.ms);
        warmLines = { ...warmLines, [name]: item.lines };
      }
    }
    for (let i = 0; i < runs; i++) {
      for (let index = 0; index < names.length; index++) {
        const name = names[index];
        const started = performance.now();
        const results = await runner.run([paths[index]], {
          fast,
          languages,
        });
        warmSequentialWall[name].push(performance.now() - started);
        const item = results[0];
        warmSequentialOrderPreserved =
          warmSequentialOrderPreserved &&
          item?.path === paths[index] &&
          item?.ok === true;
        warmSequentialLines = {
          ...warmSequentialLines,
          [name]: item?.lines,
        };
      }
    }
  } finally {
    warmStats = runner.stats();
    await runner.close();
  }

  const perImage = {};
  for (const name of names) {
    const oneShotP50 = summaryStats(oneShotWall[name]).p50;
    const sequential = summaryStats(warmSequentialWall[name]);
    perImage[name] = {
      oneShotWallMs: summaryStats(oneShotWall[name]),
      batchPerCallVisionMs: summaryStats(batchVision[name]),
      coldVisionMs: summaryStats(coldVision[name]),
      warmVisionMs: summaryStats(warmVision[name]),
      warmSequentialWallMs: sequential,
      accuracy: {
        oneShot: accuracyFor(manifest, name, oneShotLines[name]),
        batch: accuracyFor(manifest, name, batchLines[name]),
        cold: accuracyFor(manifest, name, coldLines[name]),
        warm: accuracyFor(manifest, name, warmLines[name]),
        warmSequential: accuracyFor(
          manifest,
          name,
          warmSequentialLines[name],
        ),
      },
      linesEqualOneShot: {
        batch: linesEqual(batchLines[name], oneShotLines[name]),
        cold: linesEqual(coldLines[name], oneShotLines[name]),
        warm: linesEqual(warmLines[name], oneShotLines[name]),
        warmSequential: linesEqual(
          warmSequentialLines[name],
          oneShotLines[name],
        ),
      },
      oneShotWallP50Ms: oneShotP50,
    };
  }

  const oneShotPerImageP50 = round3(
    meanOf(names.map((name) => summaryStats(oneShotWall[name]).p50)),
  );
  const batchEffective = batchTotalWall.map((wall) => wall / names.length);
  const batchPerImageP50 = summaryStats(batchEffective).p50;
  const coldEffective = coldTotalWall.map((wall) => wall / names.length);
  const coldPerImageP50 = summaryStats(coldEffective).p50;
  const warmEffective = warmTotalWall.map((wall) => wall / names.length);
  const warmPerImageP50 = summaryStats(warmEffective).p50;
  const warmSequentialP50 = round3(
    meanOf(names.map((name) => summaryStats(warmSequentialWall[name]).p50)),
  );
  const warmSequentialP95 = round3(
    meanOf(names.map((name) => summaryStats(warmSequentialWall[name]).p95)),
  );

  return {
    fast,
    runs,
    oneShotReference: {
      perImage: Object.fromEntries(
        names.map((name) => [
          name,
          {
            wallMs: summaryStats(oneShotWall[name]),
            accuracy: accuracyFor(manifest, name, oneShotLines[name]),
          },
        ]),
      ),
      perImageP50Ms: oneShotPerImageP50,
    },
    batchPerCall: {
      orderPreserved: batchOrderPreserved,
      totalWallMs: summaryStats(batchTotalWall),
      perImageEffectiveWallMs: summaryStats(batchEffective),
      perImageVisionMs: Object.fromEntries(
        names.map((name) => [name, summaryStats(batchVision[name])]),
      ),
      perImageP50Ms: batchPerImageP50,
      accuracy: Object.fromEntries(
        names.map((name) => [
          name,
          accuracyFor(manifest, name, batchLines[name]),
        ]),
      ),
      linesEqualOneShot: names.every((name) =>
        linesEqual(batchLines[name], oneShotLines[name]),
      ),
    },
    persistent: {
      cold: {
        orderPreserved: coldOrderPreserved,
        totalWallMs: summaryStats(coldTotalWall),
        perImageEffectiveWallMs: summaryStats(coldEffective),
        perImageVisionMs: Object.fromEntries(
          names.map((name) => [name, summaryStats(coldVision[name])]),
        ),
        perImageP50Ms: coldPerImageP50,
        accuracy: Object.fromEntries(
          names.map((name) => [
            name,
            accuracyFor(manifest, name, coldLines[name]),
          ]),
        ),
        linesEqualOneShot: names.every((name) =>
          linesEqual(coldLines[name], oneShotLines[name]),
        ),
      },
      warm: {
        orderPreserved: warmOrderPreserved,
        totalWallMs: summaryStats(warmTotalWall),
        perImageEffectiveWallMs: summaryStats(warmEffective),
        perImageVisionMs: Object.fromEntries(
          names.map((name) => [name, summaryStats(warmVision[name])]),
        ),
        perImageP50Ms: warmPerImageP50,
        sequentialOrderPreserved: warmSequentialOrderPreserved,
        sequentialWallMs: Object.fromEntries(
          names.map((name) => [
            name,
            summaryStats(warmSequentialWall[name]),
          ]),
        ),
        sequentialPerImageP50Ms: warmSequentialP50,
        sequentialPerImageP95Ms: warmSequentialP95,
        accuracy: Object.fromEntries(
          names.map((name) => [
            name,
            accuracyFor(manifest, name, warmLines[name]),
          ]),
        ),
        sequentialAccuracy: Object.fromEntries(
          names.map((name) => [
            name,
            accuracyFor(manifest, name, warmSequentialLines[name]),
          ]),
        ),
        linesEqualOneShot: names.every((name) =>
          linesEqual(warmLines[name], oneShotLines[name]),
        ),
        sequentialLinesEqualOneShot: names.every((name) =>
          linesEqual(warmSequentialLines[name], oneShotLines[name]),
        ),
        runnerStats: warmStats,
      },
    },
    perImage,
    verdict: verdictFor({
      baselinePerImageP50: batchPerImageP50,
      warmSequentialP50,
      warmSequentialP95,
    }),
  };
}

async function main() {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  const names = Object.keys(manifest).sort();
  const compileStarted = performance.now();
  const built = ensureOcrBinary();
  const compileMs = round3(performance.now() - compileStarted);

  const modes = {};
  for (const mode of MODES) {
    modes[mode] = await measureMode({
      mode,
      names,
      manifest,
      binary: built.binary,
    });
  }

  const report = {
    helper: {
      source: "perception/ocr.swift",
      runner: "perception/ocr-helper.mjs",
      compiledThisRun: built.compiled,
      compileMs,
    },
    machine: { platform: platform(), arch: arch(), release: release() },
    languages: DEFAULT_LANGUAGES,
    fixtures: names,
    warmupRuns: WARMUP_RUNS,
    measuredRuns: MEASURED_RUNS,
    interactiveBudgetMs: INTERACTIVE_BUDGET_MS,
    modes,
  };
  writeFileSync(OUT_PATH, `${JSON.stringify(report, null, 2)}\n`);

  console.log(
    `mode     image                     one-shot p50   batch per-call eff p50   persistent cold eff p50   persistent warm seq p50/p95   warm acc`,
  );
  for (const mode of MODES) {
    const info = modes[mode];
    for (const name of names) {
      const item = info.perImage[name];
      console.log(
        `${mode.padEnd(8)} ${name.padEnd(24)} ${String(item.oneShotWallP50Ms).padStart(10)}   ${String(info.batchPerCall.perImageEffectiveWallMs.p50).padStart(16)}   ${String(info.persistent.cold.perImageEffectiveWallMs.p50).padStart(18)}   ${String(item.warmSequentialWallMs.p50).padStart(12)} / ${String(item.warmSequentialWallMs.p95).padStart(10)}   ${item.accuracy.warmSequential.present}/${item.accuracy.warmSequential.expected}`,
      );
    }
    console.log(
      `${mode.padEnd(8)} totals: batch per-call wall p50 ${info.batchPerCall.totalWallMs.p50} ms, cold ${info.persistent.cold.totalWallMs.p50} ms, warm ${info.persistent.warm.totalWallMs.p50} ms; lines equal one-shot: batch ${info.batchPerCall.linesEqualOneShot}, cold ${info.persistent.cold.linesEqualOneShot}, warm ${info.persistent.warm.linesEqualOneShot}; verdict: ${info.verdict.summary}`,
    );
  }
  console.log(`wrote: ${OUT_PATH}`);
  console.log(
    JSON.stringify(
      Object.fromEntries(
        MODES.map((mode) => [
          mode,
          {
            oneShotPerImageP50Ms: modes[mode].oneShotReference.perImageP50Ms,
            batchPerCallPerImageP50Ms:
              modes[mode].batchPerCall.perImageP50Ms,
            persistentColdPerImageP50Ms:
              modes[mode].persistent.cold.perImageP50Ms,
            persistentWarmBatchPerImageP50Ms:
              modes[mode].persistent.warm.perImageP50Ms,
            persistentWarmSequentialP50Ms:
              modes[mode].persistent.warm.sequentialPerImageP50Ms,
            persistentWarmSequentialP95Ms:
              modes[mode].persistent.warm.sequentialPerImageP95Ms,
            fitsBudget: modes[mode].verdict.fitsBudget,
          },
        ]),
      ),
      null,
      2,
    ),
  );
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  return Boolean(entry) && entry.endsWith("measure-ocr-persistent.mjs");
})();

if (invokedDirectly) {
  main().catch((err) => {
    console.error(err?.stack ?? err);
    process.exit(1);
  });
}
