/**
 * virtual-router-harness.mjs
 *
 * Shared fixtures and process-wide state for virtual-router.test.mjs: the check
 * ledger, the real-module compiler and the route-health fixtures.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const tscBin = join(pkgRoot, "node_modules", "typescript", "bin", "tsc");

export const NOW = 1_700_000_000_000;
export const FRESHNESS_MS = 900_000;

let failures = 0;
let total = 0;
export function check(name, cond, extra) {
  total++;
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}${extra ? " (" + extra + ")" : ""}`);
  }
}

export function getCheckCounts() {
  return { total, failures };
}

export function loadModule(buildDir) {
  mkdirSync(buildDir, { recursive: true });
  const args = [
    tscBin,
    "--ignoreConfig",
    join(pkgRoot, "virtual-router.ts"),
    "--outDir",
    buildDir,
    "--module",
    "commonjs",
    "--target",
    "ES2022",
    "--lib",
    "ES2022",
    "--strict",
    "--esModuleInterop",
    "--skipLibCheck",
    "--forceConsistentCasingInFileNames",
    "--types",
    "node",
  ];
  const tsc = spawnSync("node", args, { cwd: pkgRoot, encoding: "utf-8" });
  if (tsc.status !== 0) {
    console.error(
      "tsc emit failed:\n" + (tsc.stdout || "") + (tsc.stderr || ""),
    );
    process.exit(1);
  }
  const require = createRequire(import.meta.url);
  return require(join(buildDir, "virtual-router.js"));
}

/** A physical model as the registry would hand one over. */
export function model(provider, id, extra = {}) {
  return { provider, id, reasoning: true, ...extra };
}

/** A route health snapshot entry; every field explicit so a test reads plainly. */
export function entry(provider, overrides = {}) {
  return {
    provider,
    ring: { usable: 2, total: 2 },
    deathClass: null,
    deathAt: 0,
    deathModelId: null,
    modelIds: ["shared/flash"],
    models: {},
    ...overrides,
  };
}

export function snapshot(routes) {
  return { routes };
}
