/**
 * Orchestrator registry concurrency: the lock registry and the worker registry
 * are read-modify-write stores shared across processes, so concurrent writers
 * must not lose each other's rows.
 *
 * Three child-process races:
 * 1. two processes acquire disjoint locks against one project and every lock
 *    survives;
 * 2. two processes register different rows and every row survives;
 * 3. one process closes a set of rows while another updates a different set;
 *    both sets keep their writes.
 *
 * Every registry path is pinned under a temporary BRAID_HOME/HOME before any
 * dist import; the live braid tree is never touched.
 *
 * Run: node --test test/runtime/orchestrator/test-registry-concurrency.mjs
 * (after npm run build)
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = join(HERE, "..", "..", "..", "dist");

const ROOT = mkdtempSync(join(tmpdir(), "registry-concurrency-"));
const HOME = join(ROOT, "home");
const BRAID_HOME = join(ROOT, "braid");
mkdirSync(HOME, { recursive: true });
mkdirSync(BRAID_HOME, { recursive: true });
process.env.HOME = HOME;
process.env.BRAID_HOME = BRAID_HOME;
process.env.PI_CODING_AGENT_DIR = join(ROOT, "agent");

after(() => rmSync(ROOT, { recursive: true, force: true }));

const DIST_URL = pathToFileURL(DIST).href;
const { acquireLock, getAllLocks } = await import(
  pathToFileURL(join(DIST, "lib", "orchestrator", "locks.js")).href
);
const { readWorkers, registerWorker } = await import(
  pathToFileURL(join(DIST, "lib", "orchestrator", "workers.js")).href
);

const CHILD = join(ROOT, "registry-child.mjs");
writeFileSync(
  CHILD,
  `
import { existsSync, writeFileSync } from "node:fs";
const [distUrl, action, configJson] = process.argv.slice(2);
const config = JSON.parse(configJson);
const workers = await import(distUrl + "/lib/orchestrator/workers.js");
const locks = await import(distUrl + "/lib/orchestrator/locks.js");

if (config.goPath) {
  writeFileSync(config.goPath + "." + config.id + ".ready", "ready");
  while (!existsSync(config.goPath)) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
}

const failures = [];
if (action === "locks") {
  for (let i = 0; i < config.count; i++) {
    const file = config.id + "-file-" + i + ".ts";
    if (!locks.acquireLock([file], "w-" + config.id + "-" + i, "branch-" + config.id, config.project)) {
      failures.push(file);
    }
  }
} else if (action === "workers") {
  for (let i = 0; i < config.count; i++) {
    const workerId = "w-" + config.id + "-" + i;
    const result = workers.registerWorker(
      { workerId, spec: "impl", cwd: config.project },
      config.project,
    );
    if (!result.ok) failures.push(workerId);
  }
} else if (action === "close") {
  for (const workerId of config.ids) {
    const result = workers.closeWorker(workerId, "error", [], config.project);
    if (!result || !result.closedAt || result.status !== "error") failures.push(workerId);
  }
} else if (action === "update") {
  for (const workerId of config.ids) {
    const result = workers.updateWorker(workerId, { status: "working" }, config.project);
    if (!result || result.status !== "working") failures.push(workerId);
  }
} else {
  failures.push("unknown-action:" + action);
}

process.stdout.write(JSON.stringify({ ok: failures.length === 0, failures }) + "\\n");
process.exit(failures.length > 0 ? 1 : 0);
`,
  "utf-8",
);

let seq = 0;
function freshProject() {
  const dir = join(ROOT, `project-${++seq}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function spawnChild(spec, goPath, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const config = { ...spec.config, id: spec.id, goPath };
    const child = spawn(process.execPath, [CHILD, DIST_URL, spec.action, JSON.stringify(config)], {
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`child ${spec.id} timed out: ${stderr}`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ id: spec.id, code, stdout, stderr });
    });
  });
}

async function runConcurrent(specs) {
  const goPath = join(ROOT, `go-${++seq}`);
  const running = specs.map((spec) => spawnChild(spec, goPath));
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (specs.every((spec) => existsSync(`${goPath}.${spec.id}.ready`))) break;
    assert.ok(Date.now() < deadline, "a child never reached the barrier");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  writeFileSync(goPath, "go\n");
  const results = await Promise.all(running);
  for (const result of results) {
    assert.equal(result.code, 0, `child ${result.id} failed: ${result.stderr}`);
    const line = result.stdout.trim().split("\n").filter(Boolean).pop() ?? "{}";
    assert.equal(JSON.parse(line).ok, true, `child ${result.id} reported failures: ${result.stdout}`);
  }
  return results;
}

test("two processes acquiring disjoint locks on one project keep every lock", async () => {
  const project = freshProject();
  const count = 25;
  await runConcurrent([
    { id: "a", action: "locks", config: { project, count } },
    { id: "b", action: "locks", config: { project, count } },
  ]);

  const locks = getAllLocks(project);
  assert.equal(Object.keys(locks).length, count * 2, "no lock row was lost");
  for (const id of ["a", "b"]) {
    for (let i = 0; i < count; i++) {
      const row = locks[`${id}-file-${i}.ts`];
      assert.ok(row, `missing lock row ${id}-file-${i}.ts`);
      assert.equal(row.workerId, `w-${id}-${i}`);
      assert.equal(row.branch, `branch-${id}`);
    }
  }
});

test("two processes recording different rows keep every row", async () => {
  const project = freshProject();
  const count = 25;
  await runConcurrent([
    { id: "a", action: "workers", config: { project, count } },
    { id: "b", action: "workers", config: { project, count } },
  ]);

  const registry = readWorkers(project);
  assert.equal(Object.keys(registry.workers).length, count * 2, "no worker row was lost");
  for (const id of ["a", "b"]) {
    for (let i = 0; i < count; i++) {
      const row = registry.workers[`w-${id}-${i}`];
      assert.ok(row, `missing worker row w-${id}-${i}`);
      assert.equal(row.status, "admitted");
    }
  }
});

test("a close and an update in separate processes do not lose each other", async () => {
  const project = freshProject();
  const closeIds = [];
  const updateIds = [];
  for (let i = 0; i < 10; i++) {
    const closeId = `w-close-${i}`;
    const updateId = `w-update-${i}`;
    assert.equal(registerWorker({ workerId: closeId, spec: "impl", cwd: project }, project).ok, true);
    assert.equal(registerWorker({ workerId: updateId, spec: "impl", cwd: project }, project).ok, true);
    closeIds.push(closeId);
    updateIds.push(updateId);
  }

  await runConcurrent([
    { id: "closer", action: "close", config: { project, ids: closeIds } },
    { id: "updater", action: "update", config: { project, ids: updateIds } },
  ]);

  const registry = readWorkers(project).workers;
  for (const id of closeIds) {
    assert.ok(registry[id].closedAt, `${id} kept its closed stamp`);
    assert.equal(registry[id].status, "error");
  }
  for (const id of updateIds) {
    assert.equal(registry[id].status, "working", `${id} kept its update`);
    assert.equal(registry[id].closedAt, null);
  }
});

test("a lock registry keeps a parent write and a concurrent child write", async () => {
  const project = freshProject();
  assert.equal(acquireLock(["parent.ts"], "w-parent", "branch-parent", project), true);
  await runConcurrent([
    { id: "child", action: "locks", config: { project, count: 5 } },
  ]);
  const locks = getAllLocks(project);
  assert.ok(locks["parent.ts"], "the parent's lock survived");
  assert.equal(Object.keys(locks).length, 6);
});
