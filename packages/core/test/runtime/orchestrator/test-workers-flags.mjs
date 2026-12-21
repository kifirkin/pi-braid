/**
 * workers.mjs flags: each flag is planted beside an unplanted healthy row, and
 * the healthy row is asserted first so a passing case cannot pass by firing on
 * everything. UNVERIFIABLE is also checked against the summary: a row with no
 * session path is printed but is never counted live.
 *
 * HOME is a temp dir and the repo is a temp dir, so the owner's registry is
 * never read or written and git resolution cannot leak into an assertion.
 *
 * Run: node test/runtime/orchestrator/test-workers-flags.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..", "..", "..");
const SCRIPT = join(ROOT, "scripts", "workers.mjs");

function sanitize(p) {
  return resolve(p).replace(/[/.]/g, "-").replace(/^-/, "");
}

function sessionFile(dir, name, lines) {
  const p = join(dir, name);
  writeFileSync(p, Array.from({ length: lines }, () => '{"type":"message"}').join("\n") + "\n");
  return p;
}

function row(overrides) {
  return {
    workerId: "w-healthy",
    spec: "impl",
    status: "working",
    cwd: null,
    workerSession: null,
    outputFile: null,
    branch: null,
    files: [],
    ...overrides,
  };
}

function withBench(rows, args, fn) {
  const home = mkdtempSync(join(tmpdir(), "workers-flags-home-"));
  const repo = mkdtempSync(join(tmpdir(), "workers-flags-repo-"));
  try {
    const registryDir = join(home, ".pi", "agent", "braid", "projects", sanitize(repo));
    mkdirSync(registryDir, { recursive: true });
    const resolvedRows = rows.map((r) => (typeof r === "function" ? r(repo) : r));
    writeFileSync(
      join(registryDir, "workers.json"),
      JSON.stringify({ version: 1, workers: Object.fromEntries(resolvedRows.map((r) => [r.workerId, r])) }),
    );
    const result = spawnSync(process.execPath, [SCRIPT, "--repo", repo, ...args], {
      env: { ...process.env, HOME: home },
      encoding: "utf8",
    });
    return fn({ result, repo, home });
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
}

function flagsOf(result, id) {
  assert.equal(result.status, 0, `workers.mjs exited ${result.status}: ${result.stderr}`);
  const parsed = JSON.parse(result.stdout);
  const found = parsed.workers.find((w) => w.id === id);
  assert.ok(found, `${id} must be present in the listing: ${JSON.stringify(parsed.workers)}`);
  return { parsed, flags: found.flags };
}

test("healthy row prints no flag", () => {
  withBench(
    [
      (repo) =>
        row({
          workerId: "w-healthy",
          cwd: repo,
          workerSession: sessionFile(repo, "healthy.jsonl", 5),
        }),
    ],
    ["--json"],
    ({ result }) => {
      const { flags, parsed } = flagsOf(result, "w-healthy");
      assert.deepEqual(flags, [], `healthy row carried flags: ${JSON.stringify(flags)}`);
      assert.deepEqual(parsed.summary, { live: 1, unverifiable: 0, shown: 1, registered: 1 });
    },
  );
});

test("NOT-FIRED: staged prompt has fewer than three session events", () => {
  withBench(
    [
      (repo) =>
        row({
          workerId: "w-healthy",
          cwd: repo,
          workerSession: sessionFile(repo, "healthy.jsonl", 5),
        }),
      (repo) =>
        row({
          workerId: "w-staged",
          cwd: repo,
          workerSession: sessionFile(repo, "staged.jsonl", 2),
        }),
    ],
    ["--json"],
    ({ result }) => {
      const healthy = flagsOf(result, "w-healthy").flags;
      assert.ok(!healthy.includes("NOT-FIRED"), `unplanted row was flagged: ${JSON.stringify(healthy)}`);
      const staged = flagsOf(result, "w-staged").flags;
      assert.ok(staged.includes("NOT-FIRED"), `staged row flags: ${JSON.stringify(staged)}`);
    },
  );
});

test("STALE>Nm: a live row whose session has not moved for N minutes", () => {
  withBench(
    [
      (repo) =>
        row({
          workerId: "w-healthy",
          cwd: repo,
          workerSession: sessionFile(repo, "healthy.jsonl", 5),
        }),
      (repo) => {
        const p = sessionFile(repo, "stale.jsonl", 5);
        const old = new Date(Date.now() - 60 * 60 * 1000);
        utimesSync(p, old, old);
        return row({ workerId: "w-stale", cwd: repo, workerSession: p });
      },
    ],
    ["--json", "--stale", "15"],
    ({ result }) => {
      const healthy = flagsOf(result, "w-healthy").flags;
      assert.ok(!healthy.includes("STALE>15m"), `unplanted row was flagged: ${JSON.stringify(healthy)}`);
      const stale = flagsOf(result, "w-stale").flags;
      assert.ok(stale.includes("STALE>15m"), `stale row flags: ${JSON.stringify(stale)}`);
    },
  );
});

test("REPORT-READY: a live row whose deliverable is on disk", () => {
  withBench(
    [
      (repo) =>
        row({
          workerId: "w-healthy",
          cwd: repo,
          workerSession: sessionFile(repo, "healthy.jsonl", 5),
        }),
      (repo) => {
        const report = join(repo, "report.md");
        writeFileSync(report, "# report\n");
        return row({
          workerId: "w-ready",
          cwd: repo,
          workerSession: sessionFile(repo, "ready.jsonl", 5),
          outputFile: report,
        });
      },
    ],
    ["--json"],
    ({ result }) => {
      const healthy = flagsOf(result, "w-healthy").flags;
      assert.ok(!healthy.includes("REPORT-READY"), `unplanted row was flagged: ${JSON.stringify(healthy)}`);
      const ready = flagsOf(result, "w-ready").flags;
      assert.ok(ready.includes("REPORT-READY"), `ready row flags: ${JSON.stringify(ready)}`);
    },
  );
});

test("FALSE-DONE: a closed row whose deliverable does not exist", () => {
  withBench(
    [
      (repo) =>
        row({
          workerId: "w-healthy",
          cwd: repo,
          workerSession: sessionFile(repo, "healthy.jsonl", 5),
        }),
      (repo) =>
        row({
          workerId: "w-false-done",
          status: "completed",
          cwd: repo,
          workerSession: sessionFile(repo, "closed.jsonl", 5),
          outputFile: join(repo, "never-written.md"),
        }),
    ],
    ["--json", "--all"],
    ({ result }) => {
      const healthy = flagsOf(result, "w-healthy").flags;
      assert.ok(!healthy.includes("FALSE-DONE"), `unplanted row was flagged: ${JSON.stringify(healthy)}`);
      const falseDone = flagsOf(result, "w-false-done").flags;
      assert.ok(falseDone.includes("FALSE-DONE"), `closed row flags: ${JSON.stringify(falseDone)}`);
    },
  );
});

test("UNVERIFIABLE: a row with no session path recorded is printed, not counted live", () => {
  withBench(
    [
      (repo) =>
        row({
          workerId: "w-healthy",
          cwd: repo,
          workerSession: sessionFile(repo, "healthy.jsonl", 5),
        }),
      row({ workerId: "w-no-session", status: "admitted" }),
    ],
    ["--json"],
    ({ result }) => {
      assert.equal(result.status, 0, `workers.mjs exited ${result.status}: ${result.stderr}`);
      const parsed = JSON.parse(result.stdout);
      const healthy = parsed.workers.find((w) => w.id === "w-healthy").flags;
      assert.ok(!healthy.includes("UNVERIFIABLE"), `unplanted row was flagged: ${JSON.stringify(healthy)}`);
      const noSession = parsed.workers.find((w) => w.id === "w-no-session");
      assert.ok(noSession, "the row with no session path must not be skipped");
      assert.ok(noSession.flags.includes("UNVERIFIABLE"), `flags: ${JSON.stringify(noSession.flags)}`);
      assert.deepEqual(parsed.summary, { live: 1, unverifiable: 1, shown: 2, registered: 2 });
    },
  );
});

test("UNVERIFIABLE: a closed row with no session path is listed without --all", () => {
  withBench(
    [row({ workerId: "w-closed-no-session", status: "completed" })],
    [],
    ({ result }) => {
      assert.equal(result.status, 0, `workers.mjs exited ${result.status}: ${result.stderr}`);
      assert.match(result.stdout, /w-closed-no-session/);
      assert.match(result.stdout, /UNVERIFIABLE/);
    },
  );
});

test("NO-SESSION: a recorded path whose file is missing", () => {
  withBench(
    [
      (repo) =>
        row({
          workerId: "w-healthy",
          cwd: repo,
          workerSession: sessionFile(repo, "healthy.jsonl", 5),
        }),
      (repo) =>
        row({
          workerId: "w-missing-file",
          cwd: repo,
          workerSession: join(repo, "absent.jsonl"),
        }),
    ],
    ["--json"],
    ({ result }) => {
      const healthy = flagsOf(result, "w-healthy").flags;
      assert.ok(!healthy.includes("NO-SESSION"), `unplanted row was flagged: ${JSON.stringify(healthy)}`);
      const missing = flagsOf(result, "w-missing-file").flags;
      assert.ok(missing.includes("NO-SESSION"), `missing-file row flags: ${JSON.stringify(missing)}`);
    },
  );
});

test("the script ships next to the orchestrator scripts", () => {
  assert.ok(existsSync(SCRIPT), `workers.mjs not found at ${SCRIPT}`);
});
