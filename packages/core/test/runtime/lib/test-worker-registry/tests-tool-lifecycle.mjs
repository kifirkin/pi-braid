/**
 * Lifecycle tool cases (spawn/update/close) that must leave no half-made
 * worker. Exports a registration factory and asserts nothing on its own.
 */

import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const { getAllLocks, acquireLock } = await import("../../../../dist/lib/orchestrator/index.js");
const {
  readWorkers,
  recordWorkerMerge,
  WORKER_EFFECT_EVIDENCE_FLAG,
} = await import("../../../../dist/lib/orchestrator/workers.js");
import {
  freshProject,
  makeRepo,
  gitIn,
  branchExistsIn,
  writeSession,
  assistantTurn,
  resultBlock,
} from "./helpers.mjs";

// ── Lifecycle actions that must leave no half-made worker ───────────────

export async function registerToolLifecycleTests({ testAsync, runTool, toolText }) {
  await testAsync("tool: spawn-worker registers a complete entry and creates the branch", async () => {
    const repo = makeRepo();
    const file = join(repo, "work.txt");
    const out = join(repo, "out.md");

    const text = toolText(
      await runTool({
        action: "spawn-worker",
        workerId: "sw1",
        slug: "lifecycle",
        files: [file],
        spec: "impl",
        outputFile: out,
        cwd: repo,
      }),
    );
    assert.match(text, /ready and registered/);

    const entry = readWorkers(repo).workers.sw1;
    assert.ok(entry, "spawn wrote a registry entry (not invisible to list-workers)");
    assert.equal(entry.spec, "impl");
    assert.equal(entry.branch, "worker/sw1/lifecycle");
    assert.deepEqual(entry.files, [file]);
    assert.equal(entry.outputFile, out);
    assert.equal(entry.status, "admitted");

    const locks = getAllLocks(repo);
    assert.ok(locks[file], "the spawned worker holds its file lock");
    assert.equal(locks[file].branch, "worker/sw1/lifecycle");
    assert.ok(branchExistsIn(repo, "worker/sw1/lifecycle"), "the worker branch exists");
  });

  await testAsync(
    "tool: spawn-worker refuses to mutate anything when spec/outputFile are missing",
    async () => {
      const repo = makeRepo();
      const file = join(repo, "work.txt");

      await assert.rejects(
        () =>
          runTool({
            action: "spawn-worker",
            workerId: "sw2",
            slug: "x",
            files: [file],
            outputFile: join(repo, "o.md"),
            cwd: repo,
          }),
        /requires spec and outputFile/,
      );
      await assert.rejects(
        () =>
          runTool({
            action: "spawn-worker",
            workerId: "sw2",
            slug: "x",
            files: [file],
            spec: "impl",
            cwd: repo,
          }),
        /invisible to list-workers and check-worker/,
      );

      assert.equal(readWorkers(repo).workers.sw2, undefined, "no registry entry was written");
      assert.deepEqual(getAllLocks(repo), {}, "no locks were acquired");
      assert.ok(!branchExistsIn(repo, "worker/sw2/x"), "no branch was created");
    },
  );

  await testAsync(
    "tool: update-worker persists branch/files and check-worker counts commits on it",
    async () => {
      const repo = makeRepo();
      gitIn(repo, "checkout", "-q", "-b", "worker/uw1/impl");
      writeFileSync(join(repo, "work.txt"), "worker work\n");
      gitIn(repo, "add", "-A");
      gitIn(repo, "commit", "-q", "-m", "worker work");
      gitIn(repo, "checkout", "-q", "main");

      const file = join(repo, "work.txt");
      const out = join(repo, "out.md");
      writeFileSync(out, "result", "utf-8");
      const session = writeSession(repo, [
        assistantTurn(resultBlock({ spec: "impl", output_file: out })),
      ]);

      await runTool({
        action: "register-worker",
        workerId: "uw1",
        spec: "impl",
        cwd: repo,
        outputFile: out,
      });
      const updated = toolText(
        await runTool({
          action: "update-worker",
          workerId: "uw1",
          branch: "worker/uw1/impl",
          files: [file],
          workerSession: session,
          cwd: repo,
        }),
      );
      assert.match(updated, /updated/);
      const entry = readWorkers(repo).workers.uw1;
      assert.equal(entry.branch, "worker/uw1/impl", "branch patch persisted");
      assert.deepEqual(entry.files, [file], "files patch persisted");

      const verdict = await runTool({
        action: "check-worker",
        workerId: "uw1",
        cwd: repo,
        liveStatus: "done",
      });
      assert.equal(verdict.details.status, "completed");
      assert.equal(verdict.details.branchAhead, 1, "check-worker counted the branch commit");
    },
  );

  await testAsync("tool: close-worker releases the worker's locks", async () => {
    const repo = makeRepo();
    const file = join(repo, "work.txt");
    assert.equal(acquireLock([file], "cw1", "worker/cw1/impl", repo), true, "fixture lock");
    await runTool({
      action: "register-worker",
      workerId: "cw1",
      spec: "impl",
      cwd: repo,
      branch: "worker/cw1/impl",
      files: [file],
    });
    assert.ok(getAllLocks(repo)[file], "precondition: the worker holds a lock");

    await runTool({
      action: "close-worker",
      workerId: "cw1",
      outcome: "completed",
      gates: [{ cmd: "npm test", exit: 0 }],
      cwd: repo,
    });
    assert.deepEqual(getAllLocks(repo), {}, "close released the locks");
    assert.equal(readWorkers(repo).workers.cw1.status, "completed");
  });

  await testAsync("tool: close-worker flags a completed close that produced no effect", async () => {
    const project = freshProject();
    await runTool({ action: "register-worker", workerId: "te1", spec: "research", cwd: project });

    const closed = await runTool({
      action: "close-worker",
      workerId: "te1",
      outcome: "completed",
      gates: [{ cmd: "npm test", exit: 1 }],
      cwd: project,
    });
    const text = toolText(closed);
    assert.match(text, new RegExp(WORKER_EFFECT_EVIDENCE_FLAG), "the flag rides on the close report");
    assert.match(text, /no passing gate/, "the flag names the evidence it did not find");
    assert.equal(closed.details.effectEvidence.none, true);
    assert.equal(closed.details.entry.status, "completed", "the close itself stands (advisory)");
    assert.equal(readWorkers(project).workers.te1.status, "completed");
  });

  await testAsync(
    "tool: close-worker reports the evidence breakdown and no flag when evidence exists",
    async () => {
      const project = freshProject();
      await runTool({ action: "register-worker", workerId: "te2", spec: "research", cwd: project });

      const closed = await runTool({
        action: "close-worker",
        workerId: "te2",
        outcome: "completed",
        gates: [{ cmd: "npm test", exit: 0 }],
        cwd: project,
      });
      assert.doesNotMatch(toolText(closed), new RegExp(WORKER_EFFECT_EVIDENCE_FLAG));
      assert.deepEqual(closed.details.effectEvidence, {
        outputWritten: false,
        branchAdvanced: false,
        gatePassed: true,
        none: false,
      });
    },
  );

  await testAsync("tool: a non-completed close carries no effect-evidence flag", async () => {
    const project = freshProject();
    await runTool({ action: "register-worker", workerId: "te3", spec: "impl", cwd: project });

    const closed = await runTool({
      action: "close-worker",
      workerId: "te3",
      outcome: "error",
      cwd: project,
    });
    assert.equal(closed.details.effectEvidence, null, "effect evidence is a completion judgment");
    assert.doesNotMatch(toolText(closed), new RegExp(WORKER_EFFECT_EVIDENCE_FLAG));
  });

  await testAsync("tool: check-worker renders the effect-evidence line for both polarities", async () => {
    const project = freshProject();

    await runTool({ action: "register-worker", workerId: "te4", spec: "research", cwd: project });
    await runTool({
      action: "close-worker",
      workerId: "te4",
      outcome: "completed",
      gates: [{ cmd: "npm test", exit: 1 }],
      cwd: project,
    });
    const flagged = await runTool({ action: "check-worker", workerId: "te4", cwd: project });
    assert.match(
      toolText(flagged),
      /effectEvidence: no effect evidence \(output=false branch=false gate=false\)/,
    );
    assert.equal(flagged.details.effectEvidence.none, true);

    await runTool({ action: "register-worker", workerId: "te5", spec: "impl", cwd: project });
    await runTool({
      action: "close-worker",
      workerId: "te5",
      outcome: "completed",
      gates: [{ cmd: "npm test", exit: 1 }],
      cwd: project,
    });
    recordWorkerMerge("te5", { mergeSha: "a1b2c3d4e5f6", cwd: project });
    const evidenced = await runTool({ action: "check-worker", workerId: "te5", cwd: project });
    assert.match(toolText(evidenced), /effectEvidence: output=false branch=true gate=false/);
    assert.equal(evidenced.details.effectEvidence.none, false);

    await runTool({ action: "register-worker", workerId: "te6", spec: "research", cwd: project });
    const open = await runTool({ action: "check-worker", workerId: "te6", cwd: project });
    assert.match(toolText(open), /effectEvidence: -/, "not a terminal completion, no judgment");
    assert.equal(open.details.effectEvidence, null);
  });

  await testAsync(
    "tool: a null entry branch falls back to the lock row's branch, or blocks without one",
    async () => {
      const repo = makeRepo();
      gitIn(repo, "checkout", "-q", "-b", "worker/fb1/impl");
      writeFileSync(join(repo, "work.txt"), "worker work\n");
      gitIn(repo, "add", "-A");
      gitIn(repo, "commit", "-q", "-m", "worker work");
      gitIn(repo, "checkout", "-q", "main");

      const file = join(repo, "work.txt");
      const out = join(repo, "out.md");
      writeFileSync(out, "result", "utf-8");
      const session = writeSession(repo, [
        assistantTurn(resultBlock({ spec: "impl", output_file: out })),
      ]);

      assert.equal(acquireLock([file], "fb1", "worker/fb1/impl", repo), true, "fixture lock");
      await runTool({
        action: "register-worker",
        workerId: "fb1",
        spec: "impl",
        cwd: repo,
        outputFile: out,
      }); // deliberately no branch on the entry
      await runTool({ action: "update-worker", workerId: "fb1", workerSession: session, cwd: repo });

      const verdict = await runTool({
        action: "check-worker",
        workerId: "fb1",
        cwd: repo,
        liveStatus: "done",
      });
      assert.equal(verdict.details.status, "completed", "lock-row branch resolved the commit");
      assert.equal(verdict.details.branchAhead, 1);
      assert.doesNotMatch(verdict.details.reason, /no commit on worker branch/);

      const repo2 = makeRepo();
      const out2 = join(repo2, "out.md");
      writeFileSync(out2, "result", "utf-8");
      const session2 = writeSession(repo2, [
        assistantTurn(resultBlock({ spec: "impl", output_file: out2 })),
      ]);
      await runTool({
        action: "register-worker",
        workerId: "fb2",
        spec: "impl",
        cwd: repo2,
        outputFile: out2,
      });
      await runTool({
        action: "update-worker",
        workerId: "fb2",
        workerSession: session2,
        cwd: repo2,
      });
      const blocked = await runTool({
        action: "check-worker",
        workerId: "fb2",
        cwd: repo2,
        liveStatus: "done",
      });
      assert.equal(blocked.details.status, "false-done");
      assert.match(blocked.details.reason, /no commit on worker branch/);
    },
  );

  await testAsync(
    "tool: check-worker reports the offset of a near-terminal result block",
    async () => {
      const repo = makeRepo();
      const out = join(repo, "out.md");
      writeFileSync(out, "result", "utf-8");
      const session = writeSession(repo, [
        assistantTurn("progress"),
        assistantTurn(resultBlock({ spec: "research", output_file: out })),
        assistantTurn("Wrapping up now."),
      ]);
      await runTool({
        action: "register-worker",
        workerId: "of1",
        spec: "research",
        cwd: repo,
        outputFile: out,
      });
      await runTool({ action: "update-worker", workerId: "of1", workerSession: session, cwd: repo });

      const verdict = await runTool({
        action: "check-worker",
        workerId: "of1",
        cwd: repo,
        liveStatus: "done",
      });
      assert.equal(verdict.details.status, "completed", "near-terminal block still completes");
      assert.equal(verdict.details.resultSchemaMessageOffset, 1);
      assert.match(toolText(verdict), /resultSchemaMessageOffset: 1/);
    },
  );
}
