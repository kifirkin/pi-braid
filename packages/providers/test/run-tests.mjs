#!/usr/bin/env node
/**
 * pi-braid-providers test runner.
 * Run: node test/run-tests.mjs  (or: npm test)
 *
 * Every test file runs in its own detached process group and its own TMPDIR, in
 * a bounded pool, and results print in file order. The files are independent
 * node scripts, so overlapping them is what keeps the package suite from paying
 * thirty-odd node startups one after another.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(__dirname, "..");

import { readShard, shardFiles } from "../../core/scripts/lib/test-shard.mjs";

const shard = readShard(process.argv.slice(2));
const testFiles = shardFiles(
  readdirSync(__dirname)
    .filter((f) => f.endsWith(".test.mjs"))
    .sort(),
  shard,
);
if (testFiles.length === 0 && !shard) {
  console.error("providers: no test files found");
  process.exit(1);
}

const TIMEOUT_MS = 120_000;
const JOBS = Math.max(1, Math.min(availableParallelism(), 8));
const liveGroups = new Set();
const liveScratchDirs = new Set();

function killGroup(pid) {
  if (typeof pid !== "number") return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // ESRCH: the group is already gone.
  }
}

function removeScratch(target) {
  rmSync(target, { recursive: true, force: true });
  if (!existsSync(target)) liveScratchDirs.delete(target);
}

function runFile(file) {
  const scratch = mkdtempSync(join(tmpdir(), "pi-braid-providers-test-"));
  liveScratchDirs.add(scratch);
  return new Promise((settle) => {
    const out = [];
    const err = [];
    let settled = false;
    let timedOut = false;
    let timer;
    let child;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (typeof child?.pid === "number") {
        killGroup(child.pid);
        liveGroups.delete(child.pid);
      }
      try {
        removeScratch(scratch);
      } catch {
        // A leftover sandbox never changes a verdict.
      }
      settle({
        ...payload,
        timedOut,
        stdout: out.join(""),
        stderr: err.join(""),
      });
    };
    try {
      child = spawn(process.execPath, [join("test", file)], {
        cwd: pkgRoot,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, TMPDIR: scratch },
      });
    } catch (error) {
      finish({ status: null, signal: null, error });
      return;
    }
    if (typeof child.pid === "number") liveGroups.add(child.pid);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", (error) => finish({ status: null, signal: null, error }));
    child.on("close", (status, signal) => finish({ status, signal }));
    timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
      finish({ status: null, signal: "SIGKILL" });
    }, TIMEOUT_MS);
  });
}

for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  process.on(signal, () => {
    for (const pid of liveGroups) killGroup(pid);
    for (const dir of liveScratchDirs) {
      try {
        removeScratch(dir);
      } catch {
        // The exit code still has to be the signal's.
      }
    }
    console.log(
      `\n  ${signal}: killed ${liveGroups.size} running file group(s)`,
    );
    process.exit(code);
  });
}

const results = new Array(testFiles.length);
let cursor = 0;
async function slot() {
  for (;;) {
    const index = cursor;
    cursor += 1;
    if (index >= testFiles.length) return;
    results[index] = await runFile(testFiles[index]);
  }
}

const startedAt = Date.now();
await Promise.all(
  Array.from({ length: Math.min(JOBS, testFiles.length) }, () => slot()),
);

let passed = 0;
let failed = 0;
const failures = [];
for (let index = 0; index < testFiles.length; index++) {
  const file = testFiles[index];
  const result = results[index];
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  if (result.timedOut) {
    failed++;
    failures.push(file);
    console.error(`[${file}] FAIL (timeout after ${TIMEOUT_MS / 1000}s)`);
  } else if (result.status === 0) {
    passed++;
  } else {
    failed++;
    failures.push(file);
    const reason = result.error
      ? result.error.message
      : (result.status ?? result.signal ?? "unknown");
    console.error(`[${file}] FAIL (exit ${reason})`);
  }
}

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
console.log(
  `providers: ${passed} passed, ${failed} failed in ${seconds}s` +
    (shard ? ` (shard ${shard.index}/${shard.total})` : ""),
);
if (failures.length > 0) {
  console.error(`failed: ${failures.join(", ")}`);
  process.exit(1);
}
