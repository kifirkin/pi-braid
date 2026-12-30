#!/usr/bin/env node
/**
 * pre-push-preflight.mjs - fast changed-files preflight before pushing.
 *
 * The CI quality gate takes minutes, so a formatting, lint or typecheck slip
 * costs a whole run. This helper checks only the files changed against the
 * upstream base: Prettier, ESLint, the fast TypeScript project check for each
 * changed package, and the changed test files themselves. It never runs the
 * full test suite.
 *
 * Usage:
 *   node scripts/pre-push-preflight.mjs [--base <ref>] [--no-color]
 *   node scripts/pre-push-preflight.mjs --changed-file <path> [--changed-file <path>...]
 *   node scripts/pre-push-preflight.mjs --all-files [--no-color]
 *
 * --base <ref>        compare HEAD and the working tree against the merge base
 *                     with <ref> (default: origin/HEAD, origin/main, main)
 * --changed-file      use an explicit path instead of asking git for the list;
 *                     repeatable, and missing files are treated as deleted
 * --all-files         widen the static checks to every tracked file and skip
 *                     test execution so the full suite is never run
 * --no-color          disable ANSI output
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyChangedFiles, toPosixPath } from "./lib/preflight-rules.mjs";

const scriptRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const toolBin = (name) => join(scriptRoot, "node_modules", ".bin", name);

function parseArgs(argv) {
  const flags = {
    allFiles: false,
    noColor: false,
    base: null,
    changedFiles: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--all-files") {
      flags.allFiles = true;
    } else if (arg === "--no-color") {
      flags.noColor = true;
    } else if (arg === "--base") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        fail("--base needs a git ref");
      }
      flags.base = value;
      i += 1;
    } else if (arg.startsWith("--base=")) {
      flags.base = arg.slice("--base=".length);
      if (flags.base === "") fail("--base needs a git ref");
    } else if (arg === "--changed-file") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        fail("--changed-file needs a path");
      }
      flags.changedFiles.push(value);
      i += 1;
    } else if (arg.startsWith("--changed-file=")) {
      const value = arg.slice("--changed-file=".length);
      if (value === "") fail("--changed-file needs a path");
      flags.changedFiles.push(value);
    } else {
      fail(`unknown argument: ${arg}`);
    }
  }
  return flags;
}

function fail(message) {
  console.error(`preflight: ${message}`);
  process.exit(2);
}

function git(args, cwd) {
  return spawnSync("git", args, { cwd, encoding: "utf8" });
}

function repoRootFor(cwd) {
  const result = git(["rev-parse", "--show-toplevel"], cwd);
  if (result.status === 0 && result.stdout.trim() !== "") {
    return resolve(result.stdout.trim());
  }
  return scriptRoot;
}

function defaultBase(root) {
  const symbolic = git(
    ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
    root,
  );
  if (symbolic.status === 0 && symbolic.stdout.trim() !== "") {
    return symbolic.stdout.trim();
  }
  for (const candidate of ["origin/main", "origin/master", "main", "master"]) {
    const check = git(["rev-parse", "--verify", "--quiet", candidate], root);
    if (check.status === 0) return candidate;
  }
  return null;
}

function changedFromGit(root, base) {
  const merged = git(["merge-base", "HEAD", base], root);
  if (merged.status === 0 && merged.stdout.trim() !== "") {
    const mergeBase = merged.stdout.trim();
    const diff = git(
      ["diff", "--name-only", "--diff-filter=ACMR", mergeBase],
      root,
    );
    if (diff.status === 0) {
      return diff.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");
    }
  }
  const fallback = git(
    ["diff", "--name-only", "--diff-filter=ACMR", "HEAD~1"],
    root,
  );
  if (fallback.status === 0) {
    return fallback.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
  }
  fail(
    `could not determine changed files against ${base}; pass --base <ref> or --changed-file <path>`,
  );
}

function changedFromAllFiles(root) {
  const result = git(["ls-files"], root);
  if (result.status !== 0) {
    fail("git ls-files failed; --all-files needs a git working tree");
  }
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

function relativeToRoot(root, raw) {
  const absolute = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
  return toPosixPath(relative(root, absolute));
}

function runTool(command, args, root) {
  const startedAt = Date.now();
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  return {
    status: result.status,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
    error: result.error,
    ms: Date.now() - startedAt,
  };
}

const flags = parseArgs(process.argv.slice(2));
const cwd = process.cwd();
const root = repoRootFor(cwd);
const colorEnabled =
  !flags.noColor && process.env.NO_COLOR === undefined && process.stderr.isTTY;
const paint = (code, text) =>
  colorEnabled ? `\u001b[${code}m${text}\u001b[0m` : text;
const okMark = paint("32", "ok");
const failMark = paint("31", "FAIL");

let rawChanged;
if (flags.changedFiles.length > 0) {
  rawChanged = flags.changedFiles.map((file) => relativeToRoot(root, file));
} else if (flags.allFiles) {
  rawChanged = changedFromAllFiles(root);
} else {
  const base = flags.base ?? defaultBase(root);
  if (base === null) {
    fail(
      "no upstream base ref found; pass --base <ref> or --changed-file <path>",
    );
  }
  rawChanged = changedFromGit(root, base);
}

const present = [];
for (const raw of rawChanged) {
  const path = toPosixPath(raw);
  if (path === "" || path.startsWith("../")) continue;
  if (!existsSync(join(root, path))) {
    console.log(`skip missing ${path}`);
    continue;
  }
  present.push(path);
}

const classified = classifyChangedFiles(present);
const failures = [];
const okLines = [];

function recordOk(name, count, ms) {
  okLines.push(
    `${okMark} ${name} (${count} file(s), ${(ms / 1000).toFixed(1)}s)`,
  );
}

function recordFailure(name, args, output, fix) {
  failures.push({ name, args, output, fix });
}

// 1. Prettier on changed files it covers, honoring .prettierignore.
if (classified.prettier.length > 0) {
  const files = classified.prettier;
  const result = runTool(
    toolBin("prettier"),
    ["--check", "--no-color", ...files],
    root,
  );
  if (result.status === 0) {
    recordOk("prettier", files.length, result.ms);
  } else {
    recordFailure(
      "prettier",
      files,
      result.error?.message ?? result.output,
      `./node_modules/.bin/prettier --write ${files.join(" ")}`,
    );
  }
}

// 2. ESLint on changed files inside the repository lint globs.
if (classified.eslint.length > 0) {
  const files = classified.eslint;
  const result = runTool(
    toolBin("eslint"),
    ["--max-warnings", "0", "--no-error-on-unmatched-pattern", ...files],
    root,
  );
  if (result.status === 0) {
    recordOk("eslint", files.length, result.ms);
  } else {
    recordFailure(
      "eslint",
      files,
      result.error?.message ?? result.output,
      `./node_modules/.bin/eslint --fix ${files.join(" ")}`,
    );
  }
}

// 3. Fast TypeScript check for each changed package project.
for (const tsconfig of classified.typecheck) {
  const result = runTool(
    toolBin("tsc"),
    ["-p", join(root, tsconfig), "--noEmit"],
    root,
  );
  if (result.status === 0) {
    recordOk(`typecheck ${tsconfig}`, 1, result.ms);
  } else {
    recordFailure(
      `typecheck ${tsconfig}`,
      [tsconfig],
      result.error?.message ?? result.output,
      `./node_modules/.bin/tsc -p ${tsconfig} --noEmit`,
    );
  }
}

// 4. Changed test files, run directly with the repository runner convention.
// --all-files never executes tests, because that would be the full suite.
const skipTests = flags.allFiles && flags.changedFiles.length === 0;
if (skipTests && classified.tests.length > 0) {
  console.log(
    `skip tests under --all-files (${classified.tests.length} file(s)); run the suite explicitly when intended`,
  );
} else {
  for (const file of classified.tests) {
    const result = runTool(process.execPath, [join(root, file)], root);
    if (result.status === 0) {
      recordOk(`test ${file}`, 1, result.ms);
    } else {
      recordFailure(
        `test ${file}`,
        [file],
        result.error?.message ?? result.output,
        `node ${file}`,
      );
    }
  }
}

for (const line of okLines) console.log(line);

if (failures.length > 0) {
  console.error(`preflight: ${failures.length} check(s) failed`);
  for (const failure of failures) {
    console.error(`  ${failMark} ${failure.name}`);
    if (failure.output.trim() !== "") {
      for (const line of failure.output.trimEnd().split("\n")) {
        console.error(`    ${line}`);
      }
    }
    console.error(`    fix: ${failure.fix}`);
  }
  process.exit(1);
}

console.log(
  `preflight: ${paint("32", "ok")} - prettier ${classified.prettier.length}, eslint ${classified.eslint.length}, typecheck ${classified.typecheck.length}, tests ${skipTests ? 0 : classified.tests.length}`,
);
