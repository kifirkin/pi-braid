#!/usr/bin/env node
/**
 * run-ci-test-shard.mjs - run one deterministic shard of every workspace suite.
 *
 * Usage: node scripts/run-ci-test-shard.mjs <index>/<total>
 *
 * CI runs six of these in parallel (the `tests` matrix in ci.yml). Every
 * workspace package that declares a `test` script is discovered from the tree,
 * not listed here, so a new suite cannot silently sit outside the gate. Each
 * package runner receives the same `--shard <index>/<total>` and partitions its
 * own population by the same stable path hash, so the union of the shards is
 * the full suite the local `ci:check` chain runs and no test runs twice.
 *
 * The skills suite is a handful of contract scripts with no runner of its own;
 * it is not shardable and runs whole in shard 1 only.
 *
 * The caller builds first (the CI job runs `npm run build:clean` and exports
 * PI_BUILD_DONE=1), so each package suite skips its redundant rebuild.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

const raw = process.argv[2] ?? "";
const match = /^(\d+)\/(\d+)$/.exec(raw.trim());
const index = match ? Number(match[1]) : NaN;
const total = match ? Number(match[2]) : NaN;
if (
  !match ||
  !Number.isInteger(index) ||
  !Number.isInteger(total) ||
  total < 1 ||
  index < 1 ||
  index > total
) {
  console.error(
    `run-ci-test-shard: expected <index>/<total> with 1 <= index <= total, got "${raw}"`,
  );
  process.exit(2);
}

/** Every workspace package carrying a `test` script, sorted by directory. */
function workspaceSuites() {
  const suites = [];
  for (const entry of readdirSync(join(root, "packages"), {
    withFileTypes: true,
  }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!entry.isDirectory()) continue;
    const manifestPath = join(root, "packages", entry.name, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (typeof manifest.scripts?.test !== "string") continue;
    suites.push(entry.name);
  }
  return suites;
}

/** Suites whose test script cannot take `--shard`; the whole suite runs in shard 1. */
const UNSHARDED = new Set(["skills"]);

const suites = workspaceSuites();
if (suites.length === 0) {
  console.error(
    "run-ci-test-shard: no workspace package declares a test script",
  );
  process.exit(1);
}

console.log(
  `run-ci-test-shard: shard ${index}/${total} of ${suites.join(", ")}`,
);

let failed = false;
for (const suite of suites) {
  if (UNSHARDED.has(suite)) {
    if (index !== 1) continue;
    const run = spawnSync("npm", ["run", "test", "-w", `packages/${suite}`], {
      cwd: root,
      env: process.env,
      stdio: "inherit",
    });
    if (run.status !== 0) {
      failed = true;
      console.error(
        `run-ci-test-shard: packages/${suite} failed with status ${run.status ?? run.signal}`,
      );
    }
    continue;
  }
  const run = spawnSync(
    "npm",
    [
      "run",
      "test",
      "-w",
      `packages/${suite}`,
      "--",
      "--shard",
      `${index}/${total}`,
    ],
    { cwd: root, env: process.env, stdio: "inherit" },
  );
  if (run.status !== 0) {
    failed = true;
    console.error(
      `run-ci-test-shard: packages/${suite} failed with status ${run.status ?? run.signal}`,
    );
  }
}

if (failed) process.exit(1);
