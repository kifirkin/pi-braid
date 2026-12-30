/**
 * Semantic memory write gate.
 *
 * Long-term memory is for cross-session knowledge; session-local status logs,
 * open goals and transient provider errors stay in scratchpad or episodes.
 *
 * Pins:
 *   - timestamped status/goal logs are refused with a scratchpad redirect;
 *   - an explicit ttl or standing/owner-directive tag allows them;
 *   - transient provider errors without a reusable mechanism are refused with
 *     an episodic redirect, while a root-cause error still stores;
 *   - an unscoped goal is refused, a standing goal stores, and updating an
 *     open goal without supersedes returns an advisory warning;
 *   - shouldStore no longer blanket-accepts goal or transient error content;
 *   - the tool returns a non-throwing clean refusal result.
 *
 * Run: node test/runtime/memory/test-semantic-memory-gate.mjs
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FAKE_ROOT = mkdtempSync(join(tmpdir(), "semantic-gate-test-"));
process.env.HOME = FAKE_ROOT;
process.env.BRAID_HOME = join(FAKE_ROOT, ".pi", "agent", "braid");
mkdirSync(join(process.env.BRAID_HOME, "memory"), { recursive: true });

const {
  classifySemanticMemory,
  isSessionLocalOrTransientContent,
} = await import("../../../dist/lib/memory/semantic-gate.js");
const { shouldStore } = await import("../../../dist/lib/memory/lifecycle.js");
const { CognitiveMemory } = await import("../../../dist/lib/memory/index.js");
const { semanticMemoryFilePath } = await import("../../../dist/lib/config/braid-paths.js");
const { createMemoryStoreTool } = await import(
  "../../../dist/extensions/memory/memory-agent-bridge/memory-store-tool.js"
);

const STORE_PATH = semanticMemoryFilePath();
assert.ok(STORE_PATH.startsWith(FAKE_ROOT), `store escaped the tmp root: ${STORE_PATH}`);
process.on("exit", () => rmSync(FAKE_ROOT, { recursive: true, force: true }));

const STATUS_GOAL =
  "Shipped & live verified (2026-12-30 ~05:45 MSK): deployment in flight, next steps monitor PID 4321.";
const TRANSIENT_ERROR =
  "Provider request failed with 403 quota exhausted during the last run; retry tomorrow.";
const ROOT_CAUSE_ERROR =
  "Root cause of the import crash: the parser reads the cache before the writer flushes, so stale rows win.";

describe("semantic memory gate classifier", () => {
  it("rejects a timestamped status goal and redirects to scratchpad", () => {
    const decision = classifySemanticMemory(STATUS_GOAL, "goal");
    assert.equal(decision.allowed, false);
    assert.equal(decision.suggestedType, "scratchpad");
    assert.match(decision.reason, /status log/i);
    assert.match(decision.redirect, /scratchpad/);
    assert.equal(isSessionLocalOrTransientContent(STATUS_GOAL, "goal"), true);
  });

  it("rejects a status log written as insight too", () => {
    const decision = classifySemanticMemory(STATUS_GOAL, "insight");
    assert.equal(decision.allowed, false);
    assert.equal(decision.suggestedType, "scratchpad");
  });

  it("allows status content only with explicit durability", () => {
    assert.equal(classifySemanticMemory(STATUS_GOAL, "goal", { ttl: 60_000 }).allowed, true);
    assert.equal(
      classifySemanticMemory(STATUS_GOAL, "goal", { tags: ["standing"] }).allowed,
      true,
    );
    assert.equal(
      classifySemanticMemory(STATUS_GOAL, "goal", { tags: ["owner-directive"] }).allowed,
      true,
    );
  });

  it("rejects a transient provider error and redirects to episodic", () => {
    const decision = classifySemanticMemory(TRANSIENT_ERROR, "error");
    assert.equal(decision.allowed, false);
    assert.equal(decision.suggestedType, "episodic");
    assert.match(decision.reason, /transient/i);
    assert.match(decision.redirect, /episodic/);
  });

  it("rejects bare transport errors and quota strings", () => {
    for (const content of ["socket hang up", "connection error on the provider call", "quota exhausted", "insufficient balance"]) {
      assert.equal(
        classifySemanticMemory(content, "error").allowed,
        false,
        `expected refusal for: ${content}`,
      );
    }
  });

  it("allows a root-cause error with a reusable mechanism", () => {
    assert.equal(classifySemanticMemory(ROOT_CAUSE_ERROR, "error").allowed, true);
  });

  it("allows reusable patterns, fixes, constraints, facts and insights", () => {
    const samples = [
      ["pattern", "Pattern: route handlers validate input before touching the database."],
      ["insight", "Constraint: build gates require a clean worktree before every commit."],
      ["procedural", "Procedure: run the placement check after staging new files."],
      ["semantic", "Codebase fact: the session store writes through a merge-on-write path."],
      ["preference", "Prefer small focused commits over one large mixed change."],
    ];
    for (const [type, content] of samples) {
      assert.equal(
        classifySemanticMemory(content, type).allowed,
        true,
        `expected allowed: ${type}`,
      );
    }
  });

  it("rejects an unscoped goal and allows a standing goal", () => {
    assert.equal(classifySemanticMemory("Ship the migration by Friday", "goal").allowed, false);
    assert.equal(
      classifySemanticMemory("Ship the migration by Friday", "goal", { tags: ["standing"] }).allowed,
      true,
    );
  });

  it("warns when updating an open goal without supersedes", () => {
    const existing = [
      {
        id: "goal-1",
        type: "goal",
        content: "Old goal text",
        tags: [],
        timestamp: 1,
        accessCount: 0,
        lastAccessed: 1,
        importance: 0.5,
        utility: 0.5,
      },
    ];
    const warned = classifySemanticMemory("New standing goal text", "goal", {
      tags: ["standing"],
      existingMemories: existing,
    });
    assert.equal(warned.allowed, true);
    assert.equal(
      warned.warning,
      "Updating an open goal: pass supersedes to retire the prior goal",
    );
    const retired = classifySemanticMemory("New standing goal text", "goal", {
      tags: ["standing"],
      supersedes: ["goal-1"],
      existingMemories: existing,
    });
    assert.equal(retired.warning, undefined);
  });

  it("shouldStore no longer blanket-accepts goal or transient error", () => {
    assert.equal(shouldStore(STATUS_GOAL, "goal", []), false);
    assert.equal(shouldStore(TRANSIENT_ERROR, "error", []), false);
    assert.equal(shouldStore(ROOT_CAUSE_ERROR, "error", []), true);
    assert.equal(shouldStore("goal status update", "goal", [], { ttl: 60_000 }), true);
  });

  it("the memory store rejects transient errors through shouldStore", async () => {
    rmSync(STORE_PATH, { force: true });
    const memory = new CognitiveMemory();
    await assert.rejects(
      () => memory.store(TRANSIENT_ERROR, "error"),
      /Duplicate or low-utility content/,
    );
  });
});

describe("memory_store tool refusal and warning", () => {
  function makeTool(goals = []) {
    const calls = [];
    const memory = {
      getByType: (type) => (type === "goal" ? goals : []),
      getByIdSync: () => undefined,
      findExactDuplicate: () => undefined,
      store: async (content, type, options) => {
        calls.push({ content, type, options });
        return { id: "mem_ok" };
      },
      findCrossProjectConflicts: () => [],
    };
    return { tool: createMemoryStoreTool(memory, null, () => {}), calls };
  }

  it("returns a clean refusal for a status goal without storing", async () => {
    const { tool, calls } = makeTool();
    const result = await tool.execute(
      "1",
      { content: STATUS_GOAL, memoryType: "goal" },
      null,
      null,
      { cwd: FAKE_ROOT },
    );
    assert.equal(calls.length, 0, "nothing reached the store");
    assert.equal(result.details.stored, false);
    assert.equal(result.details.suggestedType, "scratchpad");
    assert.match(result.content[0].text, /Not stored:/);
    assert.match(result.content[0].text, /scratchpad/);
  });

  it("returns an episodic redirect for a transient error without storing", async () => {
    const { tool, calls } = makeTool();
    const result = await tool.execute(
      "2",
      { content: TRANSIENT_ERROR, memoryType: "error" },
      null,
      null,
      { cwd: FAKE_ROOT },
    );
    assert.equal(calls.length, 0);
    assert.equal(result.details.stored, false);
    assert.equal(result.details.suggestedType, "episodic");
  });

  it("stores a genuine pattern and a durable goal, warning on the open goal", async () => {
    const { tool, calls } = makeTool([
      {
        id: "old_goal",
        type: "goal",
        content: "Old standing goal",
        supersededBy: undefined,
      },
    ]);
    const pattern = await tool.execute(
      "3",
      { content: "Pattern: validate input before writing to the shared store.", memoryType: "pattern" },
      null,
      null,
      { cwd: FAKE_ROOT },
    );
    assert.equal(pattern.details.stored, true);
    const goal = await tool.execute(
      "4",
      {
        content: "New standing goal for the next session",
        memoryType: "goal",
        tags: ["standing"],
      },
      null,
      null,
      { cwd: FAKE_ROOT },
    );
    assert.equal(goal.details.stored, true);
    assert.equal(
      goal.details.warning,
      "Updating an open goal: pass supersedes to retire the prior goal",
    );
    assert.equal(calls.length, 2);
  });
});
