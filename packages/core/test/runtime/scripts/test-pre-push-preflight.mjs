/**
 * Test: scripts/pre-push-preflight.mjs - changed-files checks stay focused.
 *
 * The pure classifier decides which files each tool sees, and the CLI is
 * exercised against throwaway git repositories so no verdict depends on the
 * working tree of this repository. The cases cover:
 *
 *   - Prettier covers JS/TS/MJS/JSON/MD and honors the repository ignore rules;
 *   - ESLint covers exactly the repository lint globs;
 *   - TypeScript checks map to the package project that owns the file;
 *   - only test files under packages/<name>/test trigger test execution;
 *   - a clean changed file exits 0, an unformatted file exits 1 and prints the
 *     exact prettier --write fix, a missing file is skipped as deleted, and
 *     --base selects the diff against the named ref.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  classifyChangedFiles,
  isPrettierCandidate,
  isTestFile,
  tsconfigFor,
} from "../../../../../scripts/lib/preflight-rules.mjs";

const ROOT = resolve(import.meta.dirname, "../../../../..");
const SCRIPT = join(ROOT, "scripts", "pre-push-preflight.mjs");

function git(dir, ...args) {
  const result = spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
  });
  assert.equal(
    result.status,
    0,
    `git ${args.join(" ")} failed: ${result.stderr}`,
  );
  return result.stdout.trim();
}

function tempRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), "pre-push-preflight-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "fixture@example.test");
  git(dir, "config", "user.name", "fixture");
  return dir;
}

function runCli(cwd, args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    encoding: "utf8",
  });
}

test("classifier maps paths to the checks they trigger", () => {
  const result = classifyChangedFiles([
    "scripts/pre-push-preflight.mjs",
    "packages/core/src/index.ts",
    "packages/providers/index.ts",
    "packages/contrib/logger.ts",
    "packages/telegram/src/index.ts",
    "packages/core/test/runtime/core/test-example.mjs",
    "packages/core/scripts/run-tests.mjs",
    "packages/core/docs/LOCAL_DEV.md",
    "README.md",
    "package.json",
    "packages/core/src/index.ts",
  ]);
  assert.deepEqual(result.prettier, [
    "README.md",
    "package.json",
    "packages/contrib/logger.ts",
    "packages/core/docs/LOCAL_DEV.md",
    "packages/core/src/index.ts",
    "packages/providers/index.ts",
    "packages/telegram/src/index.ts",
    "scripts/pre-push-preflight.mjs",
  ]);
  assert.deepEqual(result.eslint, [
    "packages/contrib/logger.ts",
    "packages/core/scripts/run-tests.mjs",
    "packages/core/src/index.ts",
    "packages/core/test/runtime/core/test-example.mjs",
    "packages/providers/index.ts",
    "packages/telegram/src/index.ts",
    "scripts/pre-push-preflight.mjs",
  ]);
  assert.deepEqual(result.typecheck, [
    "packages/contrib/tsconfig.json",
    "packages/core/tsconfig.json",
    "packages/providers/tsconfig.json",
    "packages/telegram/tsconfig.json",
  ]);
  assert.deepEqual(result.tests, [
    "packages/core/test/runtime/core/test-example.mjs",
  ]);
});

test("prettier ignores core JS/MJS, artifacts and the generated schema", () => {
  assert.equal(isPrettierCandidate("src/app.ts"), true);
  assert.equal(isPrettierCandidate("README.md"), true);
  assert.equal(isPrettierCandidate("package.json"), true);
  assert.equal(isPrettierCandidate("packages/core/src/index.ts"), true);
  assert.equal(isPrettierCandidate("packages/core/scripts/run-tests.mjs"), false);
  assert.equal(isPrettierCandidate("packages/core/test/example.js"), false);
  assert.equal(
    isPrettierCandidate("packages/core/schema/braid.schema.json"),
    false,
  );
  assert.equal(isPrettierCandidate("node_modules/pkg/index.js"), false);
  assert.equal(isPrettierCandidate("packages/core/dist/index.js"), false);
  assert.equal(isPrettierCandidate("scripts/notes.txt"), false);
});

test("typecheck and test mappings stay package-scoped", () => {
  assert.equal(tsconfigFor("packages/core/src/lib/a.ts"), "packages/core/tsconfig.json");
  assert.equal(tsconfigFor("packages/core/test/a.ts"), null);
  assert.equal(tsconfigFor("packages/telegram/src/a.ts"), "packages/telegram/tsconfig.json");
  assert.equal(tsconfigFor("packages/telegram/test/a.ts"), null);
  assert.equal(isTestFile("packages/providers/test/a.test.mjs"), true);
  assert.equal(isTestFile("packages/providers/test/helper.mjs"), true);
  assert.equal(isTestFile("scripts/test-affected.mjs"), false);
  assert.equal(isTestFile("packages/core/scripts/run-tests.mjs"), false);
});

test("clean changed file passes and missing changed file is skipped", (t) => {
  const dir = tempRepo(t);
  writeFileSync(join(dir, "clean.md"), "# Title\n\nBody text.\n");
  const clean = runCli(dir, ["--changed-file", "clean.md", "--no-color"]);
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /preflight: ok/);
  assert.match(clean.stdout, /prettier \(1 file\(s\)/);

  const missing = runCli(dir, [
    "--changed-file",
    "gone.md",
    "--no-color",
  ]);
  assert.equal(missing.status, 0, missing.stderr);
  assert.match(missing.stdout, /skip missing gone\.md/);
  assert.match(missing.stdout, /preflight: ok/);
});

test("unformatted changed file fails with the exact fix command", (t) => {
  const dir = tempRepo(t);
  writeFileSync(join(dir, "messy.md"), "# Title\n\n*  item one\n*  item two\n");
  const result = runCli(dir, ["--changed-file", "messy.md", "--no-color"]);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /preflight: 1 check\(s\) failed/);
  assert.match(result.stderr, /FAIL prettier/);
  assert.match(
    result.stderr,
    /fix: \.\/node_modules\/\.bin\/prettier --write messy\.md/,
  );
});

test("--base selects files changed since the merge base", (t) => {
  const dir = tempRepo(t);
  writeFileSync(join(dir, "clean.md"), "# Title\n\nBody text.\n");
  git(dir, "add", "clean.md");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "messy.md"), "# Title\n\n*  item one\n*  item two\n");
  git(dir, "add", "messy.md");
  git(dir, "commit", "-q", "-m", "messy change");
  const failed = runCli(dir, ["--base", "main", "--no-color"]);
  assert.equal(failed.status, 1, failed.stdout);
  assert.match(failed.stderr, /FAIL prettier/);
  assert.match(failed.stderr, /messy\.md/);
  assert.doesNotMatch(failed.stderr, /clean\.md/);
});
