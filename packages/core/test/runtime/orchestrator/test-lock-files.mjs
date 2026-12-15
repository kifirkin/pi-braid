/**
 * Test: on-the-fly file locks for workers (`orchestrate action=lock-files`).
 *
 * A worker books its files at admission, but a run touches files it did not
 * book; lock-files lets it book them mid-run against the same lock table and
 * the same primitives admission uses:
 *
 * 1. A granted request writes the rows under the worker's own branch, and
 *    list-locks / check-conflicts see them.
 * 2. A request naming a file another worker holds is refused whole: the
 *    refusal names the holder and the offending files, offendingId is the
 *    first holder, and nothing is granted — including the free files in a
 *    mixed request.
 * 3. Repeating a request for a file the worker already holds reports it in
 *    `already`, grants nothing new and leaves the row (and its acquiredAt)
 *    untouched.
 * 4. An unknown workerId is refused with the same sentence the other
 *    id-addressed actions print, and writes no lock row.
 * 5. Empty files, absolute paths, escaping paths and duplicate paths are
 *    refused before anything is written.
 * 6. The existing release paths free a mid-run booking: close-worker releases
 *    the worker's locks (and a closed worker books no more), and
 *    verify-and-merge releases them after merging.
 * 7. The tool schema, the prompt guidance and the worker skill name the
 *    action, so a worker is told to book a file outside its booked set.
 *
 * Hermetic: HOME is redirected to a temp dir BEFORE the dist imports, and
 * every registry/lock read and write lands under it.
 *
 * Run: node --test test/runtime/orchestrator/test-lock-files.mjs
 * (after npm run build)
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

const FAKE_HOME = mkdtempSync(join(tmpdir(), "lock-files-home-"));
process.env.HOME = FAKE_HOME;
delete process.env.BRAID_HOME;

const { default: orchestratorExtension } = await import(
  "../../../dist/extensions/orchestrator/index.js"
);
const { getAllLocks } = await import("../../../dist/lib/orchestrator/index.js");
const { TOOL_GUIDELINES } = await import(
  "../../../dist/extensions/core/prompt-builder/tool-guidelines.js"
);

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
/** A fresh project directory, so its registry key is its own. */
function freshProject() {
  return mkdtempSync(join(FAKE_HOME, `lock-files-project-${++seq}-`));
}

/** Fresh git repo on main with one base commit. */
function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), "lock-files-repo-"));
  gitIn(repo, "init", "-q", "-b", "main");
  gitIn(repo, "config", "user.email", "test@example.com");
  gitIn(repo, "config", "user.name", "test");
  gitIn(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "base.txt"), "base\n");
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-q", "-m", "base");
  return repo;
}

function gitIn(repo, ...args) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf-8" }).trim();
}

async function register(project, workerId, extra = {}) {
  const result = await runTool({
    action: "register-worker",
    workerId,
    spec: "impl",
    cwd: project,
    branch: `worker/${workerId}/impl`,
    ...extra,
  });
  return JSON.parse(toolText(result));
}

// ── 1. the grant ────────────────────────────────────────────────────────────

describe("lock-files grants extra files mid-run", () => {
  it("books new files under the worker's branch and the lock table shows them", async () => {
    const repo = freshProject();
    await register(repo, "lf1", { files: ["booked.ts"] });

    const result = await runTool({
      action: "lock-files",
      workerId: "lf1",
      files: ["./extra.ts", "nested/more.ts"],
      cwd: repo,
    });
    const payload = JSON.parse(toolText(result));

    assert.equal(payload.ok, true, toolText(result));
    assert.equal(payload.workerId, "lf1");
    assert.deepEqual(payload.granted, ["extra.ts", "nested/more.ts"], "paths are normalised");
    assert.deepEqual(payload.already, []);
    assert.deepEqual(Object.keys(payload.locks).sort(), ["booked.ts", "extra.ts", "nested/more.ts"]);
    assert.equal(payload.locks["extra.ts"].workerId, "lf1");
    assert.equal(payload.locks["extra.ts"].branch, "worker/lf1/impl");
    assert.equal(typeof payload.locks["extra.ts"].acquiredAt, "number");
    assert.deepEqual(result.details, payload, "details carry the same shape");
    assert.deepEqual(result.structuredContent, payload, "a script receives the object");

    const locks = getAllLocks(repo);
    assert.equal(locks["extra.ts"].workerId, "lf1");
    assert.equal(locks["nested/more.ts"].workerId, "lf1");

    const listed = toolText(await runTool({ action: "list-locks", cwd: repo }));
    assert.match(listed, /extra\.ts → lf1 \(worker\/lf1\/impl\)/, listed);
    assert.match(listed, /nested\/more\.ts → lf1 \(worker\/lf1\/impl\)/, listed);

    const conflicts = toolText(
      await runTool({ action: "check-conflicts", files: ["extra.ts"], cwd: repo }),
    );
    assert.match(conflicts, /Conflicts detected:/, conflicts);
    assert.match(conflicts, /extra\.ts → lf1 \(worker\/lf1\/impl\)/, conflicts);
  });

  it("reports a file the worker already holds as already, without duplicating the row", async () => {
    const repo = freshProject();
    await register(repo, "idem", { files: ["booked.ts"] });
    const before = getAllLocks(repo)["booked.ts"];

    const first = JSON.parse(
      toolText(await runTool({ action: "lock-files", workerId: "idem", files: ["booked.ts"], cwd: repo })),
    );
    assert.equal(first.ok, true);
    assert.deepEqual(first.granted, []);
    assert.deepEqual(first.already, ["booked.ts"]);
    assert.deepEqual(getAllLocks(repo)["booked.ts"], before, "a repeat request leaves the row alone");

    const second = JSON.parse(
      toolText(
        await runTool({
          action: "lock-files",
          workerId: "idem",
          files: ["booked.ts", "new.ts"],
          cwd: repo,
        }),
      ),
    );
    assert.equal(second.ok, true);
    assert.deepEqual(second.granted, ["new.ts"]);
    assert.deepEqual(second.already, ["booked.ts"]);
    assert.deepEqual(getAllLocks(repo)["booked.ts"], before, "the held row is not refreshed");

    const third = JSON.parse(
      toolText(
        await runTool({
          action: "lock-files",
          workerId: "idem",
          files: ["booked.ts", "new.ts"],
          cwd: repo,
        }),
      ),
    );
    assert.equal(third.ok, true);
    assert.deepEqual(third.granted, [], "the repeat grants nothing again");
    assert.deepEqual(third.already, ["booked.ts", "new.ts"]);
    assert.equal(Object.keys(getAllLocks(repo)).length, 2, "no duplicate lock rows");
  });
});

// ── 2. the conflict refusal ────────────────────────────────────────────────

describe("lock-files refuses the whole request on a conflict", () => {
  it("names the holder and grants nothing, including the free files in the request", async () => {
    const repo = freshProject();
    await register(repo, "holder", { files: ["taken.ts"] });
    await register(repo, "asker", { files: ["own.ts"] });

    const result = await runTool({
      action: "lock-files",
      workerId: "asker",
      files: ["free.ts", "taken.ts", "own.ts"],
      cwd: repo,
    });
    const payload = JSON.parse(toolText(result));

    assert.equal(payload.ok, false, toolText(result));
    assert.equal(payload.refusedBy, "conflict");
    assert.equal(payload.offendingId, "holder");
    assert.deepEqual(payload.conflicts, [{ file: "taken.ts", holder: "holder" }]);
    assert.deepEqual(result.details, payload);

    const locks = getAllLocks(repo);
    assert.deepEqual(Object.keys(locks).sort(), ["own.ts", "taken.ts"], "nothing was granted");
    assert.equal(locks["taken.ts"].workerId, "holder");
    assert.equal(locks["free.ts"], undefined, "the free file in the mixed request was not granted");
    assert.equal(locks["own.ts"].workerId, "asker", "the worker's own row is untouched");
  });

  it("lists every conflicted file and names the first holder as offendingId", async () => {
    const repo = freshProject();
    await register(repo, "h1", { files: ["a.ts"] });
    await register(repo, "h2", { files: ["b.ts"] });
    await register(repo, "asker2");

    const payload = JSON.parse(
      toolText(
        await runTool({
          action: "lock-files",
          workerId: "asker2",
          files: ["b.ts", "a.ts"],
          cwd: repo,
        }),
      ),
    );
    assert.equal(payload.ok, false);
    assert.equal(payload.refusedBy, "conflict");
    assert.equal(payload.offendingId, "h2", "the first conflicted file in request order names the holder");
    assert.deepEqual(payload.conflicts, [
      { file: "b.ts", holder: "h2" },
      { file: "a.ts", holder: "h1" },
    ]);
  });
});

// ── 3. the refusals ─────────────────────────────────────────────────────────

describe("lock-files refuses an unknown worker and invalid paths", () => {
  it("refuses an unknown workerId with the other actions' sentence and writes nothing", async () => {
    const repo = freshProject();
    const result = await runTool({
      action: "lock-files",
      workerId: "ghost",
      files: ["x.ts"],
      cwd: repo,
    });
    assert.equal(toolText(result), "No registry entry for worker ghost.");
    assert.equal(result.details.ok, false);
    assert.equal(result.details.refusedBy, "unknown-worker");
    assert.equal(result.details.offendingId, "ghost");
    assert.deepEqual(getAllLocks(repo), {}, "no lock row was written");
  });

  it("refuses missing workerId and empty files", async () => {
    const repo = freshProject();
    await assert.rejects(
      () => runTool({ action: "lock-files", files: ["x.ts"], cwd: repo }),
      /lock-files requires workerId/,
    );
    await assert.rejects(
      () => runTool({ action: "lock-files", workerId: "w-empty", files: [], cwd: repo }),
      /lock-files requires files/,
    );
    assert.deepEqual(getAllLocks(repo), {});
  });

  it("refuses absolute, escaping, empty and duplicate paths before writing", async () => {
    const repo = freshProject();
    await register(repo, "bad", { files: [] });

    await assert.rejects(
      () => runTool({ action: "lock-files", workerId: "bad", files: ["/etc/passwd"], cwd: repo }),
      /absolute/,
    );
    await assert.rejects(
      () => runTool({ action: "lock-files", workerId: "bad", files: ["../escape.ts"], cwd: repo }),
      /outside the repository/,
    );
    await assert.rejects(
      () => runTool({ action: "lock-files", workerId: "bad", files: ["   "], cwd: repo }),
      /non-empty repo-relative path/,
    );
    await assert.rejects(
      () => runTool({ action: "lock-files", workerId: "bad", files: ["a.ts", "./a.ts"], cwd: repo }),
      /duplicate path a\.ts/,
    );
    assert.deepEqual(getAllLocks(repo), {}, "a refused path left no lock row");
  });
});

// ── 4. the existing release paths ───────────────────────────────────────────

describe("the existing release paths free a mid-run booking", () => {
  it("close-worker releases the locks booked mid-run and rejects further booking", async () => {
    const repo = freshProject();
    await register(repo, "cw-lf", { files: ["booked.ts"] });
    await runTool({
      action: "lock-files",
      workerId: "cw-lf",
      files: ["extra.ts"],
      cwd: repo,
    });
    assert.ok(getAllLocks(repo)["extra.ts"], "precondition: the mid-run lock exists");

    await runTool({
      action: "close-worker",
      workerId: "cw-lf",
      outcome: "completed",
      gates: [{ cmd: "true", exit: 0 }],
      cwd: repo,
    });
    assert.deepEqual(getAllLocks(repo), {}, "close released every lock, booked or mid-run");

    const afterClose = await runTool({
      action: "lock-files",
      workerId: "cw-lf",
      files: ["late.ts"],
      cwd: repo,
    });
    assert.match(toolText(afterClose), /closed/);
    assert.equal(afterClose.details.ok, false);
    assert.equal(afterClose.details.refusedBy, "closed-worker");
    assert.equal(getAllLocks(repo)["late.ts"], undefined, "a closed worker books no locks");
  });

  it("verify-and-merge releases the locks booked mid-run", async () => {
    const repo = makeRepo();
    await register(repo, "mg-lf", { files: ["booked.ts"] });
    await runTool({
      action: "lock-files",
      workerId: "mg-lf",
      files: ["extra.ts"],
      cwd: repo,
    });
    assert.ok(getAllLocks(repo)["extra.ts"], "precondition: the mid-run lock exists");

    gitIn(repo, "checkout", "-q", "-b", "worker/mg-lf/impl");
    writeFileSync(join(repo, "work.txt"), "worker\n");
    gitIn(repo, "add", "-A");
    gitIn(repo, "commit", "-q", "-m", "worker work");
    gitIn(repo, "checkout", "-q", "main");

    const merged = await runTool({ action: "verify-and-merge", workerId: "mg-lf", cwd: repo });
    assert.match(toolText(merged), /merged into/i, toolText(merged));
    assert.deepEqual(getAllLocks(repo), {}, "the merge released every lock, booked or mid-run");
  });
});

// ── 5. the published surface ─────────────────────────────────────────────────

describe("the published surface names lock-files", () => {
  it("declares the action, the parameters, and the description sentence", () => {
    assert.match(orchestrateTool.description, /lock-files books extra files/, orchestrateTool.description);
    const actionSchema = orchestrateTool.parameters.properties.action;
    assert.ok(
      JSON.stringify(actionSchema).includes('"const":"lock-files"'),
      `the action union must declare lock-files: ${JSON.stringify(actionSchema)}`,
    );
    assert.match(
      orchestrateTool.parameters.properties.workerId.description,
      /lock-files/,
      "workerId must name lock-files as requiring it",
    );
    assert.match(
      orchestrateTool.parameters.properties.files.description,
      /lock-files/,
      "files must name lock-files as requiring it",
    );
  });

  it("tells workers in the prompt guideline and the skill to book a file outside their booked files", () => {
    assert.match(
      TOOL_GUIDELINES.orchestrate,
      /orchestrate action=lock-files/,
      "the orchestrate guideline must tell a worker to book extra files",
    );
    assert.match(
      TOOL_GUIDELINES.orchestrate,
      /does not edit a file the request refused/,
      "the guideline must forbid editing a refused file",
    );
    const skill = readFileSync(
      join(HERE, "..", "..", "..", "skills", "subagent-orchestration", "SKILL.md"),
      "utf8",
    );
    assert.match(skill, /orchestrate action=lock-files/, "the worker lifecycle names lock-files");
  });
});
