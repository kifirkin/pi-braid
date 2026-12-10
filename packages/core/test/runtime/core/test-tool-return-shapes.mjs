/**
 * Declared result shapes: a script is told what a braid tool returns.
 *
 * WHY THIS EXISTS:
 *   pi's tool contract has an optional `outputSchema` and a matching
 *   `structuredContent`; a codemode script receives the object for a tool
 *   that declares one, and the text content for any other tool. No braid tool
 *   declared one, so a script that wanted a field had to parse the text and
 *   guess the shape - and for a prose result (check-worker) there was nothing
 *   to parse at all. This fixture pins the declaration, the object a script
 *   receives, the model's unchanged text, and the payload trim's new respect
 *   for it.
 *
 * WHAT THIS GATES:
 *   B1  each shaped tool resolves to an object that satisfies its schema;
 *       an undeclared sibling tool in the same fixture resolves to a string.
 *   B2  the direct-call text is byte-identical to the base revision's
 *       (goldens captured from f2bfefa and embedded below; the temp root is
 *       the only environment-dependent part, normalized to <WORK>).
 *   B3  no runtime shape validation exists (the tree's TypeBox surface forbids
 *       the runtime validator): a malformed value reaches a script, and the
 *       declaration is protected by tsc's Static types and the B1 fields.
 *   B4  a script that parsed the text today throws on the object now.
 *   B5  the provider-payload trim cannot strip a declared shape from a tool a
 *       script may call, and still trims a denied family (the control).
 *
 * Run: node test/runtime/core/test-tool-return-shapes.mjs
 * (built first: npm run build)
 */

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_DIST = join(HERE, "..", "..", "..", "dist");

// Relocate every settings read before a dist module evaluates a path.
const AGENT_DIR = join(tmpdir(), "braid-return-shapes-agent");
const WORK_DIR = join(tmpdir(), "braid-return-shapes-work");
rmSync(AGENT_DIR, { recursive: true, force: true });
rmSync(WORK_DIR, { recursive: true, force: true });
mkdirSync(AGENT_DIR, { recursive: true });
mkdirSync(WORK_DIR, { recursive: true });
process.env.HOME = AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
process.env.BRAID_HOME = join(AGENT_DIR, "braid");
writeFileSync(join(AGENT_DIR, "settings.json"), "{}");

/** The fixture's own paths are the only environment-dependent bytes in a text. */
const normalize = (text) =>
  text.split(WORK_DIR).join("<WORK>").split(AGENT_DIR).join("<AGENT>");

// ── fixed clock ─────────────────────────────────────────────────────────────
// The registry stamps ISO timestamps; a byte-for-byte golden needs one clock.
const FIXED_NOW = new Date("2026-01-02T03:04:05.000Z");
const RealDate = Date;
async function withFixedClock(fn) {
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [FIXED_NOW]));
    }
    static now() {
      return FIXED_NOW.getTime();
    }
  };
  try {
    return await fn();
  } finally {
    globalThis.Date = RealDate;
  }
}

// ── skill pack ──────────────────────────────────────────────────────────────
const skillsRoot = join(WORK_DIR, "skills");
for (const [name, description] of [
  ["alpha", "Alpha skill: the first fixture skill."],
  ["beta", "Beta skill: the second fixture skill."],
]) {
  mkdirSync(join(skillsRoot, name), { recursive: true });
  writeFileSync(
    join(skillsRoot, name, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n## One\n\nbody of ${name}\n\n## Two\n\nmore body\n`,
  );
}

// ── tool registry stubs ─────────────────────────────────────────────────────
function fakePi(toolNames = []) {
  const registered = new Map();
  const active = new Set(toolNames);
  return {
    registered,
    registerTool(definition) {
      registered.set(definition.name, definition);
    },
    on() {},
    getAllTools: () => toolNames.map((name) => ({ name })),
    getActiveTools: () => [...active],
    setActiveTools(next) {
      active.clear();
      for (const name of next) active.add(name);
    },
  };
}

const ctx = {
  sessionManager: {
    getBranch: () => [],
    getSessionFile: () => join(WORK_DIR, "sessions", "fixture.jsonl"),
    getSessionId: () => "fixture-session",
    getSessionDir: () => join(WORK_DIR, "sessions"),
  },
};

const textOf = (result) =>
  result.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");

/**
 * What a codemode script receives for one nested call, mirroring pi's
 * `toScriptValue` (pi-core `dist/extensions/codemode/execute.js`): a tool that
 * declares `outputSchema` resolves to `structuredContent` when the result
 * carries one, and every other tool resolves to its text content.
 */
function scriptValue(tool, result) {
  if (tool.outputSchema && result.structuredContent !== undefined) {
    return result.structuredContent;
  }
  return textOf(result);
}

// ── modules under test ─────────────────────────────────────────────────────
const skillsModule = await import(
  join(REPO_DIST, "extensions", "core", "skills-tool", "index.js")
);
const skillsPi = fakePi();
skillsModule.default(skillsPi);
skillsModule.setCachedSkills([
  {
    name: "alpha",
    filePath: join(skillsRoot, "alpha", "SKILL.md"),
    description: "Alpha skill: the first fixture skill.",
    baseDir: join(skillsRoot, "alpha"),
    sourceInfo: { source: "user" },
  },
  {
    name: "beta",
    filePath: join(skillsRoot, "beta", "SKILL.md"),
    description: "Beta skill: the second fixture skill.",
    baseDir: join(skillsRoot, "beta"),
    sourceInfo: { source: "project" },
  },
]);
const listSkills = skillsPi.registered.get("list_skills");
const skillStats = skillsPi.registered.get("skill_stats");

const PROFILE_TOOLS = [
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
  "list_skills",
  "skill_stats",
  "set_tool_profile",
  "orchestrate",
  "timer",
  "memory",
  "scratchpad",
  "verify",
  "verify_claim",
  "finalize",
  "think",
  "hypothesize",
  "session",
  "prompt_inspect",
  "system_info",
  "behavior",
  "conflict_qa",
  "explore_paths",
  "workspace_snapshot",
];
const contextModule = await import(
  join(REPO_DIST, "extensions", "context-management", "index.js")
);
const profilePi = fakePi(PROFILE_TOOLS);
contextModule.default(profilePi);
const setToolProfile = profilePi.registered.get("set_tool_profile");

const orchestratorModule = await import(
  join(REPO_DIST, "extensions", "orchestrator", "index.js")
);
const orchestratorPi = fakePi();
orchestratorModule.default(orchestratorPi);
const orchestrate = orchestratorPi.registered.get("orchestrate");

const trimModule = await import(
  join(REPO_DIST, "extensions", "core", "prompt-builder", "tool-description-trim.js")
);

// ── B2 goldens: texts captured from the base revision f2bfefa ───────────────
// Re-derive by running a capture at the base revision; the fixture's paths are
// normalized, everything else is byte-exact.
const BASE_TEXT = {
  listSkillsFull: "{\n  \"page\": 1,\n  \"pageSize\": 2,\n  \"total\": 2,\n  \"hasMore\": false,\n  \"skills\": [\n    {\n      \"name\": \"alpha\",\n      \"filePath\": \"<WORK>/skills/alpha/SKILL.md\",\n      \"description\": \"Alpha skill: the first fixture skill.\",\n      \"source\": \"user-global\",\n      \"reachable\": true,\n      \"lines\": 14,\n      \"bytes\": 122,\n      \"chars\": 122,\n      \"estTokens\": 31,\n      \"sectionCount\": 3,\n      \"sections\": [\n        {\n          \"line\": 6,\n          \"text\": \"alpha\"\n        },\n        {\n          \"line\": 8,\n          \"text\": \"One\"\n        },\n        {\n          \"line\": 12,\n          \"text\": \"Two\"\n        }\n      ]\n    },\n    {\n      \"name\": \"beta\",\n      \"filePath\": \"<WORK>/skills/beta/SKILL.md\",\n      \"description\": \"Beta skill: the second fixture skill.\",\n      \"source\": \"project\",\n      \"reachable\": true,\n      \"lines\": 14,\n      \"bytes\": 119,\n      \"chars\": 119,\n      \"estTokens\": 30,\n      \"sectionCount\": 3,\n      \"sections\": [\n        {\n          \"line\": 6,\n          \"text\": \"beta\"\n        },\n        {\n          \"line\": 8,\n          \"text\": \"One\"\n        },\n        {\n          \"line\": 12,\n          \"text\": \"Two\"\n        }\n      ]\n    }\n  ]\n}",
  listSkillsPaged: "{\n  \"page\": 1,\n  \"pageSize\": 1,\n  \"total\": 2,\n  \"hasMore\": true,\n  \"skills\": [\n    {\n      \"name\": \"alpha\",\n      \"filePath\": \"<WORK>/skills/alpha/SKILL.md\",\n      \"description\": \"Alpha skill: the first fixture skill.\",\n      \"source\": \"user-global\",\n      \"reachable\": true,\n      \"lines\": 14,\n      \"bytes\": 122,\n      \"chars\": 122,\n      \"estTokens\": 31,\n      \"sectionCount\": 3,\n      \"sections\": [\n        {\n          \"line\": 6,\n          \"text\": \"alpha\"\n        }\n      ]\n    }\n  ]\n}",
  setToolProfile: "{\n  \"profile\": \"lean\",\n  \"activeTools\": 13,\n  \"tools\": [\n    \"set_tool_profile\",\n    \"read\",\n    \"edit\",\n    \"write\",\n    \"bash\",\n    \"grep\",\n    \"find\",\n    \"ls\",\n    \"think\",\n    \"verify\",\n    \"finalize\",\n    \"scratchpad\",\n    \"memory\"\n  ]\n}",
  registerWorker: "{\n  \"ok\": true,\n  \"entry\": {\n    \"workerId\": \"w1\",\n    \"spec\": \"impl\",\n    \"status\": \"admitted\",\n    \"cwd\": \"<WORK>\",\n    \"pane\": null,\n    \"workspace\": null,\n    \"workerSession\": null,\n    \"outputFile\": \"<WORK>/out.md\",\n    \"branch\": \"worker/w1/fixture\",\n    \"files\": [\n      \"<WORK>/src/a.ts\"\n    ],\n    \"priority\": 2,\n    \"dependsOn\": [],\n    \"spawnedAt\": \"2026-01-02T03:04:05.000Z\",\n    \"lastSeenAt\": \"2026-01-02T03:04:05.000Z\",\n    \"resultAt\": null,\n    \"mergeSha\": null,\n    \"mergedAt\": null,\n    \"closedAt\": null,\n    \"closedBy\": null,\n    \"gates\": [],\n    \"admissionRefusals\": [],\n    \"requestId\": \"w1:1\",\n    \"checkpoint\": null\n  }\n}",
  listWorkers: "Workers (<WORK>):\n  w1  spec=impl  status=admitted  pane=-  session=-  output=<WORK>/out.md  branch=worker/w1/fixture  priority=2\ncounts: total=1 live=1 closed=0 | admitted=1 working=0 merged=0 completed=0 error=0 stalled=0 false-done=0 closed=0",
  listWorkersStats: "Workers (<WORK>):\n  w1  spec=impl  status=admitted  pane=-  session=-  output=<WORK>/out.md  branch=worker/w1/fixture  priority=2\ncounts: total=1 live=1 closed=0 | admitted=1 working=0 merged=0 completed=0 error=0 stalled=0 false-done=0 closed=0\nstats: closed=0/1 completed=0 (no closed rows)\n  spawn->result: no result times recorded (sample 0)\n  duplicate admissions refused: 0",
  updateWorker: "Worker w1 updated.\n{\n  \"workerId\": \"w1\",\n  \"spec\": \"impl\",\n  \"status\": \"working\",\n  \"cwd\": \"<WORK>\",\n  \"pane\": null,\n  \"workspace\": null,\n  \"workerSession\": null,\n  \"outputFile\": \"<WORK>/out.md\",\n  \"branch\": \"worker/w1/fixture\",\n  \"files\": [\n    \"<WORK>/src/a.ts\"\n  ],\n  \"priority\": 2,\n  \"dependsOn\": [],\n  \"spawnedAt\": \"2026-01-02T03:04:05.000Z\",\n  \"lastSeenAt\": \"2026-01-02T03:04:05.000Z\",\n  \"resultAt\": null,\n  \"mergeSha\": null,\n  \"mergedAt\": null,\n  \"closedAt\": null,\n  \"closedBy\": null,\n  \"gates\": [],\n  \"admissionRefusals\": [],\n  \"requestId\": \"w1:1\",\n  \"checkpoint\": null\n}",
  checkWorker: "Worker w1\nstatus: working\nstoredStatus: working\nblockedBy: -\nreason: no live status; in flight\noutputFile: <WORK>/out.md (missing)\nsessionGrowthAgeSec: -\nbranchAhead: -\nschemaValid: false\nresultSchemaMessageOffset: -\nrequestId: w1:1\ncheckpoint: -\ngateSummary: no gates recorded\neffectEvidence: -",
  releaseLocks: "Released all locks for worker w1.",
  listLocks: "No locks held.",
  checkConflicts: "No conflicts detected. All files are available.",
};

function assertBaseText(actual, key) {
  assert.equal(normalize(actual), BASE_TEXT[key], `${key}: the model's text is byte-identical`);
}

// ── B1/B2/B3/B4: list_skills ────────────────────────────────────────────────
const listFullResult = await listSkills.execute(
  "call",
  { action: "list" },
  undefined,
  undefined,
  ctx,
);
const listPagedResult = await listSkills.execute(
  "call",
  { action: "list", page: 1, pageSize: 1, sectionsMax: 1 },
  undefined,
  undefined,
  ctx,
);

await test("B1 list_skills: a script receives the declared object", () => {
  assert.ok(listSkills.outputSchema, "the tool declares an output schema");
  const value = scriptValue(listSkills, listFullResult);
  assert.equal(typeof value, "object", "the script-visible value is an object");
  for (const field of ["page", "pageSize", "total"]) {
    assert.equal(typeof value[field], "number", `declared field ${field} is a number`);
  }
  assert.equal(typeof value.hasMore, "boolean", "declared field hasMore is a boolean");
  assert.ok(Array.isArray(value.skills), "declared field skills is an array");
  assert.equal(value.skills.length, 2);
  for (const field of ["name", "filePath", "description", "source"]) {
    assert.equal(typeof value.skills[0][field], "string", `declared row field ${field} is a string`);
  }
  assert.equal(typeof value.skills[0].reachable, "boolean", "declared row field reachable is a boolean");
});

await test("B1 control: a tool that declares nothing resolves to a string", async () => {
  const plainResult = await skillStats.execute("call", {}, undefined, undefined, ctx);
  assert.equal(skillStats.outputSchema, undefined, "skill_stats declares no output schema");
  assert.equal(
    typeof scriptValue(skillStats, plainResult),
    "string",
    "the same rule hands a script text for an undeclared tool",
  );
});

await test("B2 list_skills: the model's text is unchanged", () => {
  assertBaseText(textOf(listFullResult), "listSkillsFull");
  assertBaseText(textOf(listPagedResult), "listSkillsPaged");
});

await test("B3 no runtime shape validation: a malformed value reaches a script", () => {
  // braid declares the schema but validates nothing at runtime: this tree's
  // TypeBox surface forbids the runtime validator (`typebox/value`, see
  // test-typebox-surface.mjs), so there is no checker to call. pi checks
  // presence only - toScriptValue forwards whatever structuredContent holds -
  // and this assertion states that limit rather than implying a gate.
  const malformed = { ...scriptValue(listSkills, listFullResult), page: "one" };
  assert.equal(
    scriptValue({ outputSchema: listSkills.outputSchema }, { structuredContent: malformed, content: [] }),
    malformed,
  );
  // What protects the declaration instead: Static<> payload types at build
  // time (tsc) and the field assertions in the B1 cases.
});

await test("B4 a planted parse script throws on the object", () => {
  const text = textOf(listFullResult);
  assert.deepEqual(JSON.parse(text), scriptValue(listSkills, listFullResult), "text parses today");
  assert.throws(() => JSON.parse(scriptValue(listSkills, listFullResult)), SyntaxError);
});

// ── B1/B2: set_tool_profile ────────────────────────────────────────────────
const profileResult = await setToolProfile.execute(
  "call",
  { profile: "lean" },
  undefined,
  undefined,
  undefined,
);

await test("B1 set_tool_profile: a script receives the declared object", () => {
  assert.ok(setToolProfile.outputSchema, "the tool declares an output schema");
  const value = scriptValue(setToolProfile, profileResult);
  assert.equal(typeof value, "object");
  assert.equal(typeof value.profile, "string", "declared field profile is a string");
  assert.equal(typeof value.activeTools, "number", "declared field activeTools is a number");
  assert.ok(Array.isArray(value.tools), "declared field tools is an array");
});

await test("B2 set_tool_profile: the model's text is unchanged", () => {
  assertBaseText(textOf(profileResult), "setToolProfile");
});

// ── B1/B2/B3: orchestrate ──────────────────────────────────────────────────
const orchestrateRun = (params) =>
  orchestrate.execute("call", params, undefined, undefined, ctx);

const orchestrated = {};
await withFixedClock(async () => {
  orchestrated.registerWorker = await orchestrateRun({
    action: "register-worker",
    workerId: "w1",
    spec: "impl",
    cwd: WORK_DIR,
    files: [join(WORK_DIR, "src", "a.ts")],
    branch: "worker/w1/fixture",
    outputFile: join(WORK_DIR, "out.md"),
    priority: 2,
  });
  orchestrated.listWorkers = await orchestrateRun({ action: "list-workers", cwd: WORK_DIR });
  orchestrated.listWorkersStats = await orchestrateRun({
    action: "list-workers",
    includeStats: true,
    cwd: WORK_DIR,
  });
  orchestrated.updateWorker = await orchestrateRun({
    action: "update-worker",
    workerId: "w1",
    status: "working",
    cwd: WORK_DIR,
  });
  orchestrated.checkWorker = await orchestrateRun({
    action: "check-worker",
    workerId: "w1",
    cwd: WORK_DIR,
  });
  orchestrated.releaseLocks = await orchestrateRun({
    action: "release-locks",
    workerId: "w1",
    cwd: WORK_DIR,
  });
  orchestrated.listLocks = await orchestrateRun({ action: "list-locks", cwd: WORK_DIR });
  orchestrated.checkConflicts = await orchestrateRun({
    action: "check-conflicts",
    files: [join(WORK_DIR, "src", "a.ts")],
    cwd: WORK_DIR,
  });
});

await test("B1 orchestrate: a script receives the declared object", () => {
  assert.ok(orchestrate.outputSchema, "the tool declares an output schema");
  for (const key of ["registerWorker", "updateWorker", "listWorkersStats", "checkWorker"]) {
    const value = scriptValue(orchestrate, orchestrated[key]);
    assert.equal(typeof value, "object", `${key}: the script-visible value is an object`);
  }
  assert.equal(typeof scriptValue(orchestrate, orchestrated.listWorkersStats).stats, "object");
  const registered = scriptValue(orchestrate, orchestrated.registerWorker);
  assert.equal(registered.ok, true);
  assert.equal(registered.entry.workerId, "w1");
  const verdict = scriptValue(orchestrate, orchestrated.checkWorker);
  for (const field of ["workerId", "status", "storedStatus", "reason", "gateSummary"]) {
    assert.equal(typeof verdict[field], "string", `declared verdict field ${field} is a string`);
  }
  assert.equal(typeof verdict.schemaValid, "boolean");
  assert.ok(Array.isArray(verdict.blockedBy));
});

await test("B1 orchestrate: a text-only action publishes no structured content", () => {
  for (const key of ["listWorkers", "releaseLocks", "listLocks", "checkConflicts"]) {
    assert.equal(
      orchestrated[key].structuredContent,
      undefined,
      `${key}: text a human reads, so no structuredContent`,
    );
    assert.equal(typeof scriptValue(orchestrate, orchestrated[key]), "string");
  }
});

await test("B2 orchestrate: the model's text is unchanged", () => {
  for (const key of Object.keys(orchestrated)) assertBaseText(textOf(orchestrated[key]), key);
});


// ── B5: the trim cannot strip a declared shape ─────────────────────────────
const CODEMODE_LINE =
  "\n\nCodemode: `tools.list_skills(args)` resolves to `{ page, pageSize, total, hasMore, ranking?, skills }`.";
const LONG_HERDR =
  "Create and inspect Herdr terminal topology. Workspaces contain tabs; tabs contain panes. Creating a workspace or tab also creates a root pane, while splitting creates another pane. Layout actions never start an agent or ordinary command. Read pane IDs from results and pass them to herdr_pane or herdr_agent.";

await test("B5 the callability rule is the guard's own list", () => {
  // The decision the trim turns on, asserted where it is made. This is the
  // case that reddens when the rule is removed: an end-to-end call cannot,
  // because the trim never rewrites a tool outside the herdr family today.
  assert.equal(typeof trimModule.scriptCallable, "function", "the trim exposes its decision");
  for (const name of ["herdr_layout", "herdr_pane", "telegram_send", "tunnel_status", "bash"]) {
    assert.equal(trimModule.scriptCallable(name), false, `${name} is denied to scripts`);
  }
  for (const name of ["list_skills", "orchestrate", "read"]) {
    assert.equal(trimModule.scriptCallable(name), true, `${name} is callable from a script`);
  }
});

await test("B5 a script-callable tool keeps its codemode line through the trim", () => {
  const payload = {
    tools: [
      {
        type: "function",
        function: {
          name: "list_skills",
          description: `Discover skills on demand.${CODEMODE_LINE}`,
          parameters: { type: "object", properties: {} },
        },
      },
    ],
  };
  assert.equal(trimModule.trimProviderTools(payload), undefined, "the payload is left alone");
  assert.equal(trimModule.trimToolDescription("orchestrate", `x${CODEMODE_LINE}`), undefined);
});

await test("B5 control: a denied family is still trimmed, line and all", () => {
  const payload = {
    tools: [
      {
        type: "function",
        function: { name: "herdr_pane", description: `${LONG_HERDR}${CODEMODE_LINE}`, parameters: {} },
      },
    ],
  };
  const trimmed = trimModule.trimProviderTools(payload);
  assert.ok(trimmed, "the trim still has the power to rewrite");
  assert.ok(
    !trimmed.tools[0].function.description.includes("Codemode:"),
    "the codemode line is gone from the trimmed description",
  );
});

await test("B5 the guard wins over a curated entry for a callable tool", () => {
  // The drift this pins: a curated entry added for a tool a script may call.
  // At the base revision the map is the first rule, so the line is stripped;
  // the guard reads callability before the map.
  trimModule.TRIM_TOOL_DESCRIPTIONS.list_skills = "a short form that would strip the shape";
  try {
    assert.equal(
      trimModule.trimToolDescription("list_skills", `Discover skills.${CODEMODE_LINE}`),
      undefined,
    );
  } finally {
    delete trimModule.TRIM_TOOL_DESCRIPTIONS.list_skills;
  }
});
