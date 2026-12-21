/**
 * Test: a terminal status has exactly one owner.
 *
 * `parseWorkerStatus` accepts every stored status, so `update-worker` could
 * write `closed` and `merged` — the two states a terminal transition exists to
 * produce. A patch that lands one leaves a row that reads terminal and carries
 * no `closedAt`: live by the listing's rule, unpairable by every reader that
 * trusts the stamp, and with no closer on the record.
 *
 * What this file pins:
 *
 * 1. `update-worker` refuses `status: "closed"` and names `close-worker`.
 * 2. `update-worker` refuses `status: "merged"` and names the merge recorder
 *    and the close.
 * 3. The other lifecycle statuses stay patchable: `working`, `completed`,
 *    `error`, `stalled`, `false-done`.
 * 4. Both owners still write their status: a close stamps `closed` with a
 *    `closedAt`, the merge recorder writes `merged` without one. A merged row
 *    is not closed, so a non-terminal patch on it still lands.
 * 5. A row that is already closed keeps the older, narrower refusal: the
 *    terminal-transition rule does not replace the statement that a closed row
 *    is terminal in every status.
 *
 * The refusal is asserted twice for the reason the planted control exists: the
 * rejection alone would also be produced by a typo in the status name, so the
 * row's stored status is read back and must be unchanged.
 *
 * The in-process closes run as the seat: each close removes BRAID_SESSION_ROLE
 * for the call and restores it afterwards, pinning both the refusal with the
 * marker set and the stamped close without it.
 *
 * Hermetic: HOME is redirected to a temp dir BEFORE the dist imports.
 *
 * Run: node test/runtime/orchestrator/test-terminal-status-owner.mjs (after npm run build)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "terminal-owner-home-"));
process.env.HOME = FAKE_HOME;
delete process.env.BRAID_HOME;

const { default: orchestratorExtension } = await import(
  "../../../dist/extensions/orchestrator/index.js"
);
const { readWorkers, recordWorkerMerge } = await import("../../../dist/lib/orchestrator/workers.js");

const fakePi = {
  tools: [],
  registerTool(definition) {
    this.tools.push(definition);
  },
  on() {},
};
orchestratorExtension(fakePi);
const orchestrateTool = fakePi.tools.find((tool) => tool.name === "orchestrate");

function runTool(params, ctx) {
  return orchestrateTool.execute("call-1", params, new AbortController().signal, undefined, ctx);
}
const toolText = (result) => result.content[0].text;

let seq = 0;
function freshProject() {
  return mkdtempSync(join(FAKE_HOME, `project-${++seq}-`));
}

/** A context shaped like pi's, so a close is attributed and accepted. */
function contextFor(sessionFile) {
  return {
    sessionManager: {
      getSessionFile: () => sessionFile,
      getSessionId: () => sessionFile,
      getSessionDir: () => FAKE_HOME,
    },
  };
}

async function register(project, workerId, extra = {}) {
  const result = await runTool({
    action: "register-worker",
    workerId,
    spec: "impl",
    cwd: project,
    outputFile: join(project, "out.md"),
    ...extra,
  });
  return JSON.parse(toolText(result));
}

/**
 * Run with BRAID_SESSION_ROLE set to `value` (undefined removes it), restoring
 * whatever the process had afterwards.
 */
async function withSessionRole(value, run) {
  const previous = process.env.BRAID_SESSION_ROLE;
  if (value === undefined) delete process.env.BRAID_SESSION_ROLE;
  else process.env.BRAID_SESSION_ROLE = value;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.BRAID_SESSION_ROLE;
    else process.env.BRAID_SESSION_ROLE = previous;
  }
}

/**
 * A close the seat performs: refused while the role marker is set, then
 * accepted and stamped once the marker is removed. The refusal half is the
 * control that production's own rule still stands.
 */
async function seatClose(project, workerId, seat) {
  const params = { action: "close-worker", workerId, outcome: "closed", cwd: project };
  await withSessionRole("worker", async () => {
    await assert.rejects(
      () => runTool(params, contextFor(seat)),
      /may not close its own row - the caller runs with the worker role marker/,
    );
  });
  assert.equal(readWorkers(project).workers[workerId].closedAt, null, "a refused close leaves the row live");
  const closed = await withSessionRole(undefined, () => runTool(params, contextFor(seat)));
  assert.equal(readWorkers(project).workers[workerId].closedAt !== null, true, toolText(closed));
  return closed;
}

/** Run an update that must be refused; the row's status is named on failure. */
async function refusalOf(project, workerId, patch, expected = "admitted") {
  let failure = null;
  try {
    await runTool({ action: "update-worker", workerId, cwd: project, ...patch });
  } catch (error) {
    failure = error;
  }
  const stored = readWorkers(project).workers[workerId];
  assert.ok(
    failure,
    `the patch landed: ${workerId} now reads status=${stored.status} closedAt=${stored.closedAt}`,
  );
  assert.equal(stored.status, expected, "a refused patch must leave the stored status untouched");
  return failure.message;
}

// ── 1. closed ──────────────────────────────────────────────────────────────

test("update-worker refuses status closed and names close-worker", async () => {
  const project = freshProject();
  await register(project, "w-seal-me");

  const message = await refusalOf(project, "w-seal-me", { status: "closed" });
  assert.match(message, /w-seal-me/, `the refusal must name the row\n${message}`);
  assert.match(message, /"closed"/, `the refusal must name the status asked for\n${message}`);
  assert.match(message, /close-worker/, `the refusal must name the owning action\n${message}`);
});

// ── 2. merged ──────────────────────────────────────────────────────────────

test("update-worker refuses status merged and names the merge recorder and the close", async () => {
  const project = freshProject();
  await register(project, "w-merge-me");

  const message = await refusalOf(project, "w-merge-me", { status: "merged" });
  assert.match(message, /w-merge-me/, message);
  assert.match(message, /"merged"/, message);
  assert.match(message, /verify-and-merge/, `the merge recorder owns the status\n${message}`);
  assert.match(message, /close-worker/, `the close is the action that ends the row\n${message}`);
});

// ── 3. the statuses that stay patchable ────────────────────────────────────

test("the lifecycle statuses a caller reports stay patchable", async () => {
  const project = freshProject();
  await register(project, "w-lifecycle");

  for (const status of ["working", "completed", "error", "stalled", "false-done"]) {
    const result = await runTool({
      action: "update-worker",
      workerId: "w-lifecycle",
      status,
      cwd: project,
    });
    assert.equal(
      readWorkers(project).workers["w-lifecycle"].status,
      status,
      `status ${status} must still be patchable\n${toolText(result)}`,
    );
  }
});

// ── 4. the owners still write ──────────────────────────────────────────────

test("close-worker writes closed with a stamp, and the merge recorder writes merged without one", async () => {
  const project = freshProject();
  const seat = join(FAKE_HOME, "seat-session.jsonl");
  writeFileSync(seat, "", "utf-8");

  await register(project, "w-closed-by-owner");
  const closed = await seatClose(project, "w-closed-by-owner", seat);
  const sealed = readWorkers(project).workers["w-closed-by-owner"];
  assert.equal(sealed.status, "closed", toolText(closed));
  assert.match(String(sealed.closedAt), /^\d{4}-\d{2}-\d{2}T/, "the close stamps closedAt");

  await register(project, "w-merged-by-owner");
  const merged = recordWorkerMerge("w-merged-by-owner", { mergeSha: "0".repeat(40), cwd: project });
  assert.ok(merged, "the merge recorder must return the row it marked");
  assert.equal(merged.status, "merged", JSON.stringify(merged));
  assert.equal(merged.closedAt, null, "merged is not closed: a seat still closes the row");

  // A merged row is terminal in status but not closed, so the two rules part
  // company here: the terminal statuses stay refused, a reported one lands.
  const refused = await refusalOf(project, "w-merged-by-owner", { status: "closed" }, "merged");
  assert.match(refused, /close-worker/, refused);
  const patched = await runTool({
    action: "update-worker",
    workerId: "w-merged-by-owner",
    status: "working",
    cwd: project,
  });
  assert.equal(readWorkers(project).workers["w-merged-by-owner"].status, "working", toolText(patched));
});

// ── 5. a closed row keeps the older refusal ────────────────────────────────

test("a closed row still refuses any status patch as terminal", async () => {
  const project = freshProject();
  const seat = join(FAKE_HOME, "seat-session-2.jsonl");
  writeFileSync(seat, "", "utf-8");
  await register(project, "w-already-closed");
  await seatClose(project, "w-already-closed", seat);

  await assert.rejects(
    () =>
      runTool({
        action: "update-worker",
        workerId: "w-already-closed",
        status: "working",
        cwd: project,
      }),
    /closed row's status is terminal/,
  );
  assert.equal(readWorkers(project).workers["w-already-closed"].status, "closed");
});
