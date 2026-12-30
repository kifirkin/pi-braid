/**
 * Finalize auto-persist only explicitly durable learnings.
 *
 * A scratchpad learning stays session-local unless its scope tags it durable,
 * cross-session or standing. Before the gate, finalize wrote every unpersisted
 * learning into semantic memory bypassing model judgment.
 *
 * Run: node test/runtime/cognitive/test-finalize-durable-learnings.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "finalize-durable-"));
process.env.HOME = FAKE_HOME;
process.env.BRAID_HOME = join(FAKE_HOME, ".pi", "agent", "braid");
mkdirSync(join(process.env.BRAID_HOME, "scratchpads"), { recursive: true });
process.on("exit", () => rmSync(FAKE_HOME, { recursive: true, force: true }));

const { getExtensionState } = await import("../../../dist/lib/state/extension-state.js");
const { getCognitiveMemory } = await import("../../../dist/lib/memory/index.js");
const {
  autoPersistLearnings,
  isDurableLearning,
} = await import(
  "../../../dist/extensions/cognitive/metacognition/handlers/finalize-scratchpad.js"
);

function padWith(learnings) {
  return {
    goal: "test goal",
    prior_goal: "",
    plan: [],
    done: [],
    decisions: [],
    hypotheses: [],
    notes: [],
    session: { turn: 1, phase: "implementing", mode: "normal", last_compact_turn: 0, session_start: Date.now(), updated_at: Date.now() },
    constraints: [],
    key_learnings: learnings,
    updatedAt: Date.now(),
    projectSlug: "tmp-project",
    sessionId: "finalize-durable-session",
  };
}

test("isDurableLearning recognizes only explicit durability tags", () => {
  const base = { id: "l", content: "x", category: "pattern", scope: [], added_at: 1, persisted: false };
  assert.equal(isDurableLearning(base), false);
  assert.equal(isDurableLearning({ ...base, scope: ["durable"] }), true);
  assert.equal(isDurableLearning({ ...base, scope: ["Cross-Session"] }), true);
  assert.equal(isDurableLearning({ ...base, scope: ["standing"] }), true);
});

test("autoPersistLearnings stores only durable learnings and keeps others in scratchpad", async () => {
  const ctx = {
    cwd: FAKE_HOME,
    sessionManager: {
      getSessionFile: () => "finalize-durable-session.jsonl",
      getSessionId: () => "finalize-durable-session",
    },
  };
  const durable = {
    id: "lrn-durable",
    content: "Pattern: route handlers validate input before the shared write.",
    category: "pattern",
    scope: ["durable", "cross-session"],
    added_at: Date.now(),
    persisted: false,
  };
  const local = {
    id: "lrn-local",
    content: "Session status: running tests now, next steps deploy.",
    category: "constraint",
    scope: [],
    added_at: Date.now(),
    persisted: false,
  };
  getExtensionState(ctx, "scratchpad-cache", () => ({ pad: null })).pad = padWith([
    durable,
    local,
  ]);

  const persisted = await autoPersistLearnings(ctx);
  assert.equal(persisted, 1, "only the durable learning is auto-persisted");
  assert.equal(durable.persisted, true);
  assert.equal(local.persisted, false, "the session-local learning stays unpersisted");

  const entries = getCognitiveMemory().getAll(50);
  assert.ok(
    entries.some((e) => e.content === durable.content),
    "the durable learning reached long-term memory",
  );
  assert.ok(
    !entries.some((e) => e.content === local.content),
    "the session-local learning did not reach long-term memory",
  );
});
