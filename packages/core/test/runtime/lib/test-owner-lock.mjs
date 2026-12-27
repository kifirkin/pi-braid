/**
 * Owner-token cross-process lock: exclusive create, token-checked release,
 * heartbeated staleness, rename-based stale recovery and refusal identity.
 *
 * All locks live under a temporary directory; no live braid or project state
 * is read or written. Child processes drive the contention cases so the tests
 * exercise real cross-process exclusion rather than one event loop's ordering.
 *
 * Run: node --test test/runtime/lib/test-owner-lock.mjs (after npm run build)
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = join(HERE, "..", "..", "..", "dist");
const DIST_URL = pathToFileURL(DIST).href;
const THIS_HOST = hostname();

const {
  acquireOwnerLockSync,
  reclaimStaleLock,
  releaseOwnerLock,
  withOwnerLock,
} = await import(pathToFileURL(join(DIST, "lib", "utils", "owner-lock.js")).href);

const root = mkdtempSync(join(tmpdir(), "owner-lock-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForContendersDone(goPath, contenders, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const wonCount = contenders.filter((id) =>
      existsSync(`${goPath}.won.${id}`),
    ).length;
    const doneCount = contenders.filter((id) =>
      existsSync(`${goPath}.done.${id}`),
    ).length;
    if (wonCount >= 1 && doneCount >= contenders.length - 1) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `contender barrier timed out: won=${wonCount} done=${doneCount}/${contenders.length - 1}`,
      );
    }
    await sleep(10);
  }
}

function deadPid() {
  return spawnSync(process.execPath, ["-e", ""]).pid;
}

function record(overrides = {}) {
  const at = new Date().toISOString();
  return {
    token: "fixture-token",
    pid: process.pid,
    hostname: THIS_HOST,
    at,
    heartbeatAt: at,
    ...overrides,
  };
}

function writeChildScript(name, body) {
  const path = join(root, `${name}.mjs`);
  writeFileSync(path, body, "utf-8");
  return path;
}

const MUTATE_SCRIPT = writeChildScript(
  "mutate-registry",
  `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [distUrl, lockPath, dataPath, id, count, goPath] = process.argv.slice(2);
const { withOwnerLockSync } = await import(distUrl + "/lib/utils/owner-lock.js");
const readyPath = goPath + "." + id + ".ready";
writeFileSync(readyPath, "ready");
while (!existsSync(goPath)) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
}
for (let i = 0; i < Number(count); i++) {
  withOwnerLockSync(
    lockPath,
    () => {
      const rows = JSON.parse(readFileSync(dataPath, "utf-8"));
      rows.push(id + "-" + i);
      writeFileSync(dataPath, JSON.stringify(rows));
    },
    { timeoutMs: 15000, staleMs: 5000, pollMs: 5 },
  );
}
`,
);

const TRY_ACQUIRE_SCRIPT = writeChildScript(
  "try-acquire",
  `
import { pathToFileURL } from "node:url";
const [distUrl, lockPath, optionsJson] = process.argv.slice(2);
const { acquireOwnerLockSync } = await import(distUrl + "/lib/utils/owner-lock.js");
try {
  const lock = acquireOwnerLockSync(lockPath, JSON.parse(optionsJson));
  process.stdout.write(JSON.stringify({ token: lock.token }));
  process.exit(0);
} catch (err) {
  process.stderr.write(String(err && err.message ? err.message : err));
  process.exit(2);
}
`,
);

function runChild(scriptPath, args, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`child timed out after ${timeoutMs}ms: ${stderr}`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function waitForBarrier(readyPaths) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (readyPaths.every((path) => existsSync(path))) return;
    assert.ok(Date.now() < deadline, "a child never reached the barrier");
    await sleep(10);
  }
}

test("two processes acquire, mutate and release one registry 25 times each with no lost updates", async () => {
  const lockPath = join(root, "shared-registry.lock");
  const dataPath = join(root, "shared-registry.json");
  const goPath = join(root, "shared-registry.go");
  writeFileSync(dataPath, JSON.stringify([]));

  const specs = [
    { id: "alpha", count: 25 },
    { id: "beta", count: 25 },
  ];
  const running = specs.map((spec) =>
    runChild(MUTATE_SCRIPT, [DIST_URL, lockPath, dataPath, spec.id, String(spec.count), goPath]),
  );
  await waitForBarrier(specs.map((spec) => `${goPath}.${spec.id}.ready`));
  writeFileSync(goPath, "go\n");
  const results = await Promise.all(running);

  for (const result of results) {
    assert.equal(result.code, 0, `child failed: ${result.stderr}`);
  }
  const rows = JSON.parse(readFileSync(dataPath, "utf-8"));
  assert.equal(rows.length, 50, "every increment survived");
  for (const spec of specs) {
    for (let i = 0; i < spec.count; i++) {
      assert.ok(rows.includes(`${spec.id}-${i}`), `missing ${spec.id}-${i}`);
    }
  }
});

test("a non-owner release leaves the current owner's lock intact", () => {
  const lockPath = join(root, "owned.lock");
  const lock = acquireOwnerLockSync(lockPath, { timeoutMs: 500 });
  const written = JSON.parse(readFileSync(lockPath, "utf-8"));
  assert.equal(written.token, lock.token);
  assert.equal(written.pid, process.pid);
  assert.equal(written.hostname, THIS_HOST);
  assert.ok(Number.isFinite(Date.parse(written.at)), "at is a timestamp");
  assert.ok(Number.isFinite(Date.parse(written.heartbeatAt)), "heartbeatAt is a timestamp");

  assert.equal(releaseOwnerLock(lockPath, "not-the-owner"), false);
  assert.equal(existsSync(lockPath), true, "the owner's lock is still there");
  assert.deepEqual(JSON.parse(readFileSync(lockPath, "utf-8")), written);

  assert.equal(lock.release(), true);
  assert.equal(existsSync(lockPath), false);
});

test("a late release by a previous holder cannot delete the new holder's lock", () => {
  const lockPath = join(root, "late-release.lock");
  const first = acquireOwnerLockSync(lockPath, { timeoutMs: 500 });
  assert.equal(first.release(), true);

  const second = acquireOwnerLockSync(lockPath, { timeoutMs: 500 });
  assert.equal(releaseOwnerLock(lockPath, first.token), false);
  assert.equal(existsSync(lockPath), true);
  assert.equal(JSON.parse(readFileSync(lockPath, "utf-8")).token, second.token);

  assert.equal(second.release(), true);
  assert.equal(existsSync(lockPath), false);
});

test("reclaiming a stale lock restores a replacement that arrived after the stale read", () => {
  const lockPath = join(root, "reclaim-race.lock");
  writeFileSync(lockPath, JSON.stringify(record({ token: "fresh-token" })));

  // The caller read "stale-token" before another holder replaced the lock.
  assert.equal(reclaimStaleLock(lockPath, "stale-token"), false);
  assert.equal(existsSync(lockPath), true, "the replacement was not deleted");
  assert.equal(JSON.parse(readFileSync(lockPath, "utf-8")).token, "fresh-token");

  assert.equal(reclaimStaleLock(lockPath, "fresh-token"), true);
  assert.equal(existsSync(lockPath), false);

  writeFileSync(lockPath, "{ not a lock record");
  assert.equal(reclaimStaleLock(lockPath, null), true);
  assert.equal(existsSync(lockPath), false);
  assert.deepEqual(
    readdirSync(root).filter((name) => name.includes(".steal-")),
    [],
    "no steal temp files are left behind",
  );
});

test("a long-held lock keeps its heartbeat fresh past the ceiling and is not stolen", async () => {
  const lockPath = join(root, "heartbeat.lock");
  const options = {
    timeoutMs: 2000,
    pollMs: 10,
    staleMs: 120,
    ceilingMs: 360,
    heartbeatMs: 30,
  };
  let contender;
  await withOwnerLock(
    lockPath,
    async () => {
      const first = JSON.parse(readFileSync(lockPath, "utf-8"));
      const firstMtime = statSync(lockPath).mtimeMs;
      await sleep(200);
      // This contender's 250ms wait crosses the ceiling measured from acquire.
      contender = await runChild(TRY_ACQUIRE_SCRIPT, [
        DIST_URL,
        lockPath,
        JSON.stringify({ timeoutMs: 250, pollMs: 10, staleMs: 120, ceilingMs: 360 }),
      ]);
      const during = JSON.parse(readFileSync(lockPath, "utf-8"));
      assert.ok(
        Date.parse(during.heartbeatAt) > Date.parse(first.heartbeatAt),
        "heartbeatAt advanced while held",
      );
      assert.ok(statSync(lockPath).mtimeMs >= firstMtime, "lock mtime did not go backwards");
    },
    options,
  );

  assert.notEqual(
    contender.code,
    0,
    `the contender must time out, not steal an alive lock: ${contender.stdout}`,
  );
  assert.match(contender.stderr, /timed out/);
  assert.equal(existsSync(lockPath), false, "the holder released its own lock");
});

test("a dead holder's lock is stolen by exactly one contender", async () => {
  const lockPath = join(root, "dead-holder.lock");
  const old = new Date(Date.now() - 2_000).toISOString();
  writeFileSync(
    lockPath,
    JSON.stringify({
      token: "dead-holder-token",
      pid: deadPid(),
      hostname: THIS_HOST,
      at: old,
      heartbeatAt: old,
    }),
  );
  const goPath = join(root, "dead-holder.go");
  const contenders = ["c1", "c2", "c3", "c4", "c5"];
  const running = contenders.map((id) => {
    const script = writeChildScript(
      `contender-${id}`,
      `
import { existsSync, writeFileSync } from "node:fs";
const [distUrl, lockPath, optionsJson, id, goPath] = process.argv.slice(2);
const { acquireOwnerLockSync } = await import(distUrl + "/lib/utils/owner-lock.js");
writeFileSync(goPath + "." + id + ".ready", "ready");
while (!existsSync(goPath)) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
}
try {
  const lock = acquireOwnerLockSync(lockPath, JSON.parse(optionsJson));
  writeFileSync(goPath + ".won." + id, "won");
  process.stdout.write(JSON.stringify({ token: lock.token }));
  while (!existsSync(goPath + ".release")) {
    lock.heartbeat();
    await new Promise((r) => setTimeout(r, 20));
  }
  writeFileSync(goPath + ".done." + id, "done");
  process.exit(0);
} catch (err) {
  writeFileSync(goPath + ".done." + id, "done");
  process.stderr.write(String(err && err.message ? err.message : err));
  process.exit(2);
}
`,
    );
    return runChild(script, [
      DIST_URL,
      lockPath,
      JSON.stringify({ timeoutMs: 400, pollMs: 10, staleMs: 500, ceilingMs: 60_000 }),
      id,
      goPath,
    ]);
  });
  await waitForBarrier(contenders.map((id) => `${goPath}.${id}.ready`));
  writeFileSync(goPath, "go\n");
  await waitForContendersDone(goPath, contenders);
  writeFileSync(`${goPath}.release`, "go\n");
  const results = await Promise.all(running);

  const winners = results.filter((result) => result.code === 0);
  const losers = results.filter((result) => result.code === 2);
  assert.equal(winners.length, 1, `expected one winner: ${JSON.stringify(results)}`);
  assert.equal(losers.length, 4);
  const winnerToken = JSON.parse(winners[0].stdout).token;
  assert.equal(JSON.parse(readFileSync(lockPath, "utf-8")).token, winnerToken);
  assert.deepEqual(
    readdirSync(root).filter((name) => name.includes(".steal-")),
    [],
    "no steal temp files are left behind",
  );
});

test("eight contenders racing one dead lock produce exactly one winner and no sidecar leaks", async () => {
  const lockPath = join(root, "eight-dead.lock");
  const old = new Date(Date.now() - 2_000).toISOString();
  writeFileSync(
    lockPath,
    JSON.stringify({
      token: "eight-dead-token",
      pid: deadPid(),
      hostname: THIS_HOST,
      at: old,
      heartbeatAt: old,
    }),
  );
  const goPath = join(root, "eight-dead.go");
  const contenders = ["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8"];
  const running = contenders.map((id) => {
    const script = writeChildScript(
      `eight-contender-${id}`,
      `
import { existsSync, writeFileSync } from "node:fs";
const [distUrl, lockPath, optionsJson, id, goPath] = process.argv.slice(2);
const { acquireOwnerLockSync, acquireOwnerLock } = await import(distUrl + "/lib/utils/owner-lock.js");
writeFileSync(goPath + "." + id + ".ready", "ready");
while (!existsSync(goPath)) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
}
try {
  const options = JSON.parse(optionsJson);
  const lock = id === "c4" || id === "c8" ? await acquireOwnerLock(lockPath, options) : acquireOwnerLockSync(lockPath, options);
  writeFileSync(goPath + ".won." + id, "won");
  process.stdout.write(JSON.stringify({ token: lock.token }));
  while (!existsSync(goPath + ".release")) {
    lock.heartbeat();
    await new Promise((r) => setTimeout(r, 20));
  }
  writeFileSync(goPath + ".done." + id, "done");
  process.exit(0);
} catch (err) {
  writeFileSync(goPath + ".done." + id, "done");
  process.stderr.write(String(err && err.message ? err.message : err));
  process.exit(2);
}
`,
    );
    return runChild(script, [
      DIST_URL,
      lockPath,
      JSON.stringify({ timeoutMs: 400, pollMs: 10, staleMs: 500, ceilingMs: 60_000 }),
      id,
      goPath,
    ]);
  });
  await waitForBarrier(contenders.map((id) => `${goPath}.${id}.ready`));
  writeFileSync(goPath, "go\n");
  await waitForContendersDone(goPath, contenders);
  writeFileSync(`${goPath}.release`, "go\n");
  const results = await Promise.all(running);

  const winners = results.filter((result) => result.code === 0);
  const losers = results.filter((result) => result.code === 2);
  assert.equal(winners.length, 1, `expected one winner: ${JSON.stringify(results)}`);
  assert.equal(losers.length, 7);
  const winnerToken = JSON.parse(winners[0].stdout).token;
  assert.equal(JSON.parse(readFileSync(lockPath, "utf-8")).token, winnerToken);
  assert.deepEqual(
    readdirSync(root).filter((name) => name.startsWith("eight-dead.lock.")),
    [],
    "no lock temp files or guard directories are left behind",
  );
});

test("a fresh foreign lock is not stolen before the ceiling and is recovered past it", () => {
  const lockPath = join(root, "foreign.lock");
  const old = new Date(Date.now() - 1_000).toISOString();
  writeFileSync(
    lockPath,
    JSON.stringify({
      token: "foreign-token",
      pid: 1,
      hostname: "another-host.invalid",
      at: old,
      heartbeatAt: old,
    }),
  );

  assert.throws(
    () =>
      acquireOwnerLockSync(lockPath, {
        timeoutMs: 80,
        pollMs: 10,
        staleMs: 50,
        ceilingMs: 10_000,
      }),
    /timed out/,
  );
  assert.equal(JSON.parse(readFileSync(lockPath, "utf-8")).token, "foreign-token");

  const lock = acquireOwnerLockSync(lockPath, {
    timeoutMs: 500,
    pollMs: 10,
    staleMs: 50,
    ceilingMs: 500,
  });
  assert.notEqual(lock.token, "foreign-token");
  assert.equal(lock.release(), true);
});

test("an unreadable stale lock is recovered after the stale threshold", () => {
  const lockPath = join(root, "corrupt.lock");
  writeFileSync(lockPath, "not json");
  const old = new Date(Date.now() - 5_000);
  utimesSync(lockPath, old, old);

  const lock = acquireOwnerLockSync(lockPath, {
    timeoutMs: 500,
    pollMs: 10,
    staleMs: 100,
  });
  assert.equal(JSON.parse(readFileSync(lockPath, "utf-8")).token, lock.token);
  assert.equal(lock.release(), true);
});

test("a timeout names the holder without exposing its token", () => {
  const lockPath = join(root, "timeout-identity.lock");
  writeFileSync(
    lockPath,
    JSON.stringify(record({ token: "do-not-print-this-token", pid: process.pid })),
  );
  let error;
  try {
    acquireOwnerLockSync(lockPath, { timeoutMs: 60, pollMs: 10, staleMs: 5_000 });
  } catch (err) {
    error = err;
  }
  assert.ok(error instanceof Error, "expected a timeout error");
  assert.match(error.message, new RegExp(`pid ${process.pid}`));
  assert.ok(error.message.includes(THIS_HOST), "names the holder host");
  assert.ok(!error.message.includes("do-not-print-this-token"), "never prints the token");
});
