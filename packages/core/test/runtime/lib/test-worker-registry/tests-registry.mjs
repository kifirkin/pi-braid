/**
 * Registry persistence, cross-project lookup, status/outcome parsing and result
 * schema cases. Exports a registration factory and asserts nothing on its own.
 */

import { strict as assert } from "node:assert";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const {
  WORKER_REGISTRY_VERSION,
  parseWorkerStatus,
  parseWorkerOutcome,
  readWorkers,
  writeWorkers,
  registerWorker,
  updateWorker,
  closeWorker,
  validateResultSchema,
  locateResultSchema,
} = await import("../../../../dist/lib/orchestrator/workers.js");
import {
  freshProject,
  registryFile,
  writeSession,
  assistantTurn,
  resultBlock,
  fencedJson,
} from "./helpers.mjs";

export function registerRegistryTests({ test }) {
  // ── Persistence hygiene ─────────────────────────────────────────────���───────

  test("registry writes are atomic (no temp litter) and mode 0600", () => {
    const project = freshProject();
    registerWorker({ workerId: "w10", spec: "impl", cwd: project }, project);
    updateWorker("w10", { status: "working" }, project);
    closeWorker("w10", "error", [], project);

    const file = registryFile(project);
    assert.ok(existsSync(file), "registry file exists");
    const leftovers = readdirSync(dirname(file)).filter((name) => name.includes(".tmp-"));
    assert.deepEqual(leftovers, [], "no temp files left behind");
    assert.equal(statSync(file).mode & 0o777, 0o600, "registry file is owner-only");
  });

  test("a missing or corrupt registry reads as empty, never throws", () => {
    const project = freshProject();
    assert.deepEqual(readWorkers(project), { version: WORKER_REGISTRY_VERSION, workers: {} });

    const file = registryFile(project);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "{ not json", "utf-8");
    assert.deepEqual(readWorkers(project), { version: WORKER_REGISTRY_VERSION, workers: {} });

    writeFileSync(file, JSON.stringify({ version: 1, workers: null }), "utf-8");
    assert.deepEqual(readWorkers(project), { version: WORKER_REGISTRY_VERSION, workers: {} });

    const result = registerWorker({ workerId: "w11", spec: "impl", cwd: project }, project);
    assert.equal(result.ok, true, "registration heals a corrupt file");
    assert.equal(JSON.parse(readFileSync(file, "utf-8")).workers.w11.status, "admitted");
  });

  test("writeWorkers persists an explicit registry", () => {
    const project = freshProject();
    const registry = {
      version: WORKER_REGISTRY_VERSION,
      workers: {},
    };
    writeWorkers(registry, project);
    assert.deepEqual(readWorkers(project), registry);
  });

  // ── Lookup without an explicit cwd ──────────────────────────────────────────

  test("a worker is located across project registries when cwd is omitted", () => {
    const project = freshProject();
    registerWorker({ workerId: "w12", spec: "impl", cwd: project }, project);

    const updated = updateWorker("w12", { status: "working" });
    assert.ok(updated, "located without cwd");
    assert.equal(updated.status, "working");
    assert.equal(
      readWorkers(project).workers.w12.status,
      "working",
      "the write landed in the worker's own registry",
    );

    const closed = closeWorker("w12", "completed", [{ cmd: "npm test", exit: 0 }], project);
    assert.equal(closed.status, "completed");
  });

  // ── Status / outcome parsing ────────────────────────────────────────────────

  test("parseWorkerStatus and parseWorkerOutcome accept the vocabulary, reject the rest", () => {
    assert.equal(parseWorkerStatus("false-done"), "false-done");
    assert.equal(parseWorkerStatus(" admitted "), "admitted");
    assert.throws(() => parseWorkerStatus("bogus"), /Unknown worker status/);

    assert.equal(parseWorkerOutcome("completed"), "completed");
    assert.throws(() => parseWorkerOutcome("working"), /Unknown worker outcome/);
  });

  // ── Result schema ───────────────────────────────────────────────────────────

  test("validateResultSchema: a fenced block in the last assistant message is valid", () => {
    const dir = freshProject();
    const file = writeSession(dir, [assistantTurn("progress"), assistantTurn(resultBlock())]);
    assert.equal(validateResultSchema(file), true);
  });

  test("validateResultSchema: only the last assistant message counts at offset 0", () => {
    const dir = freshProject();
    const file = writeSession(dir, [assistantTurn("progress"), assistantTurn(resultBlock())]);
    assert.equal(validateResultSchema(file), true);
    assert.equal(locateResultSchema(file).messageOffset, 0, "terminal block sits at offset 0");
  });

  test("locateResultSchema: a block one message back validates and reports offset 1", () => {
    const dir = freshProject();
    const file = writeSession(dir, [
      assistantTurn("progress"),
      assistantTurn(resultBlock()),
      assistantTurn("All done — wrapping up."),
    ]);
    const located = locateResultSchema(file);
    assert.ok(located, "a near-terminal block still validates");
    assert.equal(located.messageOffset, 1, "the block was the second-to-last assistant message");
    assert.equal(validateResultSchema(file), true);
  });

  test("locateResultSchema: no block within the last 3 assistant messages is invalid", () => {
    const dir = freshProject();
    const file = writeSession(dir, [
      assistantTurn(resultBlock()),
      assistantTurn("a"),
      assistantTurn("b"),
      assistantTurn("c"),
    ]);
    assert.equal(locateResultSchema(file), null, "the block is the 4th assistant message back");
    assert.equal(validateResultSchema(file), false);
  });

  test("validateResultSchema: bare JSON accepted; malformed or incomplete blocks rejected", () => {
    const dir = freshProject();
    const bare = writeSession(dir, [
      assistantTurn(
        JSON.stringify({ worker: "w", spec: "impl", status: "completed", output_file: "/tmp/x.md" }),
      ),
    ]);
    assert.equal(validateResultSchema(bare), true);

    const malformed = writeSession(dir, [assistantTurn(fencedJson("{ not json"))]);
    assert.equal(validateResultSchema(malformed), false);

    const incomplete = writeSession(dir, [
      assistantTurn(fencedJson(JSON.stringify({ worker: "w", status: "completed" }))),
    ]);
    assert.equal(validateResultSchema(incomplete), false);
  });

  test("validateResultSchema: missing sessions and non-assistant turns are invalid", () => {
    assert.equal(validateResultSchema(null), false);
    assert.equal(validateResultSchema(join(freshProject(), "absent.jsonl")), false);
    const dir = freshProject();
    const file = writeSession(dir, [
      {
        type: "message",
        message: { role: "user", content: [{ type: "text", text: resultBlock() }] },
      },
    ]);
    assert.equal(validateResultSchema(file), false);
  });

}
