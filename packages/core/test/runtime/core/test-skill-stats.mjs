/**
 * skill adoption counters — session + durable cross-session store.
 *
 * Pins the contract:
 * 1. Session counters (getExtensionState) keep their E3 semantics:
 * `suggested`increments per suggestion, `loaded`increments on BOTH
 * existing triggers (LOADED probe reply, SKILL.md read via tool_result).
 * 2. Both record paths ALSO update a durable store persisted at
 * getSkillsUsageFilePath(), shape
 * { [skillName]: { suggested, loaded, claimed, actual, lastAt } },
 * written atomically-ish (temp + rename, no temp litter left behind).
 * A LOADED probe reply records as a claim; a detected SKILL.md read
 * records as an actual load; both add to `loaded`. Legacy rows without
 * claimed/actual normalize with actual = loaded, claimed = 0.
 * 3. Missing OR corrupt file → fresh start, never throws; every
 * persistence error is swallowed (best-effort on the whisper path —
 * a stats failure must NEVER break suggestions).
 * 4. skill_stats tool output contains BOTH a session section and an
 * all-time section.
 * 5. Session profiles: the braid config home maps cwd → profile
 * { name, cwd, hint? } (see lib/config/session-profiles); adoption
 * records carry the profile name or the neutral default, the monthly
 * rollup buckets by profile name, and legacy role strings keep folding
 * under their original names.
 *
 * Hermetic: HOME is redirected to a temp dir BEFORE the dist imports
 * (os.homedir() reads $HOME on POSIX), so the real agent tree is never
 * touched. The persistence round-trip is proven by re-importing the dist
 * module under a fresh URL query (?fresh-*) — a new module instance with
 * empty in-memory state that must read its counters back from disk (a
 * simulated process restart; verified distinct-module-record in Node 22).
 *
 * Tests run strictly sequentially (awaited chain): the durable store is
 * lazily loaded ONCE per module instance, so tests that depend on disk state
 * depend on the ordering too.
 *
 * The cases live in sibling modules under test-skill-stats/, registered at load
 * from this entry; the suite runner counts only this file (the part modules are
 * declared non-fixtures in fixture-manifest.json).
 */

import { strict as assert } from "node:assert";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  rmSync,
  chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { installRanker, rankerRegistry } from "../../helpers/skill-ranker-stub.mjs";

// Isolate braid storage: temp home. MUST precede dist imports.
const FAKE_HOME = mkdtempSync(join(tmpdir(), "skill-stats-test-"));
process.env.HOME = FAKE_HOME;

const { getSkillsUsageFilePath, getSkillsSessionsFilePath, getBraidConfigFilePath } =
  await import("../../../dist/lib/config/braid-paths.js");
const {
  recordSkillSuggestion,
  recordSkillLoad,
  recordSkillClaim,
  recordSkillFullDelivery,
  getSkillStats,
  getDurableSkillStats,
  registerAutoInject,
  updateSkillCache,
} = await import("../../../dist/extensions/core/skills-tool/auto-inject.js");
const {
  monthOf,
  appendSessionRecord,
  readSessionRecords,
  foldSessionRecords,
  computeMonthlyRollup,
} = await import("../../../dist/extensions/core/skills-tool/session-records.js");
const {
  NEUTRAL_SESSION_PROFILE,
  parseSessionProfiles,
  readSessionProfiles,
  resolveSessionProfile,
} = await import("../../../dist/lib/config/session-profiles.js");

const USAGE_FILE = getSkillsUsageFilePath();
const SESSIONS_FILE = getSkillsSessionsFilePath();
const CONFIG_PATH = getBraidConfigFilePath();
const BRAID_DIR = join(FAKE_HOME, ".pi", "agent", "braid");

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(` [ok] ${name}`);
  } catch (e) {
    failed++;
    console.log(` [fail] ${name}: ${e.message}`);
  }
}

const DIST = join(fileURLToPath(new URL("../../../dist", import.meta.url)));

// The whisper asks the utility model which skills apply. The stub is the model;
// the ranker code path (prompt, parse, cache, counters) runs for real.
await installRanker(DIST, (prompt) => {
  const named = prompt.match(/follow the ([\w-]+) instructions/);
  return named ? [{ name: named[1], why: "the task names this skill" }] : [];
});

/** Fresh fake ctx per test: getExtensionState falls back to a per-object WeakMap bucket. */
const fakeCtx = () => ({ modelRegistry: rankerRegistry() });

/** Re-import the durable store's module under a fresh query: fresh module state. */
async function freshAutoInject(tag) {
  return import(`../../../dist/extensions/core/skills-tool/auto-inject/adoption-stats.js?fresh-${tag}`);
}

/** Minimal ExtensionAPI double that captures registered handlers and tools. */
function fakePi() {
  const handlers = {};
  const tools = [];
  const sent = [];
  return {
    handlers,
    tools,
    sent,
    on: (event, handler) => {
      handlers[event] = handler;
    },
    registerTool: (def) => {
      tools.push(def);
    },
    // Delivery stub: the tracked send path hands the message here, which is
    // what a session stream does. A stub without this cannot deliver, and the
    // suggestion counter must then stay put.
    sendMessage: (params, options) => {
      sent.push({ params, options });
    },
  };
}

function readUsageFile() {
  return JSON.parse(readFileSync(USAGE_FILE, "utf-8"));
}

console.log("skill-stats test (durable adoption counters)\n");

// ── path resolution ──────────────────────────────────────────────────────────

await test("getSkillsUsageFilePath resolves under the (temp) HOME braid dir", async () => {
  assert.equal(
    USAGE_FILE,
    join(FAKE_HOME, ".pi", "agent", "braid", "skills-usage.json"),
    "usage file must live at <braid>/skills-usage.json",
  );
});

// ── durable store is file-backed (must run before any in-memory record) ─────

await test("skill_stats all-time section surfaces the durable file content", async () => {
  mkdirSync(BRAID_DIR, { recursive: true });
  writeFileSync(
    USAGE_FILE,
    JSON.stringify({
      filebacked: { suggested: 11, loaded: 4, lastAt: "2026-09-05T01:02:03.000Z" },
    }),
    "utf-8",
  );
  const { default: skillsToolExtension } =
    await import("../../../dist/extensions/core/skills-tool/index.js");
  const pi = fakePi();
  skillsToolExtension(pi);
  const def = pi.tools.find((t) => t.name === "skill_stats");
  assert.ok(def, "skill_stats tool registered");
  const result = await def.execute("id", {}, undefined, undefined, fakeCtx());
  const parsed = JSON.parse(result.content[0].text);
  assert.ok(parsed.allTime, "all-time section present");
  // Legacy row (no claimed/actual): loads normalize to actual, claimed 0.
  assert.deepEqual(
    parsed.allTime.filebacked,
    {
      suggested: 11,
      loaded: 4,
      claimed: 0,
      actual: 4,
      fullBody: 0,
      reloads: 0,
      lastAt: "2026-09-05T01:02:03.000Z",
      epoch: "mixed",
    },
    "tool must surface the durable store normalized (legacy row → actual = loaded, fullBody = 0, epoch = mixed)",
  );
  assert.deepEqual(
    parsed.allTimeTotals,
    {
      suggested: 11,
      loaded: 4,
      claimed: 0,
      actual: 0 + 4,
      reloads: 0,
      suggestedDelivered: 0,
      suggestedMixed: 11,
      suggestedEpoch: "mixed",
    },
    "all-time totals sum the store and state the suggested epoch",
  );
  assert.equal(typeof parsed.sessionHasSkillLoad, "boolean", "session section still present");
  assert.deepEqual(parsed.skills, {}, "session skills empty for a fresh ctx");
});

// ── shared context passed to the sibling case modules ────────────────────────

// Module-level state (the passed/failed counters, temp HOME, ranker stub and
// the durable store's lazily loaded module instance) stays in this entry; the
// case modules under test-skill-stats/ receive these bindings through one
// object and register their cases in the order the suite always ran.
const shared = {
  test,
  FAKE_HOME,
  BRAID_DIR,
  USAGE_FILE,
  SESSIONS_FILE,
  CONFIG_PATH,
  rankerRegistry,
  fakeCtx,
  freshAutoInject,
  fakePi,
  readUsageFile,
  recordSkillSuggestion,
  recordSkillLoad,
  recordSkillClaim,
  recordSkillFullDelivery,
  getSkillStats,
  getDurableSkillStats,
  registerAutoInject,
  updateSkillCache,
  monthOf,
  appendSessionRecord,
  readSessionRecords,
  foldSessionRecords,
  computeMonthlyRollup,
  NEUTRAL_SESSION_PROFILE,
  parseSessionProfiles,
  readSessionProfiles,
  resolveSessionProfile,
};

const { registerStoreCases } = await import("./test-skill-stats/store-cases.mjs");
const { registerWiringCases } = await import("./test-skill-stats/wiring-cases.mjs");
const { registerSessionProfileCases } = await import(
  "./test-skill-stats/session-profile-cases.mjs"
);

await registerStoreCases(shared);
await registerWiringCases(shared);
await registerSessionProfileCases(shared);

// ── cleanup ───────────────────────────────────────────────────────────────────

try {
  chmodSync(BRAID_DIR, 0o755);
  rmSync(FAKE_HOME, { recursive: true, force: true });
} catch {
  /* best-effort */
}

console.log(`\n📊 Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
