/**
 * Test: orchestrator worker registry — CRUD, atomic writes, request identity.
 *
 * Pins the registry contract from the subagent-contract design (§2.2):
 * 1. Per-project file resolution: workers.json sits beside locks.json under
 * ~/.pi/agent/braid/projects/<sanitized-cwd>/.
 * 2. registerWorker writes a complete handle (null-able pane/workspace/
 * session/output fields, empty gates, the derived (workerId, step) request id,
 * no checkpoint): a retried admission of the same request reuses the live
 * entry that request already admitted, while a different request — or the same
 * request describing different work — is refused with both ids named.
 * 3. updateWorker merges handle fields and refreshes lastSeenAt; a closed
 * entry can be rolled over by re-registering (the closed record is replaced).
 * 4. closeWorker stamps a terminal outcome + closedAt + gate evidence: a
 * completed close without gates and malformed gate entries are refused
 * before any write, and first close wins.
 * 5. Persistence is atomic (no temp litter) with mode 0600; a corrupt or
 * missing file reads as an empty registry, never throws.
 * 6. Without an explicit cwd, a worker registered under another project is
 * still located by scanning project registries (parent runs in its own
 * workspace while the registry lives under the target repo).
 * 7. Effect evidence for a terminal completion: a completed close with none
 * of a fresh output file (mtime not before spawnedAt), a branch advance or
 * recorded merge, and a passing gate is flagged `no effect evidence` in both
 * the close result and the check verdict, advisory and non-blocking; each
 * evidence kind alone suppresses the flag, and a non-completed close carries
 * no flag at all.
 *
 * The second half pins the check-worker verdict (§2.2 result-location
 * contract): completed requires an existing output file plus a parseable
 * result schema within the last three assistant messages of the worker
 * session (impl spec also requires a commit on the worker branch); a live
 * done/idle status with missing evidence is false-done, never completed.
 * The lifecycle actions (spawn/register/update/check/list/close) are driven
 * through the real registered tool with a fake ExtensionAPI:
 * - spawn-worker registers a complete entry before reporting a worker ready,
 *   and mutates nothing (no branch, no locks) when spec/outputFile are absent;
 * - update-worker persists branch/files patches and check-worker counts the
 *   commits on the patched branch;
 * - close-worker releases the worker's locks;
 * - check-worker falls back to the branch on the worker's lock rows when the
 *   registry entry's own branch is null;
 * - a result block one or two assistant messages back still validates, with
 *   the offset reported; none within the window does not.
 *
 * Hermetic: HOME is redirected to a temp dir BEFORE the dist imports
 * (os.homedir() reads $HOME on POSIX), so the real ~/.pi/agent is untouched.
 *
 * Run: node test/runtime/lib/test-worker-registry.mjs (after npm run build)
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "workers-registry-"));
process.env.HOME = FAKE_HOME;

await import("../../../dist/lib/config/braid-paths.js");
await import("../../../dist/lib/orchestrator/index.js");
await import("../../../dist/lib/orchestrator/workers.js");
const { default: orchestratorExtension } =
  await import("../../../dist/extensions/orchestrator/index.js");

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  [ok] ${name}`);
  } catch (error) {
    failed++;
    console.log(`  [fail] ${name}: ${error.message}`);
  }
}

async function testAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [ok] ${name}`);
  } catch (error) {
    failed++;
    console.log(`  [fail] ${name}: ${error.message}`);
  }
}

const fakePi = {
  tools: [],
  registerTool(definition) {
    this.tools.push(definition);
  },
  on() {},
};
orchestratorExtension(fakePi);
const orchestrateTool = fakePi.tools.find((tool) => tool.name === "orchestrate");
const runTool = (params) =>
  orchestrateTool.execute("call-1", params, new AbortController().signal, undefined, undefined);
const toolText = (result) => result.content[0].text;

const { registerCoreTests } = await import("./test-worker-registry/tests-core.mjs");
const { registerRegistryTests } = await import("./test-worker-registry/tests-registry.mjs");
const { registerVerdictTests } = await import("./test-worker-registry/tests-verdict.mjs");
const { registerToolActionTests } = await import("./test-worker-registry/tests-tool-actions.mjs");
const { registerToolLifecycleTests } = await import("./test-worker-registry/tests-tool-lifecycle.mjs");

console.log("worker registry test\n");

async function main() {
  registerCoreTests({ test });
  registerRegistryTests({ test });
  registerVerdictTests({ test });
  await registerToolActionTests({ testAsync, runTool, toolText });
  await registerToolLifecycleTests({ testAsync, runTool, toolText });
  console.log(`\n📊 Results: ${passed} passed, ${failed} failed`);
  process.exitCode = failed > 0 ? 1 : 0;
}

await main();
