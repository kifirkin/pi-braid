/**
 * check-worker verdict computation and effect-evidence cases.
 * Exports a registration factory and asserts nothing on its own.
 */

import { strict as assert } from "node:assert";
import { execSync } from "node:child_process";
import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const {
  readWorkers,
  registerWorker,
  updateWorker,
  closeWorker,
  recordWorkerMerge,
  checkWorker,
  workerEffectEvidence,
  workerEffectEvidenceForEntry,
} = await import("../../../../dist/lib/orchestrator/workers.js");
import {
  freshProject,
  makeRepo,
  gitIn,
  writeSession,
  assistantTurn,
  resultBlock,
  pinMtime,
} from "./helpers.mjs";

export function registerVerdictTests({ test }) {
  // ── Verdict computation ─────────────────────────────────────────────────���───

  test("checkWorker: live done with a missing output file is false-done, never completed", () => {
    const project = freshProject();
    registerWorker(
      { workerId: "v1", spec: "research", cwd: project, outputFile: join(project, "missing.md") },
      project,
    );

    const verdict = checkWorker("v1", { liveStatus: "done", cwd: project });
    assert.equal(verdict.status, "false-done");
    assert.equal(verdict.outputExists, false);
    assert.equal(verdict.outputAgeSec, null);
    assert.equal(verdict.schemaValid, false);
    assert.match(verdict.reason, /output file missing/);
  });

  test("checkWorker: live done with output + schema completes a research worker", () => {
    const project = freshProject();
    const out = join(project, "report.md");
    writeFileSync(out, "result", "utf-8");
    const session = writeSession(project, [assistantTurn(resultBlock())]);
    registerWorker({ workerId: "v2", spec: "research", cwd: project, outputFile: out }, project);
    updateWorker("v2", { workerSession: session, status: "working" }, project);

    const verdict = checkWorker("v2", { liveStatus: "done", cwd: project });
    assert.equal(verdict.status, "completed");
    assert.equal(verdict.schemaValid, true);
    assert.equal(verdict.outputExists, true);
    assert.ok(typeof verdict.outputAgeSec === "number" && verdict.outputAgeSec >= 0);
    assert.equal(verdict.branchAhead, null, "no git cwd — branch count unavailable");
    assert.equal(verdict.gateSummary, "no gates recorded");
    assert.match(verdict.reason, /output \+ schema verified/);
  });

  test("checkWorker: a live working status outranks present evidence", () => {
    const project = freshProject();
    const out = join(project, "report.md");
    writeFileSync(out, "result", "utf-8");
    const session = writeSession(project, [assistantTurn(resultBlock())]);
    registerWorker({ workerId: "v3", spec: "research", cwd: project, outputFile: out }, project);
    updateWorker("v3", { workerSession: session }, project);

    const verdict = checkWorker("v3", { liveStatus: "working", cwd: project });
    assert.equal(verdict.status, "working");
    assert.match(verdict.reason, /live status working/);
  });

  test("checkWorker: live blocked maps to stalled", () => {
    const project = freshProject();
    registerWorker({ workerId: "v3b", spec: "research", cwd: project }, project);
    const verdict = checkWorker("v3b", { liveStatus: "blocked", cwd: project });
    assert.equal(verdict.status, "stalled");
    assert.match(verdict.reason, /live status blocked/);
  });

  test("checkWorker: a frozen session with no output stalls without a live status", () => {
    const project = freshProject();
    const session = writeSession(project, [assistantTurn("working")]);
    registerWorker(
      { workerId: "v4", spec: "research", cwd: project, outputFile: join(project, "missing.md") },
      project,
    );
    updateWorker("v4", { workerSession: session, status: "working" }, project);
    const threeHoursAgo = Date.now() / 1000 - 3 * 60 * 60;
    utimesSync(session, threeHoursAgo, threeHoursAgo);

    const verdict = checkWorker("v4", { cwd: project });
    assert.equal(verdict.status, "stalled");
    assert.match(verdict.reason, /frozen/);
    assert.ok(verdict.sessionGrowthAgeSec > 600);
  });

  test("checkWorker: a closed entry reports closed with its gate summary", () => {
    const project = freshProject();
    registerWorker({ workerId: "v5", spec: "research", cwd: project }, project);
    closeWorker(
      "v5",
      "completed",
      [
        { cmd: "npm test", exit: 1 },
        { cmd: "npm run build", exit: 0 },
      ],
      project,
    );

    const verdict = checkWorker("v5", { cwd: project });
    assert.equal(verdict.status, "closed");
    assert.match(verdict.reason, /outcome completed/);
    assert.equal(verdict.gateSummary, "1/2 passed; failing: npm test");
  });

  test("checkWorker: a registry-marked error reports error", () => {
    const project = freshProject();
    registerWorker({ workerId: "v6", spec: "research", cwd: project }, project);
    updateWorker("v6", { status: "error" }, project);
    const verdict = checkWorker("v6", { cwd: project });
    assert.equal(verdict.status, "error");
    assert.match(verdict.reason, /registry marked error/);
  });

  test("checkWorker: impl without a branch commit is false-done", () => {
    const project = freshProject();
    const out = join(project, "out.md");
    writeFileSync(out, "result", "utf-8");
    const session = writeSession(project, [
      assistantTurn(resultBlock({ spec: "impl", output_file: out })),
    ]);
    registerWorker(
      { workerId: "v7", spec: "impl", cwd: project, outputFile: out, branch: "worker/v7/impl" },
      project,
    );
    updateWorker("v7", { workerSession: session }, project);

    const verdict = checkWorker("v7", { liveStatus: "done", cwd: project });
    assert.equal(verdict.status, "false-done");
    assert.match(verdict.reason, /no commit on worker branch/);
  });

  test("checkWorker: impl completes once the worker branch carries a commit", () => {
    const repo = freshProject();
    execSync("git init -q", { cwd: repo });
    execSync("git config user.email test@test.local", { cwd: repo });
    execSync("git config user.name test", { cwd: repo });
    writeFileSync(join(repo, "f.txt"), "x", "utf-8");
    execSync("git add -A && git commit -qm init", { cwd: repo });
    const base = execSync("git symbolic-ref --short HEAD", { cwd: repo, encoding: "utf-8" }).trim();
    execSync("git checkout -qb worker/v8/impl", { cwd: repo });
    writeFileSync(join(repo, "f.txt"), "xy", "utf-8");
    execSync("git commit -qam impl", { cwd: repo });
    execSync(`git checkout -q ${base}`, { cwd: repo });

    const out = join(repo, "out.md");
    writeFileSync(out, "result", "utf-8");
    const session = writeSession(repo, [
      assistantTurn(resultBlock({ spec: "impl", output_file: out })),
    ]);
    registerWorker(
      { workerId: "v8", spec: "impl", cwd: repo, outputFile: out, branch: "worker/v8/impl" },
      repo,
    );
    updateWorker("v8", { workerSession: session }, repo);

    const verdict = checkWorker("v8", { liveStatus: "done", cwd: repo });
    assert.equal(verdict.status, "completed");
    assert.equal(verdict.branchAhead, 1);
  });

  test("checkWorker returns null for an unknown worker", () => {
    assert.equal(checkWorker("ghost", { cwd: freshProject() }), null);
  });

  // ── Effect evidence ─────────────────────────────────────────────────────

  test("effect evidence: a passing gate is evidence, so a completed close is not flagged", () => {
    const project = freshProject();
    registerWorker({ workerId: "e1", spec: "research", cwd: project }, project);
    closeWorker("e1", "completed", [{ cmd: "npm test", exit: 0 }], project);

    const verdict = checkWorker("e1", { cwd: project });
    assert.equal(verdict.status, "closed");
    assert.deepEqual(verdict.effectEvidence, {
      outputWritten: false,
      branchAdvanced: false,
      gatePassed: true,
      none: false,
    });
  });

  test("effect evidence: a deliverable written during the run is evidence on its own", () => {
    const project = freshProject();
    const out = join(project, "report.md");
    const registered = registerWorker(
      { workerId: "e2", spec: "research", cwd: project, outputFile: out },
      project,
    );
    writeFileSync(out, "written during the run", "utf-8");
    pinMtime(out, registered.entry.spawnedAt, 60_000);
    closeWorker("e2", "completed", [{ cmd: "npm test", exit: 1 }], project);

    const verdict = checkWorker("e2", { cwd: project });
    assert.equal(verdict.effectEvidence.outputWritten, true);
    assert.equal(verdict.effectEvidence.gatePassed, false, "the failing gate is no evidence");
    assert.equal(verdict.effectEvidence.branchAdvanced, false);
    assert.equal(verdict.effectEvidence.none, false, "the fresh output alone is evidence");
  });

  test("effect evidence: a branch ahead of its base is evidence on its own", () => {
    const repo = makeRepo();
    gitIn(repo, "checkout", "-q", "-b", "worker/e3/impl");
    writeFileSync(join(repo, "work.txt"), "worker work\n", "utf-8");
    gitIn(repo, "add", "-A");
    gitIn(repo, "commit", "-q", "-m", "worker work");
    gitIn(repo, "checkout", "-q", "main");

    registerWorker(
      { workerId: "e3", spec: "impl", cwd: repo, branch: "worker/e3/impl" },
      repo,
    );
    closeWorker("e3", "completed", [{ cmd: "npm test", exit: 1 }], repo);

    const verdict = checkWorker("e3", { cwd: repo });
    assert.equal(verdict.branchAhead, 1);
    assert.equal(verdict.effectEvidence.branchAdvanced, true);
    assert.equal(verdict.effectEvidence.gatePassed, false);
    assert.equal(verdict.effectEvidence.none, false, "the branch commit alone is evidence");
  });

  test("effect evidence: a recorded merge sha is evidence even when the branch is gone", () => {
    const project = freshProject();
    registerWorker({ workerId: "e4", spec: "impl", cwd: project }, project);
    closeWorker("e4", "completed", [{ cmd: "npm test", exit: 1 }], project);
    recordWorkerMerge("e4", { mergeSha: "a1b2c3d4e5f6", cwd: project });

    const verdict = checkWorker("e4", { cwd: project });
    assert.equal(verdict.effectEvidence.branchAdvanced, true, "the merge sha stands in for the branch");
    assert.equal(verdict.effectEvidence.none, false);
  });

  test("effect evidence: a completed close with none of the three kinds is flagged", () => {
    const project = freshProject();
    registerWorker({ workerId: "e5", spec: "research", cwd: project }, project);
    closeWorker("e5", "completed", [{ cmd: "npm test", exit: 1 }], project);

    const verdict = checkWorker("e5", { cwd: project });
    assert.deepEqual(verdict.effectEvidence, {
      outputWritten: false,
      branchAdvanced: false,
      gatePassed: false,
      none: true,
    });
    assert.equal(verdict.status, "closed", "the flag changes no verdict field but its own");
    assert.match(verdict.reason, /outcome completed/, "the reason is unchanged");
  });

  test("effect evidence: an output file that predates the run is not evidence", () => {
    const project = freshProject();
    const out = join(project, "stale.md");
    const registered = registerWorker(
      { workerId: "e6", spec: "research", cwd: project, outputFile: out },
      project,
    );
    writeFileSync(out, "written before the worker existed", "utf-8");
    pinMtime(out, registered.entry.spawnedAt, -60_000);
    closeWorker("e6", "completed", [{ cmd: "npm test", exit: 1 }], project);

    const verdict = checkWorker("e6", { cwd: project });
    assert.equal(verdict.outputExists, true, "the raw field still reports the file");
    assert.equal(
      verdict.effectEvidence.outputWritten,
      false,
      "but it was not written during the run",
    );
    assert.equal(verdict.effectEvidence.none, true, "the flag fires on a stale deliverable");
  });

  test("workerEffectEvidence: the kinds are judged independently, absent facts are no evidence", () => {
    const spawnedAt = new Date(1_000_000).toISOString();
    const bare = { spawnedAt, mergeSha: null, gates: [] };

    assert.equal(
      workerEffectEvidence(bare, { outputMtimeMs: null, branchAhead: 0 }).none,
      true,
      "a branch ahead by 0 is not an advance",
    );
    assert.equal(
      workerEffectEvidence({ ...bare, mergeSha: "abc123" }, {
        outputMtimeMs: null,
        branchAhead: 0,
      }).branchAdvanced,
      true,
      "a merge sha is evidence even at branchAhead 0",
    );
    assert.equal(
      workerEffectEvidence(
        { ...bare, gates: [{ cmd: "a", exit: 1, at: "" }, { cmd: "b", exit: 0, at: "" }] },
        { outputMtimeMs: null, branchAhead: null },
      ).gatePassed,
      true,
      "a passing gate among failures counts",
    );
    assert.equal(
      workerEffectEvidence(bare, { outputMtimeMs: 1_000_000, branchAhead: null }).outputWritten,
      true,
      "an mtime exactly at spawn time counts",
    );
    assert.equal(
      workerEffectEvidence({ ...bare, spawnedAt: "not-a-date" }, {
        outputMtimeMs: 9e15,
        branchAhead: null,
      }).outputWritten,
      false,
      "an unparsable spawnedAt makes any mtime unevidenceable",
    );
  });

  test("workerEffectEvidenceForEntry gathers the facts itself (stat + git)", () => {
    const repo = makeRepo();
    gitIn(repo, "checkout", "-q", "-b", "worker/e7/impl");
    writeFileSync(join(repo, "work.txt"), "worker work\n", "utf-8");
    gitIn(repo, "add", "-A");
    gitIn(repo, "commit", "-q", "-m", "worker work");
    gitIn(repo, "checkout", "-q", "main");

    const out = join(repo, "out.md");
    const registered = registerWorker(
      { workerId: "e7", spec: "impl", cwd: repo, branch: "worker/e7/impl", outputFile: out },
      repo,
    );
    writeFileSync(out, "written during the run", "utf-8");
    pinMtime(out, registered.entry.spawnedAt, 60_000);

    const evidence = workerEffectEvidenceForEntry(readWorkers(repo).workers.e7, { cwd: repo });
    assert.deepEqual(evidence, {
      outputWritten: true,
      branchAdvanced: true,
      gatePassed: false,
      none: false,
    });

    const withoutCwd = workerEffectEvidenceForEntry(readWorkers(repo).workers.e7, {});
    assert.equal(
      withoutCwd.branchAdvanced,
      false,
      "an uncountable branch is absent fact, not invented evidence",
    );
    assert.equal(withoutCwd.outputWritten, true, "the stat needs no cwd");
  });
}
