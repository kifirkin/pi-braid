/**
 * The `"full"` profile survives profile assertions and bad state never escapes
 * a lifecycle hook.
 *
 * WHY THIS EXISTS:
 *   `set_tool_profile profile=full` activated every registered tool and stored
 *   `currentProfile() === "full"`, but `resolveProfile` only knew the curated
 *   `PROFILES` table. The next turn's `before_agent_start` called
 *   `assertProfile`, which resolved `"full"` and threw "Unknown tool profile"
 *   through pi-core's run preparation, breaking every later turn.
 *
 * WHAT THIS GATES:
 *   - switching to `"full"` through the real tool records the profile and the
 *     real registered `before_agent_start` handler resolves it without throwing;
 *   - drift after `"full"` is restored by the handler unless the operator chose
 *     the active set by hand;
 *   - `"full"` round-trips with curated profiles and `subagent` stays active;
 *   - an unresolvable profile in state is cleared with no throw and no
 *     `setActiveTools` write, even when the operator chose the tools.
 *
 * Run: node test/runtime/core/test-tool-profile-full-assert.mjs
 * (built first: npm run build)
 */

import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_DIST = join(HERE, "..", "..", "..", "dist");

const AGENT_DIR = mkdtempSync(join(tmpdir(), "tool-profile-full-agent-"));
const CWD = mkdtempSync(join(tmpdir(), "tool-profile-full-cwd-"));
mkdirSync(AGENT_DIR, { recursive: true });
mkdirSync(CWD, { recursive: true });
const OLD_AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
const OLD_HOME = process.env.HOME;
process.env.HOME = AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;

const extensionMod = await import(
  `file://${join(REPO_DIST, "extensions", "context-management", "index.js")}`
);
const stateMod = await import(
  `file://${join(REPO_DIST, "extensions", "context-management", "state.js")}`
);
const { default: contextManagementExtension } = extensionMod;
const { setCurrentProfile } = stateMod;

const TOOL_NAMES = [
  "set_tool_profile",
  "tool_search",
  "read",
  "write",
  "edit",
  "bash",
  "run",
  "grep",
  "find",
  "ls",
  "think",
  "verify",
  "finalize",
  "scratchpad",
  "memory",
  "subagent",
  "fetch_content",
  "hypothesize",
  "explore_paths",
  "conflict_qa",
  "browser_navigate",
  "browser_snapshot",
  "browser_eval",
  "browser_screenshot",
  "describe_image",
  "codebase",
  "file_diff",
  "orchestrate",
];

function writeSettings(settings) {
  writeFileSync(join(AGENT_DIR, "settings.json"), JSON.stringify(settings ?? {}));
}

/** Minimal ExtensionAPI double that captures handlers, tools and writes. */
function makePi() {
  const handlers = new Map();
  const tools = new Map();
  let active = [...TOOL_NAMES];
  const writes = [];
  const pi = {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool(definition) {
      tools.set(definition.name, definition);
    },
    getAllTools: () => TOOL_NAMES.map((name) => ({ name })),
    getActiveTools: () => [...active],
    setActiveTools(names) {
      active = [...names];
      writes.push([...names]);
    },
    sendMessage() {},
    sendUserMessage() {},
    appendEntry() {},
  };
  contextManagementExtension(pi);
  const beforeAgentStart = handlers.get("before_agent_start") ?? [];
  assert.ok(beforeAgentStart.length > 0, "before_agent_start handler is registered");
  return {
    pi,
    tool: tools.get("set_tool_profile"),
    writes,
    active: () => [...active],
    setActive: (names) => pi.setActiveTools(names),
    fireBeforeAgentStart: async () => {
      for (const handler of beforeAgentStart) await handler({}, {});
    },
  };
}

const callTool = (tool, profile) =>
  tool.execute("switch", { profile }, undefined, undefined, undefined);

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(` [v] ${name}`);
    passed++;
  } catch (e) {
    console.log(` [x] ${name}: ${e.message}`);
    failed++;
  }
}

console.log("=== tool profile full assertion ===\n");

try {
  await test("set_tool_profile full then before_agent_start does not throw", async () => {
    writeSettings({});
    const h = makePi();
    assert.ok(h.tool?.execute, "set_tool_profile is registered");
    await callTool(h.tool, "full");
    assert.equal(extensionMod._currentProfile, "full", "full is remembered");
    assert.deepEqual(h.active().sort(), [...TOOL_NAMES].sort(), "full activates every tool");
    await h.fireBeforeAgentStart();
    assert.deepEqual(h.active().sort(), [...TOOL_NAMES].sort(), "assertion leaves full intact");
  });

  await test("drift after full is restored by before_agent_start", async () => {
    writeSettings({});
    const h = makePi();
    await callTool(h.tool, "full");
    h.setActive(["read"]);
    assert.deepEqual(h.active(), ["read"], "precondition: drifted");
    await h.fireBeforeAgentStart();
    assert.deepEqual(
      h.active().sort(),
      [...TOOL_NAMES].sort(),
      "full tools are restored after a rebuild narrowed them",
    );
  });

  await test("operator-chosen tools outrank restoring full, without throwing", async () => {
    writeSettings({ braid: { contrib: { _global: { enabled: ["read"] } } } });
    const h = makePi();
    await callTool(h.tool, "full");
    h.setActive(["read"]);
    const writesBefore = h.writes.length;
    await h.fireBeforeAgentStart();
    assert.deepEqual(h.active(), ["read"], "operator list is left alone");
    assert.equal(h.writes.length, writesBefore, "no write happens under operator choice");
  });

  await test("full round-trips with lean and deep and keeps subagent", async () => {
    writeSettings({});
    const h = makePi();
    for (const profile of ["full", "lean", "full", "deep"]) {
      await callTool(h.tool, profile);
      assert.equal(extensionMod._currentProfile, profile, `state is ${profile}`);
      await h.fireBeforeAgentStart();
      assert.ok(h.active().includes("subagent"), `subagent is active in ${profile}`);
      assert.ok(h.active().includes("set_tool_profile"), `switch is active in ${profile}`);
    }
  });

  await test("invalid profile state is cleared without throwing or writing tools", async () => {
    writeSettings({});
    const h = makePi();
    setCurrentProfile("bogus-profile");
    const writesBefore = h.writes.length;
    await h.fireBeforeAgentStart();
    assert.equal(extensionMod._currentProfile, null, "invalid profile is cleared");
    assert.equal(h.writes.length, writesBefore, "setActiveTools is not called on recovery");
    assert.deepEqual(h.active().sort(), [...TOOL_NAMES].sort(), "active tools are untouched");
  });

  await test("invalid profile state under operator choice still clears safely", async () => {
    writeSettings({ braid: { contrib: { _global: { enabled: ["read"] } } } });
    const h = makePi();
    h.setActive(["read"]);
    setCurrentProfile("bogus-profile");
    const writesBefore = h.writes.length;
    await h.fireBeforeAgentStart();
    assert.equal(extensionMod._currentProfile, null, "invalid profile is cleared");
    assert.equal(h.writes.length, writesBefore, "setActiveTools is not called");
    assert.deepEqual(h.active(), ["read"], "operator tools are untouched");
  });
} finally {
  rmSync(AGENT_DIR, { recursive: true, force: true });
  rmSync(CWD, { recursive: true, force: true });
  if (OLD_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = OLD_AGENT_DIR;
  if (OLD_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = OLD_HOME;
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
console.log("=== tool profile full assertion tests passed ===");
process.exit(0);
