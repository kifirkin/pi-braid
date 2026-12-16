/**
 * Shared harness for the fleet crash drill: the pass/fail counter, the
 * supervisor launcher and tracker, and the journal, world-file and wait
 * helpers every arm reads.
 */

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { openJournal } from "../../../../scripts/fleet/journal.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SUPERVISOR = resolve(HERE, "../../../../scripts/fleet/supervisor.mjs");
export const CLI = resolve(HERE, "../../../../scripts/fleet/cli.mjs");

let passed = 0;
let failed = 0;

export function check(name, condition, detail = "") {
  if (condition) {
    passed += 1;
    console.log(`  [ok] ${name}${detail ? ` (${detail})` : ""}`);
    return true;
  }
  failed += 1;
  console.log(`  [fail] ${name}${detail ? ` (${detail})` : ""}`);
  return false;
}

export const sleep = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));

export function freshRoot(label) {
  return mkdtempSync(join(tmpdir(), `fleet-${label}-`));
}

export function extensionPath() {
  if (process.env.PI_FLEET_EXTENSION) return process.env.PI_FLEET_EXTENSION;
  const home = process.env.HOME;
  if (!home) return null;
  const candidate = join(home, ".pi/agent/npm/node_modules/pi-braid-providers/index.ts");
  try {
    readFileSync(candidate);
    return candidate;
  } catch {
    return null;
  }
}

export const MODEL = process.env.PI_FLEET_MODEL ?? "opencode-go/deepseek-v4.1-flash";

/** The stub model's provider/model id, and the pid a killed supervisor leaves. */
export const STUB_MODEL_ID = "stub-1";
export const STUB_MODEL = `stub/${STUB_MODEL_ID}`;
export const DEAD_PID = 2_147_483_600;

const spawnedSupervisors = new Set();

/** Never leave a supervisor behind when an arm throws. */
export function killSpawned() {
  for (const child of spawnedSupervisors) {
    try {
      child.kill("SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  spawnedSupervisors.clear();
}

export function startSupervisor(root, extraArgs = []) {
  const logPath = join(root, "supervisor.log");
  const out = spawn(process.execPath, [SUPERVISOR, "--root", root, ...extraArgs], {
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  });
  // The log is rewritten on every chunk, not on exit: a supervisor killed by
  // the drill never reaches an exit handler, and its last words are the ones
  // worth reading.
  const chunks = [];
  const flush = () => writeFileSync(logPath, chunks.join(""));
  out.stdout.on("data", (chunk) => {
    chunks.push(chunk.toString("utf8"));
    flush();
  });
  out.stderr.on("data", (chunk) => {
    chunks.push(chunk.toString("utf8"));
    flush();
  });
  spawnedSupervisors.add(out);
  out.once("exit", () => spawnedSupervisors.delete(out));
  return out;
}

export async function waitFor(label, predicate, { timeoutMs = 20_000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label}`);
}

export function journalView(root) {
  const journal = openJournal(root, {});
  try {
    const nodes = journal.listNodes();
    return nodes.map((node) => {
      const turns = journal.turnsFor(node.node_id);
      const last = turns.at(-1) ?? null;
      return {
        node,
        turns,
        last,
        effects: last ? journal.effects(last.turn_id) : [],
        // Completed effects across every turn, which is what "no effect is
        // repeated" is actually about.
        allEffects: turns.flatMap((turn) => journal.effects(turn.turn_id)),
        asks: journal.openAsks(node.node_id),
        lease: journal.liveLease(node.node_id),
      };
    });
  } finally {
    journal.close();
  }
}

export function worldLines(path) {
  try {
    return readFileSync(path, "utf8").split("\n").filter(Boolean);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

export function addScriptedNode(root, { nodeId, charter, steps, worldFile }) {
  const journal = openJournal(root, { driver: "scripted" });
  try {
    const charterPath = join(root, `${nodeId}.charter.md`);
    writeFileSync(charterPath, charter);
    journal.addNode({
      nodeId,
      parentId: null,
      projectRoot: root,
      charterPath,
      driver: "scripted",
      driverConfig: { steps, worldFile },
    });
    return charterPath;
  } finally {
    journal.close();
  }
}

/** The arm's own tally, read by the entry point when it prints the summary. */
export function counts() {
  return { passed, failed };
}
