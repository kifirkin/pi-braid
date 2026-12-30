/**
 * Test: the runner honours named files and keeps the whole-tree walk when none
 * are named.
 *
 * The runner walked every .mjs under the test root whatever the command line
 * said, so `node scripts/run-tests.mjs <path>` ran the whole suite and reported
 * none of the path's own verdict. Pinned here over a bench package carrying the
 * runner under test:
 *
 * 1. A named file runs alone: the run names it, reports one passed file, and
 *    names no other file in the bench.
 * 2. A path relative to the package root (packages/core) and one relative to
 *    the repository root both name the same file.
 * 3. Two named files run in the order they were given, and the report lines
 *    follow it.
 * 4. A path that matches no test file exits non-zero and names the path.
 * 5. No argument still runs the whole tree, as the release chain depends on.
 *
 * Run: node test/runtime/test-runner-named-files.mjs
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { assertFixtureParses } from "./lib/fixture-guard.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = resolve(HERE, "../../scripts/run-tests.mjs");

/** A passing fixture whose own body stays out of the report. */
const PASS = `console.log("Results: 1 passed, 0 failed");\n`;

/** A bench package: the runner under test plus the files it will walk. */
const bench = mkdtempSync(join(tmpdir(), "runner-named-"));
const packageRoot = join(bench, "packages", "core");
const scripts = join(packageRoot, "scripts");
const testsDir = join(packageRoot, "test", "runtime");
mkdirSync(join(scripts, "lib"), { recursive: true });
mkdirSync(testsDir, { recursive: true });
writeFileSync(join(scripts, "run-tests.mjs"), readFileSync(RUNNER, "utf8"));
writeFileSync(
  join(scripts, "lib", "suite-lock.mjs"),
  readFileSync(resolve(dirname(RUNNER), "lib", "suite-lock.mjs"), "utf8"),
);
writeFileSync(
  join(scripts, "lib", "test-shard.mjs"),
  readFileSync(resolve(dirname(RUNNER), "lib", "test-shard.mjs"), "utf8"),
);
const FILES = ["test-alpha.mjs", "test-beta.mjs", "test-gamma.mjs"];
for (const name of FILES) {
  const target = join(testsDir, name);
  writeFileSync(target, PASS);
  assertFixtureParses(target);
}
assertFixtureParses(join(scripts, "run-tests.mjs"));

after(() => rmSync(bench, { recursive: true, force: true }));

/** Run the bench runner with the given arguments, dropping outer walk settings. */
function runRunner(args) {
  const env = { ...process.env, PI_TEST_TIMEOUT_MS: "10000" };
  for (const key of ["PI_TEST_ROOT", "PI_TEST_JOBS", "PI_TEST_ALLOWANCE", "PI_TEST_TIMINGS"]) {
    delete env[key];
  }
  const run = spawnSync(process.execPath, [join(scripts, "run-tests.mjs"), ...args], {
    cwd: bench,
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: run.status, output: `${run.stdout ?? ""}${run.stderr ?? ""}` };
}

test("a named file runs alone, resolved relative to the package root", () => {
  const run = runRunner(["test/runtime/test-alpha.mjs"]);
  assert.equal(run.status, 0, run.output);
  assert.match(run.output, /\[1\/1\] test-alpha\.mjs/, run.output);
  assert.match(run.output, /1 passed, 0 failed, 0 timed out/, run.output);
  assert.doesNotMatch(run.output, /test-beta\.mjs|test-gamma\.mjs/, run.output);
});

test("a path relative to the repository root names the same file", () => {
  const run = runRunner(["packages/core/test/runtime/test-beta.mjs"]);
  assert.equal(run.status, 0, run.output);
  assert.match(run.output, /\[1\/1\] test-beta\.mjs/, run.output);
  assert.match(run.output, /1 passed, 0 failed, 0 timed out/, run.output);
  assert.doesNotMatch(run.output, /test-alpha\.mjs|test-gamma\.mjs/, run.output);
});

test("two named files run in the order they were given", () => {
  const run = runRunner(["test/runtime/test-gamma.mjs", "test/runtime/test-alpha.mjs"]);
  assert.equal(run.status, 0, run.output);
  assert.match(run.output, /2 passed, 0 failed, 0 timed out/, run.output);
  const gammaAt = run.output.indexOf("[1/2] test-gamma.mjs");
  const alphaAt = run.output.indexOf("[2/2] test-alpha.mjs");
  assert.ok(gammaAt >= 0 && alphaAt > gammaAt, `the report follows the argument order\n${run.output}`);
  assert.doesNotMatch(run.output, /test-beta\.mjs/, run.output);
});

test("a path that matches no test file exits non-zero and names it", () => {
  const missing = "test/runtime/test-missing.mjs";
  const run = runRunner([missing]);
  assert.equal(run.status, 1, run.output);
  assert.ok(run.output.includes(missing), `the message must name the path\n${run.output}`);
  assert.doesNotMatch(run.output, /test-alpha\.mjs/, "no file runs for a path that names none");
  assert.doesNotMatch(run.output, /passed, 0 failed/, "no run summary for a refused path");
});

test("no argument still runs the whole tree", () => {
  const run = runRunner([]);
  assert.equal(run.status, 0, run.output);
  assert.match(run.output, /3 passed, 0 failed, 0 timed out/, run.output);
  for (const name of FILES) {
    assert.ok(run.output.includes(name), `${name} must be in the whole-tree walk\n${run.output}`);
  }
});

test("shard listings form a deterministic complete disjoint union", () => {
  const shardBench = mkdtempSync(join(tmpdir(), "runner-shard-"));
  const shardPackage = join(shardBench, "packages", "core");
  const shardScripts = join(shardPackage, "scripts");
  const shardTests = join(shardPackage, "test", "runtime");
  mkdirSync(join(shardScripts, "lib"), { recursive: true });
  mkdirSync(shardTests, { recursive: true });
  writeFileSync(join(shardScripts, "run-tests.mjs"), readFileSync(RUNNER, "utf8"));
  writeFileSync(
    join(shardScripts, "lib", "suite-lock.mjs"),
    readFileSync(resolve(dirname(RUNNER), "lib", "suite-lock.mjs"), "utf8"),
  );
  writeFileSync(
    join(shardScripts, "lib", "test-shard.mjs"),
    readFileSync(resolve(dirname(RUNNER), "lib", "test-shard.mjs"), "utf8"),
  );
  for (let i = 1; i <= 13; i += 1) {
    writeFileSync(join(shardTests, `test-shard-${String(i).padStart(2, "0")}.mjs`), PASS);
  }
  const runShard = (args) => {
    const env = { ...process.env, PI_TEST_TIMEOUT_MS: "10000" };
    for (const key of ["PI_TEST_ROOT", "PI_TEST_JOBS", "PI_TEST_ALLOWANCE", "PI_TEST_TIMINGS", "PI_TEST_SHARD"]) {
      delete env[key];
    }
    return spawnSync(process.execPath, [join(shardScripts, "run-tests.mjs"), ...args], {
      cwd: shardBench,
      env,
      encoding: "utf8",
      timeout: 60_000,
    });
  };
  const counted = (stdout) =>
    (stdout ?? "")
      .split("\n")
      .filter((line) => line.startsWith("counted\t"))
      .map((line) => line.split("\t")[1]);
  try {
    const fullRun = runShard(["--list"]);
    assert.equal(fullRun.status, 0, `${fullRun.stdout}${fullRun.stderr}`);
    const full = counted(fullRun.stdout);
    assert.equal(full.length, 13, "the bench lists every fixture");

    const owner = new Map();
    const byShard = new Map();
    for (let index = 1; index <= 6; index += 1) {
      const args =
        index % 2 === 1
          ? ["--list", "--shard", `${index}/6`]
          : ["--list", `--shard=${index}/6`];
      const run = runShard(args);
      assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
      const files = counted(run.stdout);
      for (const file of files) {
        assert.ok(!owner.has(file), `${file} appears in shard ${owner.get(file)} and shard ${index}`);
        owner.set(file, index);
      }
      assert.deepEqual(
        files,
        full.filter((file) => files.includes(file)),
        `shard ${index} keeps the full list's order`,
      );
      byShard.set(index, files);
    }
    assert.equal(owner.size, full.length, "the union of the six shards is the full population");
    for (const file of full) {
      assert.ok(owner.has(file), `${file} must belong to exactly one shard`);
    }
    const repeat = runShard(["--list", "--shard=3/6"]);
    assert.equal(repeat.status, 0, `${repeat.stdout}${repeat.stderr}`);
    assert.deepEqual(counted(repeat.stdout), byShard.get(3), "the partition is deterministic");
  } finally {
    rmSync(shardBench, { recursive: true, force: true });
  }
});

test("an invalid shard spec is refused rather than silently widening the run", () => {
  const run = runRunner(["--list", "--shard=0/6"]);
  assert.equal(run.status, 1, run.output);
  assert.match(run.output, /invalid shard="0\/6"/, run.output);
});
