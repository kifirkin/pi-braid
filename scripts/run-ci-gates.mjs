#!/usr/bin/env node
/**
 * run-ci-gates.mjs - run the independent static `check:*` scripts in parallel.
 *
 * `ci:check` used to chain every static check with `&&`, so the wall clock was
 * the sum of thirty serial process runs even though most of them read the same
 * tree and share nothing. The checks are independent: this runner takes every
 * `check:*` script declared in the root manifest, except the advisory one and
 * the three `ci:check` runs as their own segments (`check:docs`,
 * `check:ci-chain`, `check:provenance`), and runs them in a bounded pool.
 *
 * `--list` prints the script names this run would execute and exits, which is
 * what `check-ci-chain` reads to prove that every declared `check:*` script is
 * still reached by `ci:check` when the chain delegates to this runner.
 * `--list-extras` prints the three extra gates (lint, format:check, typecheck),
 * and `--skip-extra` runs only the `check:*` scripts. The local chain runs all
 * of them in one pool; CI runs the extras in their own parallel jobs, and
 * `check-ci-chain` verifies the split still covers every gate exactly once.
 *
 * Exit code 0 = every check passed, 1 = at least one failed (its output is
 * printed under a header naming it).
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

/** Check scripts the chain runs as their own segments, not through this pool. */
const SEGMENT_PINNED = new Set([
  "check:docs",
  "check:ci-chain",
  "check:provenance",
]);
/** The one advisory check deliberately outside `ci:check` (see check-ci-chain). */
const ADVISORY = new Set(["check:deadcode"]);

/** Extra npm `--` arguments a check needs beyond its manifest body. */
const EXTRA_ARGS = new Map([
  ["check:extension-api", ["--", "--strict"]],
  ["check:placement", ["--", "--strict"]],
]);

/** Static gates that are not named `check:*` but belong to the same pool. */
const EXTRA_GATES = ["lint", "format:check", "typecheck"];

/** Heaviest first so the pool does not finish on a long lint while other lanes idle. */
const PRIORITY = [
  "lint",
  "typecheck",
  "format:check",
  "check:doc-drift",
  "check:write-scope",
  "check:instruction-strings",
  "check:settings-docs",
  "check:source-claims",
];

function manifestChecks() {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const scripts = manifest.scripts ?? {};
  return Object.keys(scripts).filter((name) => name.startsWith("check:"));
}

function plannedChecks({ skipExtra = false } = {}) {
  const checks = [
    ...manifestChecks().filter(
      (name) => !SEGMENT_PINNED.has(name) && !ADVISORY.has(name),
    ),
    ...(skipExtra ? [] : EXTRA_GATES),
  ];
  const rank = (name) => {
    const index = PRIORITY.indexOf(name);
    return index === -1 ? PRIORITY.length : index;
  };
  return checks.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

if (process.argv.includes("--list-extras")) {
  for (const name of EXTRA_GATES) console.log(name);
  process.exit(0);
}

const planned = plannedChecks({
  skipExtra: process.argv.includes("--skip-extra"),
});

if (process.argv.includes("--list")) {
  // check-ci-chain reads the delegated `check:*` names; the extra legs are not
  // in that gate's vocabulary and are reported by the run phase.
  for (const name of planned) if (name.startsWith("check:")) console.log(name);
  process.exit(0);
}

if (!existsSync(join(root, "package.json"))) {
  console.error(`run-ci-gates: no root package.json at ${root}`);
  process.exit(1);
}

const jobsFlag = process.argv.indexOf("--jobs");
const rawJobs = jobsFlag === -1 ? "" : (process.argv[jobsFlag + 1] ?? "");
const parsedJobs = Number(rawJobs);
const JOBS =
  rawJobs !== "" && Number.isInteger(parsedJobs) && parsedJobs > 0
    ? parsedJobs
    : Math.max(1, Math.min(4, availableParallelism()));

function runCheck(name) {
  const startedAt = Date.now();
  return new Promise((settle) => {
    const args = ["run", name, ...(EXTRA_ARGS.get(name) ?? [])];
    const child = spawn("npm", args, {
      cwd: root,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    const done = (code, signal, error) => {
      settle({
        name,
        code: error ? 1 : code,
        signal,
        error,
        ms: Date.now() - startedAt,
        stdout: out.join(""),
        stderr: err.join(""),
      });
    };
    child.on("error", (error) => done(1, null, error));
    child.on("close", (code, signal) => done(code, signal));
  });
}

const results = new Array(planned.length);
let next = 0;
async function slot() {
  for (;;) {
    const index = next;
    next += 1;
    if (index >= planned.length) return;
    const result = await runCheck(planned[index]);
    results[index] = result;
    const seconds = (result.ms / 1000).toFixed(1);
    if (result.code === 0 && !result.signal) {
      console.log(`  ok ${result.name} (${seconds}s)`);
    } else {
      const why = result.signal
        ? `signal ${result.signal}`
        : `exit ${result.code}`;
      console.error(`  FAIL ${result.name} (${seconds}s, ${why})`);
    }
  }
}

const startedAt = Date.now();
await Promise.all(
  Array.from({ length: Math.min(JOBS, planned.length) }, () => slot()),
);

const failures = results.filter((result) => result.code !== 0 || result.signal);
if (failures.length > 0) {
  for (const result of failures) {
    console.error(`\n=== ${result.name} output ===`);
    process.stderr.write(result.stdout);
    process.stderr.write(result.stderr);
    if (result.error) console.error(result.error.message);
  }
  console.error(
    `\nrun-ci-gates: ${failures.length} of ${planned.length} check(s) failed: ${failures.map((f) => f.name).join(", ")}`,
  );
  process.exit(1);
}

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
console.log(
  `run-ci-gates: ${planned.length} check(s) passed in ${seconds}s (${JOBS} at a time)`,
);
