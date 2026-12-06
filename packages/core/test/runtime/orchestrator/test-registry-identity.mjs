/**
 * Test: one worker, one registry key.
 *
 * A registry is addressed by a project key derived from a cwd. Two spellings
 * of one directory (a symlink and its target) derive two keys whenever the
 * directory is not on disk at the moment the key is read, so one worker could
 * own two rows: one under each spelling, closed independently, and an
 * id-addressed action could resolve the wrong one.
 *
 * 1. A row admitted under a spelling that did not resolve yet is still found -
 *    and closed in place - once the same path resolves. Asserted: exactly one
 *    registry file holds the worker afterwards, and it is the file the row was
 *    admitted into (read directly, not through the merged view).
 * 2. An id-addressed action given a cwd that does not exist is refused, naming
 *    the path, and the row it would otherwise have reached is untouched.
 *
 * Hermetic: HOME is redirected to a temp dir before the dist imports, so the
 * real braid tree is never read or written.
 *
 * Run: node test/runtime/orchestrator/test-registry-identity.mjs (after npm run build)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "registry-identity-home-"));
process.env.HOME = FAKE_HOME;
delete process.env.BRAID_HOME;

const { BRAID_DIR } = await import("../../../dist/lib/config/braid-paths.js");
const { registerWorker, closeWorker, updateWorker, checkWorker, readWorkers } = await import(
  "../../../dist/lib/orchestrator/workers.js"
);

/** Registry files under the fake home that hold a row for this worker id. */
function registryFilesHolding(workerId) {
  const projects = join(BRAID_DIR, "projects");
  if (!existsSync(projects)) return [];
  const holders = [];
  for (const name of readdirSync(projects)) {
    const file = join(projects, name, "workers.json");
    if (!existsSync(file)) continue;
    if (readFileSync(file, "utf-8").includes(`"${workerId}"`)) holders.push(file);
  }
  return holders;
}

/** A fresh directory outside every other test's tree. */
function freshRoot() {
  return mkdtempSync(join(tmpdir(), "registry-identity-"));
}

test("two spellings of one directory land on one registry key", () => {
  // The symlink is a second spelling of `real`; its target is one directory.
  const base = freshRoot();
  const real = join(base, "real");
  mkdirSync(real);
  const link = join(base, "link");
  symlinkSync(real, link);

  // The worktree path does not exist yet: the key can only be lexical.
  const workerDir = join(link, "wt");
  registerWorker({ workerId: "w-one-key", spec: "impl", cwd: workerDir }, workerDir);
  const admitted = registryFilesHolding("w-one-key");
  assert.equal(admitted.length, 1, "admitted once");
  const admittedFile = admitted[0];
  assert.ok(
    admittedFile.includes("link-wt"),
    `the unresolved spelling keyed the row: ${admittedFile}`,
  );

  // The directory appears; the same path now resolves to the target.
  mkdirSync(workerDir);

  const closed = closeWorker("w-one-key", "closed", undefined, workerDir);
  assert.equal(closed?.status, "closed", "the row was found and closed");

  // One worker, one row: the close wrote back to the file that held it rather
  // than copying the row into the now-resolvable spelling's registry.
  const holders = registryFilesHolding("w-one-key");
  assert.deepEqual(holders, [admittedFile], "the row stayed in its own registry");

  // The row itself is the one that changed, not a copy: the file read directly
  // carries the close.
  const direct = JSON.parse(readFileSync(admittedFile, "utf-8"));
  assert.equal(direct.workers["w-one-key"].status, "closed");
  assert.equal(readWorkers(workerDir).workers["w-one-key"].status, "closed");
});

test("an id-addressed action refuses a cwd that does not exist", () => {
  const project = freshRoot();
  registerWorker({ workerId: "w-missing-cwd", spec: "impl", cwd: project }, project);

  const missing = join(project, "does-not-exist");
  const refusal = (call) => {
    assert.throws(call, (error) => error.message.includes(missing));
  };
  // Every id-addressed action that takes a cwd: close, update, check.
  refusal(() => closeWorker("w-missing-cwd", "closed", undefined, missing));
  refusal(() => updateWorker("w-missing-cwd", { status: "working" }, missing));
  refusal(() => checkWorker("w-missing-cwd", { cwd: missing }));

  // The row the call would have reached through the stale spelling is untouched.
  const entry = readWorkers(project).workers["w-missing-cwd"];
  assert.equal(entry.status, "admitted");
  assert.equal(entry.closedAt, null);
});
