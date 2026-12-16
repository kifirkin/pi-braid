/**
 * Orchestrator tool action cases (register/update/check/close/list) driven
 * through the real registered tool. Exports a registration factory and asserts
 * nothing on its own.
 */

import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const { readWorkers } = await import("../../../../dist/lib/orchestrator/workers.js");
import { freshProject, writeSession, assistantTurn, resultBlock } from "./helpers.mjs";

// ── Extension actions (real registered tool, fake ExtensionAPI) ────────────

export async function registerToolActionTests({ testAsync, runTool, toolText }) {
  await testAsync("tool: register-worker admits, reuses a duplicate request, and requires cwd", async () => {
    const project = freshProject();
    const admitted = JSON.parse(
      toolText(
        await runTool({
          action: "register-worker",
          workerId: "tw1",
          spec: "research",
          cwd: project,
          outputFile: join(project, "r.md"),
        }),
      ),
    );
    assert.equal(admitted.ok, true);
    assert.equal(admitted.entry.status, "admitted");
    assert.equal(admitted.entry.outputFile, join(project, "r.md"));

    const duplicate = JSON.parse(
      toolText(
        await runTool({ action: "register-worker", workerId: "tw1", spec: "research", cwd: project }),
      ),
    );
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.reused, true, "a retried admission reuses the live entry");
    assert.equal(duplicate.entry.spawnedAt, admitted.entry.spawnedAt, "no duplicate was written");

    await assert.rejects(
      () => runTool({ action: "register-worker", workerId: "tw2", spec: "impl" }),
      /requires workerId, spec, and cwd/,
    );
  });

  await testAsync("tool: update-worker merges fields and resolves across projects", async () => {
    const project = freshProject();
    await runTool({ action: "register-worker", workerId: "tw3", spec: "impl", cwd: project });

    const text = toolText(
      await runTool({
        action: "update-worker",
        workerId: "tw3",
        pane: "pane-3",
        workspace: "ws-3",
        workerSession: join(project, "s.jsonl"),
        status: "working",
      }),
    );
    assert.match(text, /updated/);
    const entry = readWorkers(project).workers.tw3;
    assert.equal(entry.pane, "pane-3");
    assert.equal(entry.workspace, "ws-3");
    assert.equal(entry.workerSession, join(project, "s.jsonl"));
    assert.equal(entry.status, "working");

    const missing = toolText(
      await runTool({ action: "update-worker", workerId: "ghost", cwd: project }),
    );
    assert.match(missing, /No registry entry/);
  });

  await testAsync("tool: check-worker returns the structured verdict", async () => {
    const project = freshProject();
    const out = join(project, "r.md");
    await runTool({
      action: "register-worker",
      workerId: "tw4",
      spec: "research",
      cwd: project,
      outputFile: out,
    });

    const falseDone = await runTool({
      action: "check-worker",
      workerId: "tw4",
      cwd: project,
      liveStatus: "done",
    });
    assert.equal(falseDone.details.status, "false-done");
    assert.match(toolText(falseDone), /status: false-done/);

    writeFileSync(out, "result", "utf-8");
    const session = writeSession(project, [assistantTurn(resultBlock())]);
    await runTool({
      action: "update-worker",
      workerId: "tw4",
      workerSession: session,
      status: "working",
      cwd: project,
    });

    const completed = await runTool({
      action: "check-worker",
      workerId: "tw4",
      cwd: project,
      liveStatus: "done",
    });
    assert.equal(completed.details.status, "completed");
    const text = toolText(completed);
    assert.match(text, /schemaValid: true/);
    assert.match(text, /gateSummary: no gates recorded/);

    const ghost = toolText(
      await runTool({ action: "check-worker", workerId: "ghost", cwd: project }),
    );
    assert.match(ghost, /No registry entry and no locks/);
  });

  await testAsync(
    "tool: close-worker records the outcome and list-workers shows counts",
    async () => {
      const project = freshProject();
      await runTool({ action: "register-worker", workerId: "tw5", spec: "impl", cwd: project });

      const closed = await runTool({
        action: "close-worker",
        workerId: "tw5",
        outcome: "completed",
        gates: [{ cmd: "npm test", exit: 0 }],
        cwd: project,
      });
      assert.match(toolText(closed), /closed: completed/);
      const entry = readWorkers(project).workers.tw5;
      assert.equal(entry.status, "completed");
      assert.ok(entry.closedAt);
      assert.equal(entry.gates.length, 1);

      const liveView = toolText(await runTool({ action: "list-workers", cwd: project }));
      assert.match(liveView, /No live workers/);

      const all = toolText(
        await runTool({ action: "list-workers", cwd: project, includeClosed: true }),
      );
      assert.match(all, /tw5/);
      assert.match(all, /status=completed/);
      assert.match(all, /counts: total=1 live=0 closed=1/);
      assert.match(all, /closed=/);

      await assert.rejects(
        () => runTool({ action: "close-worker", workerId: "tw5" }),
        /requires workerId and outcome/,
      );
      await assert.rejects(() => runTool({ action: "nonsense" }), /Unknown action/);
    },
  );
}
