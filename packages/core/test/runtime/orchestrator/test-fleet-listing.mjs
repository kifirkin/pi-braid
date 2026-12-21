/**
 * Test: the fleet listing, and the listing it must not disturb.
 *
 * `list-workers` used to read one registry while every id-addressed action
 * walked them all, so a worker admitted under another project was invisible to
 * the one call that lists work. The fleet mode is that read, and this file pins
 * what it owes a reader:
 *
 * 1. It finds a row the caller's own registry does not hold, and prints it
 *    under the project holding it. The planted control is the same call with
 *    the mode off: the row is absent, which is the defect this mode closes.
 * 2. The listing without the mode is byte-identical to the one the tool printed
 *    before the mode existed, for the same two rows.
 * 3. A worker id two projects hold is printed once, from the caller's own
 *    registry, with the other project named: an id-addressed action resolves
 *    that row, so the listing shows the row the action would act on.
 * 4. A row that is terminal in status with no close stamp is shown and marked,
 *    including one a colliding id held back from the printed rows: the mark and
 *    its count are read over the whole population, not over what survived the
 *    dedupe. Liveness stays the `!closedAt` rule, so the mark is what stops a
 *    count from implying work that no worker is doing.
 * 5. `includeClosed` and `includeStats` compose with the mode: both read the
 *    fleet rather than one registry.
 *
 * The in-process close runs as the seat: each close removes BRAID_SESSION_ROLE
 * for the call and restores it afterwards, pinning both the refusal with the
 * marker set and the stamped close without it.
 *
 * Hermetic: HOME is redirected to a temp dir BEFORE the dist imports, and every
 * project registry in the run lives under it.
 *
 * Run: node test/runtime/orchestrator/test-fleet-listing.mjs (after npm run build)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "fleet-listing-home-"));
process.env.HOME = FAKE_HOME;
delete process.env.BRAID_HOME;

const { default: orchestratorExtension } = await import(
  "../../../dist/extensions/orchestrator/index.js"
);
const { readWorkers, writeWorkers } = await import("../../../dist/lib/orchestrator/workers.js");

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
  return mkdtempSync(join(FAKE_HOME, `project-${++seq}-`));
}

async function register(project, workerId, extra = {}) {
  const result = await runTool({
    action: "register-worker",
    workerId,
    spec: "impl",
    cwd: project,
    ...extra,
  });
  return JSON.parse(toolText(result));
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

/** The row lines of one worker id, as the listing prints them. */
function rowLines(text, workerId) {
  return text.split("\n").filter((line) => line.startsWith(`  ${workerId}  `));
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

// ── 1. a row the caller's own registry does not hold ────────────────────────

test("the fleet listing finds a row another project registry holds, and the control does not", async () => {
  const own = freshProject();
  const other = freshProject();
  await register(own, "w-own-registry");
  await register(other, "w-other-registry");

  const fleet = toolText(await runTool({ action: "list-workers", cwd: own, fleet: true }));
  assert.match(fleet, /^Workers \(fleet: 2 projects, 2 rows\):$/m, fleet);
  assert.equal(rowLines(fleet, "w-other-registry").length, 1, `the other project's row must print\n${fleet}`);
  assert.match(fleet, new RegExp(`\\[${other.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]`), `the row must print under the project holding it\n${fleet}`);
  assert.equal(rowLines(fleet, "w-own-registry").length, 1, fleet);

  // Planted control: the same call, same registry, mode off. This is the
  // listing the tool printed before the fleet read existed, and it cannot see
  // the second project. If the mode ever stops switching the read, this reddens.
  const plain = toolText(await runTool({ action: "list-workers", cwd: own }));
  assert.doesNotMatch(plain, /w-other-registry/, `the plain listing must not read another project\n${plain}`);
  assert.match(plain, /w-own-registry/, plain);

  const param = orchestrateTool.parameters.properties.fleet;
  assert.ok(param, "the tool schema must declare the fleet parameter the control turns off");
  assert.match(param.description, /every project registry/, param.description);
});

// ── 2. the listing without the mode ────────────────────────────────────────

test("the single-project listing is byte-identical with the fleet parameter absent", async () => {
  const project = freshProject();
  const outA = join(project, "out-a.md");
  const outB = join(project, "out-b.md");

  await register(project, "w-alpha", { outputFile: outA, branch: "worker/w-alpha/x" });
  // A priority puts the later row first, so the actionable order is pinned too.
  await register(project, "w-beta", { spec: "research", outputFile: outB, priority: 1 });

  const expected =
    `Workers (${project}):\n` +
    `  w-beta  spec=research  status=admitted  pane=-  session=-  output=${outB}  branch=-  priority=1\n` +
    `  w-alpha  spec=impl  status=admitted  pane=-  session=-  output=${outA}  branch=worker/w-alpha/x\n` +
    `counts: total=2 live=2 closed=0 | admitted=2 working=0 merged=0 completed=0 error=0 stalled=0 false-done=0 closed=0`;

  assert.equal(toolText(await runTool({ action: "list-workers", cwd: project })), expected);
});

// ── 3. one id, two registries ───────────────────────────────────────────────

test("an id two projects hold is printed once, from the caller's own registry", async () => {
  const own = freshProject();
  const other = freshProject();
  await register(own, "w-twin", { spec: "impl" });
  await register(other, "w-twin", { spec: "research" });

  const fleet = toolText(await runTool({ action: "list-workers", cwd: own, fleet: true }));
  const rows = rowLines(fleet, "w-twin");
  assert.equal(rows.length, 1, `the id must print as one row\n${fleet}`);
  assert.match(rows[0], /spec=impl/, `the caller's own row is the one shown\n${fleet}`);
  assert.match(
    fleet,
    new RegExp(`collisions: w-twin also held by ${other.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(printed once, from ${own.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`),
    `the shadowed row's project must be named, not dropped\n${fleet}`,
  );
});

// ── 4. terminal in status, unstamped ───────────────────────────────────────

test("a terminal row with no close stamp is shown and marked, not left looking live", async () => {
  const project = freshProject();
  await register(project, "w-in-flight");
  await register(project, "w-terminal-unstamped");

  // The shape a status patch leaves behind: a terminal status with no close
  // behind it. Written through the registry writer, because the patch path now
  // refuses to produce it (test-terminal-status-owner pins that refusal).
  const registry = readWorkers(project);
  registry.workers["w-terminal-unstamped"].status = "closed";
  writeWorkers(registry, project);

  const result = await runTool({ action: "list-workers", cwd: project, fleet: true });
  const fleet = toolText(result);

  const rows = rowLines(fleet, "w-terminal-unstamped");
  assert.equal(rows.length, 1, `a terminal row must not be filtered out of the live listing\n${fleet}`);
  assert.match(rows[0], /status=closed/, fleet);
  assert.match(rows[0], /terminal-unstamped$/, `the row must carry the mark\n${fleet}`);
  const escaped = project.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(
    fleet,
    new RegExp(
      `^terminal-unstamped: w-terminal-unstamped at ${escaped} \\(closed\\)\\. A terminal status with no closedAt, so the closedAt rule counts them live\\.$`,
      "m",
    ),
    fleet,
  );
  assert.doesNotMatch(rowLines(fleet, "w-in-flight")[0], /terminal-unstamped/, fleet);
  assert.deepEqual(
    result.details.fleet.terminalUnstamped
      .filter((row) => row.workerId === "w-terminal-unstamped")
      .map((row) => [row.workerId, row.project, row.status]),
    [["w-terminal-unstamped", project, "closed"]],
  );
});

// ── 4b. a stranded row a collision would hide ───────────────────────────

test("a stranded row held back by an id collision is still named with its project", async () => {
  const own = freshProject();
  const other = freshProject();
  await register(own, "w-ghost", { spec: "impl" });
  await register(other, "w-ghost", { spec: "research" });

  // The other project's copy is the stranded shape; the own copy is live, so
  // the printed row is the live one and the stranded row would vanish with the
  // duplicate unless the listing reads the whole population.
  const registry = readWorkers(other);
  registry.workers["w-ghost"].status = "closed";
  writeWorkers(registry, other);

  const result = await runTool({ action: "list-workers", cwd: own, fleet: true });
  const fleet = toolText(result);

  assert.equal(rowLines(fleet, "w-ghost").length, 1, fleet);
  assert.match(rowLines(fleet, "w-ghost")[0], /spec=impl/, `the caller's live row is the one printed\n${fleet}`);
  assert.match(
    fleet,
    new RegExp(`w-ghost at ${other.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(closed\\)`),
    `the held-back row must still be named\n${fleet}`,
  );
  assert.deepEqual(
    result.details.fleet.terminalUnstamped
      .filter((row) => row.workerId === "w-ghost")
      .map((row) => [row.workerId, row.project, row.status]),
    [["w-ghost", other, "closed"]],
  );
  assert.equal(
    result.details.fleet.rows > result.details.fleet.printed,
    true,
    `the header must report both populations: ${JSON.stringify(result.details.fleet)}`,
  );
});

// ── 5. the existing options compose ────────────────────────────────────────

test("includeClosed and includeStats read the fleet, not one registry", async () => {
  const project = freshProject();
  const other = freshProject();
  const seat = join(FAKE_HOME, "seat-session.jsonl");
  writeFileSync(seat, "", "utf-8");

  await register(project, "w-finished", { outputFile: join(project, "out.md") });
  await register(other, "w-elsewhere");
  const closeParams = {
    action: "close-worker",
    workerId: "w-finished",
    outcome: "closed",
    cwd: project,
  };

  // With the launch-time role marker set, production refuses the close as the
  // worker's own and writes nothing.
  const roleBefore = process.env.BRAID_SESSION_ROLE;
  await withSessionRole("worker", async () => {
    await assert.rejects(
      () => runTool(closeParams, contextFor(seat)),
      /may not close its own row - the caller runs with the worker role marker/,
    );
  });
  assert.equal(
    readWorkers(project).workers["w-finished"].closedAt,
    null,
    "a refused close leaves the row live",
  );

  // The same close without the marker is a seat close, and it stamps the row.
  const closed = await withSessionRole(undefined, () => runTool(closeParams, contextFor(seat)));
  assert.equal(readWorkers(project).workers["w-finished"].closedAt !== null, true, toolText(closed));
  assert.equal(process.env.BRAID_SESSION_ROLE, roleBefore, "the marker is restored");

  const live = toolText(await runTool({ action: "list-workers", cwd: project, fleet: true }));
  assert.doesNotMatch(live, /w-finished/, `a closed row needs includeClosed\n${live}`);
  assert.match(live, /w-elsewhere/, live);

  const all = toolText(
    await runTool({ action: "list-workers", cwd: project, fleet: true, includeClosed: true }),
  );
  assert.equal(rowLines(all, "w-finished").length, 1, all);
  assert.match(rowLines(all, "w-finished")[0], /closed=/, all);

  const stats = await runTool({
    action: "list-workers",
    cwd: project,
    fleet: true,
    includeClosed: true,
    includeStats: true,
  });
  assert.match(toolText(stats), /^stats: closed=\d+\/\d+ completed=\d+ \(/m, toolText(stats));
  assert.match(toolText(stats), /spawn->result:/, toolText(stats));
  assert.ok(stats.details.stats, "the stats block must travel in details");
  assert.equal(stats.details.fleet.rows >= 2, true, JSON.stringify(stats.details.fleet));
});
