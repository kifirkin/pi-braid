/**
 * Handler-wiring and skill_stats output cases for the skill adoption counters
 * fixture: before_agent_start suggestions, tool_result skill reads, epoch
 * splits, slot release and the skill_stats session + all-time surface.
 *
 * Registration factory: the entry fixture calls registerWiringCases(shared) at
 * load, after HOME is redirected to the temp braid dir; this module registers
 * nothing and asserts nothing when the runner loads it on its own.
 */
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function registerWiringCases(ctx) {
  const {
    test,
    USAGE_FILE,
    rankerRegistry,
    fakeCtx,
    freshAutoInject,
    fakePi,
    recordSkillSuggestion,
    recordSkillClaim,
    recordSkillLoad,
    getSkillStats,
    getDurableSkillStats,
    registerAutoInject,
    updateSkillCache,
  } = ctx;

// ── handler-level wiring: suggestion + read load trigger ────────────────────

await test("before_agent_start suggestion increments the durable counter end-to-end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "skill-stats-handler-test-"));
  mkdirSync(join(dir, "handler-skill"), { recursive: true });
  const realPath = join(dir, "handler-skill", "SKILL.md");
  writeFileSync(
    realPath,
    "---\nname: handler-skill\ndescription: handler test skill\n---\n\nbody instructions",
    "utf-8",
  );

  const pi = fakePi();
  registerAutoInject(pi);
  updateSkillCache([
    { name: "handler-skill", filePath: realPath, description: "handler test skill", baseDir: dir },
  ]);

  const before = getDurableSkillStats()["handler-skill"]?.suggested ?? 0;
  const dbgCtx = fakeCtx();
  await pi.handlers.before_agent_start(
    { prompt: "please follow the handler-skill instructions for this task" },
    dbgCtx,
  );
  const after = getDurableSkillStats()["handler-skill"]?.suggested ?? 0;
  const delivered = pi.sent.filter((m) => m.params.customType === "skills-suggestion");
  assert.equal(delivered.length, 1, "handler delivered the suggestion");
  assert.equal(after, before + 1, "durable suggested incremented by the handler");

  rmSync(dir, { recursive: true, force: true });
});

await test("tool_result SKILL.md read counts a durable load (list→read path)", async () => {
  const pi = fakePi();
  registerAutoInject(pi);
  const before = getDurableSkillStats()["read-trigger"]?.loaded ?? 0;
  pi.handlers.tool_result(
    {
      toolName: "read",
      input: { path: "/tmp/whatever/read-trigger/SKILL.md" },
      content: [{ type: "text", text: "---\nname: read-trigger\ndescription: x\n---\n\nbody" }],
    },
    fakeCtx(),
  );
  const after = getDurableSkillStats()["read-trigger"]?.loaded ?? 0;
  assert.equal(after, before + 1, "durable loaded incremented via tool_result read");
});

await test("a FAILED read (isError) is not a load — no phantom counter", async () => {
  const pi = fakePi();
  registerAutoInject(pi);
  const before = getDurableSkillStats()["phantom-skill"]?.loaded ?? 0;
  pi.handlers.tool_result(
    {
      toolName: "read",
      isError: true,
      input: { path: "/tmp/whatever/phantom-skill/SKILL.md" },
      content: [{ type: "text", text: "Error: ENOENT: no such file or directory" }],
    },
    fakeCtx(),
  );
  const after = getDurableSkillStats()["phantom-skill"]?.loaded ?? 0;
  assert.equal(after, before, "an error result never counts as a load");
  assert.equal(getSkillStats(fakeCtx())["phantom-skill"], undefined, "no session entry either");
});

await test("a fresh durable row carries epoch delivered; a legacy row stays mixed", async () => {
  const ctx = fakeCtx();
  recordSkillSuggestion(ctx, ["epoch-fresh"]);
  assert.equal(getDurableSkillStats()["epoch-fresh"].epoch, "delivered");
  // Seed a legacy row (pre-epoch shape) and land a delivered-regime increment
  // on it: the inflation cannot be split out, so the row must stay mixed.
  writeFileSync(
    USAGE_FILE,
    JSON.stringify({ legacy: { suggested: 20, loaded: 9, lastAt: "2026-09-01T00:00:00.000Z" } }),
    "utf-8",
  );
  const fresh = await freshAutoInject("epoch-mixed");
  fresh.recordSkillSuggestion(fakeCtx(), ["legacy"]);
  assert.equal(fresh.getDurableSkillStats()["legacy"].epoch, "mixed");
});

await test("skill_stats allTimeTotals splits suggested by epoch", async () => {
  const { default: skillsToolExtension } =
    await import("../../../../dist/extensions/core/skills-tool/index.js?epoch-split");
  const pi = fakePi();
  skillsToolExtension(pi);
  const def = pi.tools.find((t) => t.name === "skill_stats");
  const parsed = JSON.parse(
    (await def.execute("id", {}, undefined, undefined, fakeCtx())).content[0].text,
  );
  const t = parsed.allTimeTotals;
  assert.equal(
    t.suggested,
    t.suggestedDelivered + t.suggestedMixed,
    "suggested = delivered + mixed",
  );
  assert.ok(t.suggestedDelivered > 0, "this run wrote delivered-regime rows");
  assert.equal(t.suggestedEpoch, "mixed", "legacy rows keep the whole store mixed");
  assert.ok(parsed.discovery, "discovery section present");
  assert.ok(["suppressed", "rebuilt"].includes(parsed.discovery.catalog), "catalog state named");
});

await test("a detected load releases the skill's slot and extends its cooldown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "skill-slot-release-"));
  const mkSkill = (name, body) => {
    mkdirSync(join(dir, name), { recursive: true });
    const p = join(dir, name, "SKILL.md");
    writeFileSync(p, `---\nname: ${name}\ndescription: ${name} fixture\n---\n\n${body}`, "utf-8");
    return { name, filePath: p, description: `${name} fixture`, baseDir: dir };
  };
  const alpha = mkSkill("alpha", "alpha instructions");
  const beta = mkSkill("beta", "beta instructions");
  const gamma = mkSkill("gamma", "gamma instructions");
  const delta = mkSkill("delta", "delta instructions");
  // Past the ranker's short-prompt floor: a task this short names no work, so
  // the ranker would (correctly) never ask the model about it.
  const promptFor = (s) => `please follow the ${s} instructions now, carefully`;

  const pi = fakePi();
  registerAutoInject(pi);
  updateSkillCache([alpha, beta, gamma, delta]);
  const ctx = {
    sessionManager: { getSessionId: () => "slot-release" },
    cwd: "/tmp",
    modelRegistry: rankerRegistry(),
  };
  const suggestions = () => pi.sent.filter((m) => m.params.customType === "skills-suggestion");
  const suggestedNames = () => suggestions().flatMap((m) => m.params.details.skills);

  // Turns 1-2 fill the two slots (alpha, beta).
  for (const s of [alpha, beta]) {
    await pi.handlers.before_agent_start({ prompt: promptFor(s.name) }, ctx);
  }
  assert.deepEqual(suggestedNames(), ["alpha", "beta"], "two slots filled");

  // A detected read of alpha marks it loaded: its slot frees, its cooldown extends.
  pi.handlers.tool_result(
    {
      toolName: "read",
      input: { path: alpha.filePath },
      content: [{ type: "text", text: `---\nname: alpha\ndescription: x\n---\n\nbody` }],
    },
    ctx,
  );

  // Turn 3: delta matches — possible ONLY because alpha's slot was released.
  await pi.handlers.before_agent_start({ prompt: promptFor("delta") }, ctx);
  assert.deepEqual(
    suggestedNames(),
    ["alpha", "beta", "delta"],
    "loaded skill's slot released for the next match",
  );

  // Turns 4-10: filler prompts that match nothing, so the floor cooldown on
  // alpha (injected turn 1) expires at turn 11.
  for (let t = 0; t < 7; t++) {
    await pi.handlers.before_agent_start({ prompt: "just talk about the weather briefly" }, ctx);
  }
  // Turn 11: alpha's floor expired but only 9 turns passed since its load
  // (< LOADED_COOLDOWN_TURNS) — the per-skill extension keeps it blocked.
  await pi.handlers.before_agent_start({ prompt: promptFor("alpha") }, ctx);
  assert.equal(suggestedNames().length, 3, "no re-suggestion of an in-context skill");

  // Turns 12-39: filler until both cooldowns expire (floor at turn 11,
  // loaded window at turn 32; keep filling to 39 for margin).
  for (let t = 0; t < 28; t++) {
    await pi.handlers.before_agent_start({ prompt: "just talk about the weather briefly" }, ctx);
  }
  // Turn 40: alpha is eligible again (both cooldowns expired) — but beta and
  // delta still hold the two slots, and a full board without eviction stays
  // full: eligibility alone does not re-suggest.
  await pi.handlers.before_agent_start({ prompt: promptFor("alpha") }, ctx);
  assert.equal(
    suggestedNames().length,
    3,
    "eligibility without a free slot does not re-suggest",
  );

  rmSync(dir, { recursive: true, force: true });
});

await test("a read that matches no injected skill still counts its load", async () => {
  const pi = fakePi();
  registerAutoInject(pi);
  const before = getDurableSkillStats()["uninjected-skill"]?.loaded ?? 0;
  pi.handlers.tool_result(
    {
      toolName: "read",
      input: { path: "/tmp/whatever/uninjected-skill/SKILL.md" },
      content: [{ type: "text", text: "---\nname: uninjected-skill\ndescription: x\n---\n\nbody" }],
    },
    fakeCtx(),
  );
  assert.equal(
    getDurableSkillStats()["uninjected-skill"].loaded,
    before + 1,
    "loads outside the suggestion flow still count",
  );
});

// ── skill_stats output accumulates session + all-time ───────────────────────

await test("skill_stats output contains both sections and accumulates all-time", async () => {
  const { default: skillsToolExtension } =
    await import("../../../../dist/extensions/core/skills-tool/index.js");
  const pi = fakePi();
  skillsToolExtension(pi);
  const def = pi.tools.find((t) => t.name === "skill_stats");
  assert.ok(def, "skill_stats tool registered");

  const ctx = fakeCtx();
  recordSkillSuggestion(ctx, ["stats-skill"]);
  recordSkillClaim(ctx, "stats-skill");

  const result = await def.execute("id", {}, undefined, undefined, ctx);
  const parsed = JSON.parse(result.content[0].text);

  // The session saw a claim but no detected read — not an adoption session.
  assert.equal(parsed.sessionHasSkillLoad, false, "claim-only session is not a skill-load session");
  assert.ok(parsed.skills && parsed.skills["stats-skill"], "session skills present");
  assert.ok(parsed.allTime["stats-skill"], "all-time entry for the recorded skill");
  assert.equal(parsed.allTime.filebacked.suggested, 11, "earlier durable entry preserved");
  assert.equal(typeof parsed.allTime["stats-skill"].lastAt, "string");
  assert.equal(typeof parsed.allTimeTotals.actual, "number", "totals expose the actual split");
  assert.equal(result.details.allTimeSkills >= 2, true, "details carry the all-time count");
  assert.equal(result.details.trackedSkills >= 1, true, "details still carry trackedSkills");

  recordSkillLoad(ctx, "stats-skill");
  const after = await def.execute("id", {}, undefined, undefined, ctx);
  const afterParsed = JSON.parse(after.content[0].text);
  assert.equal(
    afterParsed.sessionHasSkillLoad,
    true,
    "a detected read makes the session an adoption session",
  );
});
}
