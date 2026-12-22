/**
 * `set_tool_profile`'s directCallError answer.
 *
 * WHY THIS EXISTS:
 *   pi 1.11 adds ToolDefinition.directCallError: the text the model reads when
 *   it directly calls a tool the turn does not declare, instead of the bare
 *   "Tool <name> not found". A deferred braid tool is registered and callable
 *   from codemode but not declared until `tool_search` loads it; without an
 *   answer the model retries blind. The tool definition must carry the helper,
 *   and the helper must stay silent when the loop already has an answer or the
 *   name is not pi's to explain.
 *
 * WHAT THIS GATES:
 *   - undefined for a name in `loadout.declared` (the turn can still activate
 *     it mid-batch);
 *   - undefined for an unknown name and for a name that is not callable;
 *   - undefined for a codemode-only tool (pi's own codemode tool answers);
 *   - the concrete tool_search / set_tool_profile text for a deferred tool;
 *   - the registered definition carries the helper.
 *
 * Run: node test/runtime/core/test-tool-direct-call-error.mjs
 * (built first: npm run build)
 */

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_DIST = join(HERE, "..", "..", "..", "dist");

const { createSetToolProfileTool, setToolProfileDirectCallError } = await import(
  `file://${join(REPO_DIST, "extensions", "context-management", "tool.js")}`
);

function fakeLoadout({ declared = [], callable = [], registered = [], exposures = {} } = {}) {
  return {
    declared: declared.map((name) => ({ name })),
    callable: callable.map((name) => ({ name })),
    registered: registered.map((name) => ({ name })),
    getExposure: (name) => exposures[name] ?? "direct",
    getNamespace: () => undefined,
    getPromptGuidelines: () => [],
  };
}

test("declared, unknown and uncallable names get no answer", () => {
  const loadout = fakeLoadout({
    declared: ["read"],
    callable: ["read", "deferred_tool"],
    registered: ["read", "deferred_tool", "inactive_direct"],
    exposures: { read: "direct", deferred_tool: "deferred", inactive_direct: "direct" },
  });

  assert.equal(setToolProfileDirectCallError("read", loadout), undefined);
  assert.equal(setToolProfileDirectCallError("unknown_tool", loadout), undefined);
  assert.equal(setToolProfileDirectCallError("inactive_direct", loadout), undefined);
});

test("a codemode-only tool is left to pi's codemode tool message", () => {
  const loadout = fakeLoadout({
    callable: ["codemode_tool"],
    registered: ["codemode_tool"],
    exposures: { codemode_tool: "codemode" },
  });

  assert.equal(setToolProfileDirectCallError("codemode_tool", loadout), undefined);
});

test("a registered deferred tool gets the tool_search and set_tool_profile text", () => {
  const loadout = fakeLoadout({
    callable: ["deferred_tool"],
    registered: ["deferred_tool"],
    exposures: { deferred_tool: "deferred" },
  });

  const text = setToolProfileDirectCallError("deferred_tool", loadout);
  assert.equal(typeof text, "string");
  assert.match(text, /deferred_tool/);
  assert.match(text, /tool_search/);
  assert.match(text, /set_tool_profile/);
  assert.match(text, /deferred/);
});

test("the set_tool_profile definition carries the helper", () => {
  const definition = createSetToolProfileTool({});
  assert.equal(definition.directCallError, setToolProfileDirectCallError);
});
