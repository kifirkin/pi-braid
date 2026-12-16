/**
 * Worker-registry CRUD cases: path resolution, admission, updates and closure.
 * Exports a registration factory and asserts nothing on its own.
 */

import { strict as assert } from "node:assert";
import { dirname, join } from "node:path";

const { BRAID_DIR, getLockFilePath, getWorkersFilePath } =
  await import("../../../../dist/lib/config/braid-paths.js");
const {
  WORKER_REGISTRY_VERSION,
  readWorkers,
  registerWorker,
  updateWorker,
  closeWorker,
} = await import("../../../../dist/lib/orchestrator/workers.js");
import { freshProject } from "./helpers.mjs";

export function registerCoreTests({ test }) {
  // ── Path resolution ─────────────────────────────────────────────────────────

  test("getWorkersFilePath sits beside locks.json in the per-project dir", () => {
    const project = freshProject();
    const workers = getWorkersFilePath(project);
    const locks = getLockFilePath(project);
    assert.equal(dirname(workers), dirname(locks), "same per-project directory");
    assert.equal(workers, join(dirname(locks), "workers.json"));
    assert.ok(
      workers.startsWith(join(BRAID_DIR, "projects")),
      `expected a per-project path under ${BRAID_DIR}/projects, got ${workers}`,
    );
  });

  // ── Admission ───────────────────────────────────────────────────────────────

  test("registerWorker admits a full handle and persists it", () => {
    const project = freshProject();
    const result = registerWorker(
      {
        workerId: "w1",
        spec: "research",
        cwd: project,
        files: [join(project, "a.ts")],
        branch: "worker/w1/research",
        outputFile: join(project, "report.md"),
      },
      project,
    );

    assert.equal(result.ok, true);
    const entry = result.entry;
    assert.equal(entry.workerId, "w1");
    assert.equal(entry.spec, "research");
    assert.equal(entry.status, "admitted");
    assert.equal(entry.cwd, project);
    assert.equal(entry.pane, null);
    assert.equal(entry.workspace, null);
    assert.equal(entry.workerSession, null);
    assert.equal(entry.outputFile, join(project, "report.md"));
    assert.equal(entry.branch, "worker/w1/research");
    assert.deepEqual(entry.files, [join(project, "a.ts")]);
    assert.equal(entry.resultAt, null);
    assert.equal(entry.closedAt, null);
    assert.deepEqual(entry.gates, []);
    assert.ok(!Number.isNaN(Date.parse(entry.spawnedAt)), "spawnedAt is an ISO timestamp");
    assert.equal(entry.lastSeenAt, entry.spawnedAt);

    const persisted = readWorkers(project);
    assert.equal(persisted.version, WORKER_REGISTRY_VERSION);
    assert.deepEqual(persisted.workers.w1, entry, "handle round-trips through disk");
  });

  test("registerWorker reuses a live entry for the same request and refuses another", () => {
    const project = freshProject();
    const first = registerWorker({ workerId: "w2", spec: "impl", cwd: project }, project);
    assert.equal(first.ok, true);
    assert.equal(
      first.entry.requestId,
      "w2:1",
      "admission records the derived (workerId, step) key",
    );
    assert.equal(first.entry.checkpoint, null);

    // The retry a restarted caller makes carries the same request, so it gets
    // back the entry that request already admitted instead of a second one.
    const retry = registerWorker({ workerId: "w2", spec: "impl", cwd: project }, project);
    assert.equal(retry.ok, true);
    assert.equal(retry.reused, true);
    assert.equal(retry.entry.spawnedAt, first.entry.spawnedAt, "first handle kept");
    assert.equal(Object.keys(readWorkers(project).workers).length, 1, "no duplicate row");

    // A different request id, or the same request describing different work, is
    // refused loudly rather than admitted beside the live entry.
    const other = registerWorker(
      { workerId: "w2", spec: "impl", cwd: project, requestId: "w2:2" },
      project,
    );
    assert.equal(other.ok, false);
    assert.match(other.reason, /live/);
    assert.match(other.reason, /w2:2 is a different request/);

    const changed = registerWorker({ workerId: "w2", spec: "research", cwd: project }, project);
    assert.equal(changed.ok, false);
    assert.match(changed.reason, /describes different work/);

    const persisted = readWorkers(project);
    assert.equal(Object.keys(persisted.workers).length, 1, "a refusal writes nothing");
    assert.equal(persisted.workers.w2.spawnedAt, first.entry.spawnedAt, "first handle kept");
  });

  test("registerWorker validates required fields", () => {
    const project = freshProject();
    assert.throws(() => registerWorker({ workerId: "", spec: "impl", cwd: project }, project));
    assert.throws(() => registerWorker({ workerId: "w3", spec: "", cwd: project }, project));
    assert.throws(() => registerWorker({ workerId: "w3", spec: "impl", cwd: "" }, project));
  });

  // ── Updates ──────────────────���──────────────────────────────────────────────

  test("updateWorker merges handle fields and refreshes lastSeenAt", () => {
    const project = freshProject();
    const registered = registerWorker({ workerId: "w4", spec: "impl", cwd: project }, project);

    const updated = updateWorker(
      "w4",
      {
        pane: "pane-7",
        workspace: "ws-2",
        workerSession: join(project, "session.jsonl"),
        outputFile: join(project, "out.md"),
        status: "working",
      },
      project,
    );

    assert.ok(updated, "entry found");
    assert.equal(updated.pane, "pane-7");
    assert.equal(updated.workspace, "ws-2");
    assert.equal(updated.workerSession, join(project, "session.jsonl"));
    assert.equal(updated.outputFile, join(project, "out.md"));
    assert.equal(updated.status, "working");
    assert.equal(
      updated.spawnedAt,
      registered.entry.spawnedAt,
      "spawnedAt is immutable across updates",
    );
    assert.ok(updated.lastSeenAt >= updated.spawnedAt);
    assert.deepEqual(readWorkers(project).workers.w4, updated);
  });

  test("updateWorker returns null for an unknown worker", () => {
    const project = freshProject();
    assert.equal(updateWorker("nope", { status: "working" }, project), null);
  });

  test("updateWorker rejects an unknown status", () => {
    const project = freshProject();
    registerWorker({ workerId: "w5", spec: "impl", cwd: project }, project);
    assert.throws(() => updateWorker("w5", { status: "done-ish" }, project), /Unknown worker status/);
  });

  // ── Closure ─────────────────────────────────────────────────────────────────

  test("closeWorker stamps outcome, closedAt, and gate evidence", () => {
    const project = freshProject();
    registerWorker({ workerId: "w6", spec: "impl", cwd: project }, project);

    const closed = closeWorker(
      "w6",
      "completed",
      [
        { cmd: "npm run typecheck", exit: 0 },
        { cmd: "npm test", exit: 0 },
      ],
      project,
    );

    assert.ok(closed, "entry found");
    assert.equal(closed.status, "completed");
    assert.ok(closed.closedAt, "closedAt stamped");
    assert.ok(closed.resultAt, "resultAt stamped on completion");
    assert.equal(closed.gates.length, 2);
    assert.equal(closed.gates[0].cmd, "npm run typecheck");
    assert.equal(closed.gates[1].exit, 0);
    assert.ok(closed.gates.every((gate) => !Number.isNaN(Date.parse(gate.at))));
    assert.deepEqual(readWorkers(project).workers.w6, closed);
  });

  test("closeWorker stores a row's declared expectation and it survives the read", () => {
    const project = freshProject();
    registerWorker({ workerId: "w16", spec: "impl", cwd: project }, project);

    const closed = closeWorker(
      "w16",
      "completed",
      [
        { cmd: "npm run typecheck", exit: 0 },
        { cmd: "false", exit: 1, expect: "fail" },
        { cmd: "npm run build", exit: 0, expect: "pass" },
      ],
      project,
    );

    assert.equal(closed.gates[1].expect, "fail", "a planted falsifier keeps its declaration");
    assert.equal(closed.gates[1].exit, 1, "and the code it produced");
    assert.equal("expect" in closed.gates[0], false, "a row that declared nothing carries no field");
    assert.equal(closed.gates[2].expect, "pass", "an explicit pass is stored verbatim, not dropped");

    const reread = readWorkers(project).workers.w16;
    assert.deepEqual(reread, closed, "the write/read round trip keeps every row as it was closed");
    assert.equal(reread.gates[1].expect, "fail", "the field survives the round trip");
    assert.equal(reread.gates[1].exit, 1);
    assert.equal("stamp" in reread.gates[1], false, "an absent stamp stays absent beside the new field");
  });

  test("closeWorker refuses an unreadable expectation without writing", () => {
    const project = freshProject();
    registerWorker({ workerId: "w17", spec: "impl", cwd: project }, project);
    const before = readWorkers(project).workers.w17;

    for (const expect of ["maybe", "FAIL", 1, true, null]) {
      assert.throws(
        () => closeWorker("w17", "completed", [{ cmd: "false", exit: 1, expect }], project),
        /gates\[0\]\.expect must be "pass" or "fail"/,
        `an unreadable expectation must be refused: ${JSON.stringify(expect)}`,
      );
    }
    assert.deepEqual(readWorkers(project).workers.w17, before, "a shape refusal leaves the row untouched");
  });

  test("closeWorker does not overwrite a prior closure", () => {
    const project = freshProject();
    registerWorker({ workerId: "w7", spec: "impl", cwd: project }, project);
    const first = closeWorker("w7", "error", [{ cmd: "npm test", exit: 1 }], project);

    const second = closeWorker("w7", "completed", [], project);
    assert.equal(second.status, "error", "first close wins");
    assert.equal(second.closedAt, first.closedAt);
    assert.equal(second.gates.length, 1, "late gates are not appended to a closed entry");
  });

  test("closeWorker refuses a completed close with no gate evidence", () => {
    const project = freshProject();
    registerWorker({ workerId: "w13", spec: "impl", cwd: project }, project);
    const before = readWorkers(project).workers.w13;

    assert.throws(
      () => closeWorker("w13", "completed", [], project),
      /completed close requires non-empty gate evidence/,
    );
    assert.throws(
      () => closeWorker("w13", "completed", undefined, project),
      /completed close requires non-empty gate evidence/,
      "the requirement holds for a missing gates argument too",
    );
    assert.throws(
      // The lib type says array; a JS caller can still pass anything.
      () => closeWorker("w13", "completed", "npm test", project),
      /gates must be an array/,
    );
    assert.deepEqual(
      readWorkers(project).workers.w13,
      before,
      "a refused close leaves the row untouched (status, gates, closedAt)",
    );
  });

  test("closeWorker refuses malformed gate entries without writing", () => {
    const project = freshProject();
    registerWorker({ workerId: "w14", spec: "impl", cwd: project }, project);
    const before = readWorkers(project).workers.w14;

    assert.throws(
      () => closeWorker("w14", "completed", [{ cmd: "", exit: 0 }], project),
      /gates\[0\]\.cmd must be a non-empty string/,
    );
    assert.throws(
      () => closeWorker("w14", "completed", [{ cmd: "npm test" }], project),
      /gates\[0\]\.exit must be a number/,
    );
    assert.throws(
      () => closeWorker("w14", "completed", [{ cmd: "npm test", exit: "0" }], project),
      /gates\[0\]\.exit must be a number/,
    );
    assert.throws(
      () => closeWorker("w14", "error", [{ cmd: "npm test", exit: null }], project),
      /gates\[0\]\.exit must be a number/,
      "the shape check runs for every outcome, not only completed",
    );
    assert.deepEqual(readWorkers(project).workers.w14, before, "the row stays untouched");
  });

  test("closeWorker accepts empty gate evidence for non-completed outcomes", () => {
    const project = freshProject();
    for (const outcome of ["error", "false-done", "closed"]) {
      registerWorker({ workerId: `w15-${outcome}`, spec: "impl", cwd: project }, project);
      const closed = closeWorker(`w15-${outcome}`, outcome, [], project);
      assert.equal(closed.status, outcome);
      assert.deepEqual(closed.gates, []);
    }

    registerWorker({ workerId: "w15-none", spec: "impl", cwd: project }, project);
    const closed = closeWorker("w15-none", "error", undefined, project);
    assert.ok(closed, "a non-completed close needs no gate evidence");
    assert.deepEqual(closed.gates, []);
  });

  test("closeWorker returns null for an unknown worker and rejects bad outcomes", () => {
    const project = freshProject();
    assert.equal(closeWorker("nope", "completed", [], project), null);
    registerWorker({ workerId: "w8", spec: "impl", cwd: project }, project);
    assert.throws(() => closeWorker("w8", "finished", [], project), /Unknown worker outcome/);
  });

  test("a closed entry rolls over on re-register (retry is countable)", () => {
    const project = freshProject();
    registerWorker({ workerId: "w9", spec: "impl", cwd: project }, project);
    closeWorker("w9", "false-done", [{ cmd: "npm test", exit: 1 }], project);

    const retry = registerWorker({ workerId: "w9", spec: "impl", cwd: project }, project);
    assert.equal(retry.ok, true, "closed entries do not block admission");
    assert.equal(retry.entry.status, "admitted");
    assert.equal(retry.entry.closedAt, null);
    assert.deepEqual(retry.entry.gates, [], "the fresh attempt starts with empty gates");
    assert.equal(readWorkers(project).workers.w9.status, "admitted");
  });

}
