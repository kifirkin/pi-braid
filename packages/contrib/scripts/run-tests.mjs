#!/usr/bin/env node
/**
 * pi-braid-contrib test runner.
 * Run: node scripts/run-tests.mjs  (or: npm test)
 *
 * The package's tests used to run as one serial shell chain of ~90 node
 * invocations. They are independent processes, so this runner keeps the same
 * flag groups and the same explicit file lists and runs them in a bounded pool:
 *
 *   plain     node <file>
 *   strip     node --experimental-strip-types <file>
 *   register  node --experimental-strip-types --import ./test/lib/register-ts-resolve.mjs <file>
 *   test      node --test <explicit file list> (node:test files)
 *
 * Two rules are not negotiable here:
 *   - `node --test` is never invoked with zero file arguments: bare
 *     auto-discovery walks test/design/fixtures and mutates its snapshots.
 *     Every node:test task passes an explicit argv list built from the plan and
 *     the controller/test directory listing.
 *   - the plan below covers every test file in the package. The runner walks the
 *     package for *.test.mjs / *.test.ts files and refuses when one is missing
 *     from the plan, so a new test cannot silently stop running.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(__dirname, "..");

import { readShard, shardFiles } from "../../core/scripts/lib/test-shard.mjs";

const STRIP = ["--experimental-strip-types"];
const REGISTER = [
  "--experimental-strip-types",
  "--import",
  "./test/lib/register-ts-resolve.mjs",
];

const PLAIN = [
  "test/manifest-deps.test.mjs",
  "test/browser-tool-inputs.test.mjs",
  "test/tool-input-defaults.test.mjs",
  "test/git-tool.test.mjs",
  "test/voice-turn-gate.test.mjs",
  "test/voice-speaker.test.mjs",
  "test/voice-client-turns.test.mjs",
  "test/voice-client.test.mjs",
  "voice/test/observe-server.test.mjs",
  "voice/test/jev.test.mjs",
  "voice/test/observe.test.mjs",
  "voice/test/observe-delivery.test.mjs",
  "voice/test/jev-client.test.mjs",
  "voice/test/voice-addressee.test.mjs",
  "voice/test/voice-input-pacing.test.mjs",
  "voice/test/voice-config.test.mjs",
  "voice/test/voice-unknown-speakers.test.mjs",
  "voice/test/voice-traces.test.mjs",
  "voice/test/voice-harness.test.mjs",
  "voice/test/voice-synthetic-call.test.mjs",
  "voice/test/voice-answer-delivery.test.mjs",
  "voice/test/voice-say.test.mjs",
  "voice/test/voice-instance.test.mjs",
  "voice/test/voice-tool-output.test.mjs",
  "voice/test/voice-mic-guard.test.mjs",
  "voice/test/local-voice-client.test.mjs",
  "voice/test/parakeet-asr.test.mjs",
  "voice/test/pipeline-tts.test.mjs",
  "voice/test/voice-bargein.test.mjs",
  "voice/test/voice-pipeline-quality.test.mjs",
  "voice/test/speech-http-voice.test.mjs",
];

const STRIP_ONLY = [
  "network-monitor/test.ts",
  "state-paths.test.ts",
  "test/design/vision.test.mjs",
];

const WITH_REGISTER = [
  "test/contrib-toggles.test.mjs",
  "test/network-monitor-live-config.test.mjs",
  "test/test-healthcheck-coldstart.mjs",
  "test/design/fixture.test.mjs",
  "test/design/board.test.mjs",
  "test/design/adapter-idle.test.mjs",
  "test/voice-extension.test.mjs",
  "voice/test/voice-tui-panel.test.mjs",
];

const NODE_TEST_SINGLE = ["voice/test/voice-credit-guard.test.mjs"];

function controllerTests() {
  const dir = join(pkgRoot, "controller/test");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".test.mjs"))
    .sort()
    .map((name) => `controller/test/${name}`);
}

/** Every test file the package carries, as package-relative paths. */
function walkedTests() {
  const found = [];
  const skip = new Set(["node_modules", "dist", ".git"]);
  const walk = (abs) => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const full = join(abs, entry.name);
      const rel = relative(pkgRoot, full).split("\\").join("/");
      if (entry.isDirectory()) {
        if (rel.startsWith("test/design/fixtures")) continue;
        walk(full);
      } else if (
        /\.test\.m?[jt]s$/.test(entry.name) ||
        rel === "network-monitor/test.ts"
      ) {
        found.push(rel);
      }
    }
  };
  walk(pkgRoot);
  return found.sort();
}

function validatePlan() {
  const controller = controllerTests();
  const planned = [
    ...PLAIN,
    ...STRIP_ONLY,
    ...WITH_REGISTER,
    ...NODE_TEST_SINGLE,
    ...controller,
  ];
  const missing = planned.filter((file) => !existsSync(join(pkgRoot, file)));
  if (missing.length > 0) {
    console.error(
      `contrib test runner: plan names file(s) that do not exist: ${missing.join(", ")}`,
    );
    process.exit(1);
  }
  const plannedSet = new Set(planned);
  const unplanned = walkedTests().filter((file) => !plannedSet.has(file));
  if (unplanned.length > 0) {
    console.error(
      `contrib test runner: test file(s) not in the plan (add them to scripts/run-tests.mjs): ${unplanned.join(", ")}`,
    );
    process.exit(1);
  }
  // Re-check the snapshots fixture is untouched by any auto-discovered task:
  // the node:test task below always carries an explicit file list.
  if (controller.length === 0) {
    console.error("contrib test runner: controller/test carries no test files");
    process.exit(1);
  }
  return controller;
}

const controller = validatePlan();

/**
 * Tests that assert wall-clock schedules or shared adapter state run alone:
 * under a busy pool the voice idle-wake case can observe the first wake append
 * before the pre-roll batch lands, the cursor helper bounds two reads by a
 * short wall clock, and voice-addressee's driver turns wait on wall-clock
 * timers. Serialising these keeps the pool's parallelism for the rest without
 * turning a scheduling jitter into a red suite.
 */
const EXCLUSIVE = new Set([
  "voice/test/voice-mic-guard.test.mjs",
  "voice/test/voice-credit-guard.test.mjs",
  "voice/test/voice-addressee.test.mjs",
]);

/** The task list: one process invocation each, with the pool weight it needs. */
function buildTasks(shard) {
  const bulk = [];
  const exclusive = [];
  const add = (
    file,
    argv,
    target = file && EXCLUSIVE.has(file) ? exclusive : bulk,
  ) => {
    target.push({ file, argv, weight: 1 });
  };
  for (const file of shardFiles(PLAIN, shard)) add(file, [file]);
  for (const file of shardFiles(STRIP_ONLY, shard)) add(file, [...STRIP, file]);
  for (const file of shardFiles(WITH_REGISTER, shard))
    add(file, [...REGISTER, file]);
  for (const file of shardFiles(NODE_TEST_SINGLE, shard))
    add(file, ["--test", file]);
  const budget = Math.max(1, Math.min(8, availableParallelism()));
  const testConcurrency = Math.max(1, Math.min(4, Math.floor(budget / 2)));
  const shardController = shardFiles(controller, shard);
  // The largest group first: its long files overlap the single-file tasks
  // instead of landing at the end of the pool.
  if (shardController.length > 0) {
    bulk.unshift({
      file: `controller/test (${shardController.length} files)`,
      argv: [
        "--test",
        `--test-concurrency=${testConcurrency}`,
        ...shardController,
      ],
      weight: testConcurrency,
    });
  }
  return { bulk, exclusive, budget };
}

const shard = readShard(process.argv.slice(2));
const { bulk, exclusive, budget } = buildTasks(shard);
const tasks = [...bulk, ...exclusive];
const TIMEOUT_MS = 240_000;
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

function runTask(task) {
  const scratch = mkdtempSync(join(tmpdir(), "pi-braid-contrib-test-"));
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
      child = spawn(process.execPath, task.argv, {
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

const results = new Array(tasks.length);
const startedAt = Date.now();

/** Run one task group in a pool bounded by the shared budget. */
async function runPool(group, offset) {
  let next = 0;
  let activeWeight = 0;
  let completed = 0;
  await new Promise((done) => {
    const launch = () => {
      while (
        next < group.length &&
        activeWeight + group[next].weight <= budget
      ) {
        const index = next;
        next += 1;
        activeWeight += group[index].weight;
        runTask(group[index]).then((result) => {
          results[offset + index] = result;
          activeWeight -= group[index].weight;
          completed += 1;
          if (completed === group.length) done();
          else launch();
        });
      }
      if (
        next === group.length &&
        activeWeight === 0 &&
        completed < group.length
      )
        done();
    };
    launch();
  });
}

await runPool(bulk, 0);
// The timing-sensitive files run one at a time, after the pool drains.
for (let index = 0; index < exclusive.length; index++) {
  results[bulk.length + index] = await runTask(exclusive[index]);
}

let passed = 0;
let failed = 0;
const failures = [];
for (let index = 0; index < tasks.length; index++) {
  const task = tasks[index];
  const result = results[index];
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  if (result.timedOut) {
    failed++;
    failures.push(task.file);
    console.error(`[${task.file}] FAIL (timeout after ${TIMEOUT_MS / 1000}s)`);
  } else if (result.status === 0) {
    passed++;
  } else {
    failed++;
    failures.push(task.file);
    const reason = result.error
      ? result.error.message
      : (result.status ?? result.signal ?? "unknown");
    console.error(`[${task.file}] FAIL (exit ${reason})`);
  }
}

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
console.log(
  `contrib: ${passed} passed, ${failed} failed in ${seconds}s` +
    (shard ? ` (shard ${shard.index}/${shard.total})` : ""),
);
if (failures.length > 0) {
  console.error(`failed: ${failures.join(", ")}`);
  process.exit(1);
}
