#!/usr/bin/env node
/**
 * build-dir-uniqueness.test.mjs — parallel-pool build-directory ownership.
 *
 * test/run-tests.mjs runs this directory's `.test.mjs` files in a concurrent
 * pool, and every compiling fixture deletes its own build directory before
 * compiling (rmSync) and after finishing. Two fixtures sharing one directory
 * under `repoRoot` therefore race: one removes or overwrites compiled modules
 * while the other is requiring them (observed on CI: presend-guard.test.mjs
 * failing with MODULE_NOT_FOUND for .race-build/presend-guard.js).
 *
 * Rule: no directory under `repoRoot` named like a build dir may be claimed by
 * two different test files. Pure check + a synthetic collision control so a
 * green result proves the detector can see collisions.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));

/** Map each repoRoot-local build-dir literal to the files that use it. */
function collectRepoBuildDirs(fileContents) {
  const owners = new Map();
  const re = /join\(\s*repoRoot\s*,\s*"(\.[^"]*build[^"]*)"\s*\)/g;
  for (const [file, text] of Object.entries(fileContents)) {
    for (const match of text.matchAll(re)) {
      const dirName = match[1];
      if (!owners.has(dirName)) owners.set(dirName, new Set());
      owners.get(dirName).add(file);
    }
  }
  return owners;
}

test("no two provider test files share a repoRoot build directory", () => {
  const files = readdirSync(here).filter((f) => f.endsWith(".mjs"));
  const fileContents = {};
  for (const f of files) {
    fileContents[f] = readFileSync(join(here, f), "utf8");
  }
  const owners = collectRepoBuildDirs(fileContents);
  assert.ok(
    owners.size >= 15,
    `expected to find the suite's build-dir declarations (found ${owners.size}); refusing to pass on an empty scan`,
  );
  const shared = [];
  for (const [dirName, set] of owners) {
    if (set.size > 1)
      shared.push(`${dirName} -> ${[...set].sort().join(", ")}`);
  }
  assert.deepEqual(
    shared,
    [],
    `shared build dirs break under the parallel test pool:\n${shared.join("\n")}`,
  );
});

test("collision detector control: two files naming one dir is caught", () => {
  const owners = collectRepoBuildDirs({
    "a.test.mjs": 'const buildDir = join(repoRoot, ".race-build-shared");',
    "b.test.mjs": 'const out = join(repoRoot, ".race-build-shared");',
  });
  assert.deepEqual([...(owners.get(".race-build-shared") ?? [])].sort(), [
    "a.test.mjs",
    "b.test.mjs",
  ]);
});
