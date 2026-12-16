/**
 * Per-session adoption record, session-profile and monthly rollup cases for
 * the skill adoption counters fixture: record path, profile parsing and
 * resolution, config reading, month windows, store folding and tolerance,
 * rollup math, agent-loop wiring and the additive skill_stats monthly section.
 *
 * Registration factory: the entry fixture calls registerSessionProfileCases(shared)
 * at load, after HOME is redirected to the temp braid dir; this module registers
 * nothing and asserts nothing when the runner loads it on its own.
 */
import { strict as assert } from "node:assert";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function registerSessionProfileCases(ctx) {
  const {
    test,
    FAKE_HOME,
    BRAID_DIR,
    CONFIG_PATH,
    SESSIONS_FILE,
    fakeCtx,
    fakePi,
    registerAutoInject,
    recordSkillClaim,
    NEUTRAL_SESSION_PROFILE,
    parseSessionProfiles,
    readSessionProfiles,
    resolveSessionProfile,
    monthOf,
    appendSessionRecord,
    readSessionRecords,
    foldSessionRecords,
    computeMonthlyRollup,
  } = ctx;

// ── per-session adoption records: role signal, store, monthly rollup ───────

/** Build one record with a sensible updatedAt (pure helper for the tests below). */
const rec = (sessionId, role, month, hadSkillLoad) => ({
  sessionId,
  role,
  month,
  hadSkillLoad,
  updatedAt: `${month}-01T00:00:00.000Z`,
});

await test("per-session records path resolves under the (temp) HOME braid dir", async () => {
  assert.equal(
    SESSIONS_FILE,
    join(FAKE_HOME, ".pi", "agent", "braid", "skills-sessions.jsonl"),
    "records file must live at <braid>/skills-sessions.jsonl",
  );
});

// ── session profiles: cwd → {name, hint} from the braid config home ─────────

/** Write the profile config the wiring tests below expect. */
function writeProfileConfig() {
  mkdirSync(BRAID_DIR, { recursive: true });
  writeFileSync(
    CONFIG_PATH,
    JSON.stringify({
      sessionProfiles: [{ name: "worker", cwd: join(FAKE_HOME, "projects") }],
    }),
    "utf-8",
  );
}

await test("braid config path resolves under the (temp) HOME braid dir", async () => {
  assert.equal(
    CONFIG_PATH,
    join(FAKE_HOME, ".pi", "agent", "braid", "config.json"),
    "session profile config must live at <braid>/config.json",
  );
});

await test("profile parsing: name gate, cwd shape, ~ expansion, invalid entries dropped", async () => {
  const profiles = parseSessionProfiles([
    { name: "alpha", cwd: join(FAKE_HOME, "ws", "alpha"), hint: "alpha hint" },
    { name: "beta", cwd: "~/ws/beta" },
    { name: "quiet", cwd: join(FAKE_HOME, "ws", "quiet") },
    { name: "bad name", cwd: join(FAKE_HOME, "ws", "nope") }, // spaces in name → dropped
    { name: "rel", cwd: "relative/path" }, // not absolute → dropped
    { name: "blank-hint", cwd: join(FAKE_HOME, "ws", "blank"), hint: "   " }, // blank hint → dropped
    { name: "typed-hint", cwd: join(FAKE_HOME, "ws", "typed"), hint: 7 }, // non-string hint → dropped
    null,
  ]);
  assert.deepEqual(
    profiles.map((p) => p.name),
    ["alpha", "beta", "quiet"],
    "only well-shaped entries survive",
  );
  assert.equal(profiles[1].cwd, join(FAKE_HOME, "ws", "beta"), "~ expands against HOME");
  assert.equal(profiles[0].hint, "alpha hint", "hint passes through byte-for-byte");
  assert.equal(profiles[2].hint, undefined, "hintless profile stays hintless");
  assert.deepEqual(parseSessionProfiles("nope"), [], "non-array input → no rules");
  assert.deepEqual(parseSessionProfiles(undefined), []);
});

await test("profile resolution: first match wins, boundary-safe, neutral default", async () => {
  const profiles = parseSessionProfiles([
    { name: "alpha", cwd: join(FAKE_HOME, "ws", "alpha"), hint: "A" },
    { name: "beta", cwd: "~/ws/beta" },
  ]);
  assert.deepEqual(resolveSessionProfile(join(FAKE_HOME, "ws", "alpha"), profiles), {
    name: "alpha",
    hint: "A",
  });
  assert.deepEqual(
    resolveSessionProfile(join(FAKE_HOME, "ws", "alpha", "briefs"), profiles),
    { name: "alpha", hint: "A" },
    "subdirs of a profile root match",
  );
  assert.deepEqual(
    resolveSessionProfile(join(FAKE_HOME, "ws", "alpha-lookalike"), profiles),
    { name: NEUTRAL_SESSION_PROFILE },
    "sibling directory must not match by prefix accident",
  );
  assert.deepEqual(
    resolveSessionProfile(join(FAKE_HOME, "ws", "beta", "sub"), profiles),
    { name: "beta" },
    "a hintless match carries no hint",
  );
  assert.deepEqual(resolveSessionProfile(join(FAKE_HOME, "somewhere", "else"), profiles), {
    name: NEUTRAL_SESSION_PROFILE,
  });
  assert.deepEqual(resolveSessionProfile(undefined, profiles), {
    name: NEUTRAL_SESSION_PROFILE,
  });
  assert.deepEqual(resolveSessionProfile("", []), { name: NEUTRAL_SESSION_PROFILE });
  assert.deepEqual(
    resolveSessionProfile(join(FAKE_HOME, "ws", "alpha"), []),
    { name: NEUTRAL_SESSION_PROFILE },
    "defaults: no profiles → everyone neutral",
  );
});

await test("the config home is read fresh; missing or malformed → no profiles", async () => {
  mkdirSync(BRAID_DIR, { recursive: true });
  writeFileSync(
    CONFIG_PATH,
    JSON.stringify({
      sessionProfiles: [{ name: "alpha", cwd: join(FAKE_HOME, "ws", "alpha"), hint: "A" }],
    }),
    "utf-8",
  );
  assert.equal(readSessionProfiles().length, 1, "config home read");
  writeFileSync(CONFIG_PATH, "{ not json", "utf-8");
  assert.deepEqual(readSessionProfiles(), [], "malformed → no profiles");
  rmSync(CONFIG_PATH, { force: true });
  assert.deepEqual(readSessionProfiles(), [], "missing → no profiles");
});

await test("monthOf is local-time YYYY-MM; rollup window rolls over the year", async () => {
  assert.equal(monthOf(new Date(2026, 0, 15)), "2026-01");
  assert.equal(monthOf(new Date(2026, 10, 3)), "2026-11");
  const rollup = computeMonthlyRollup([], new Date(2026, 0, 15));
  assert.deepEqual(
    Object.keys(rollup),
    ["2026-01", "2025-12", "2025-11"],
    "current month first, then the two previous",
  );
});

await test("append-only store upserts by sessionId at fold time", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sr-store-"));
  const store = join(dir, "skills-sessions.jsonl");
  appendSessionRecord(rec("s1", "worker", "2026-08", false), store);
  appendSessionRecord(rec("s2", "orchestrator", "2026-08", false), store);
  // same session later: a load happened, month rolled over
  appendSessionRecord(rec("s1", "worker", "2026-09", true), store);

  const raw = readSessionRecords(store);
  assert.equal(raw.length, 3, "append-only file keeps every line");
  const folded = foldSessionRecords(raw);
  assert.equal(folded.length, 2, "one logical record per session");
  const s1 = folded.find((r) => r.sessionId === "s1");
  assert.equal(s1.hadSkillLoad, true, "hadSkillLoad ORs across appends");
  assert.equal(s1.month, "2026-09", "latest month wins (the load month)");
  assert.equal(s1.updatedAt, "2026-09-01T00:00:00.000Z", "newest timestamp kept");
  const s2 = folded.find((r) => r.sessionId === "s2");
  assert.equal(s2.hadSkillLoad, false);
  assert.equal(s2.month, "2026-08");
  rmSync(dir, { recursive: true, force: true });
});

await test("record normalization: names pass, legacy role strings keep folding, junk → neutral", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sr-normalize-"));
  const store = join(dir, "skills-sessions.jsonl");
  appendFileSync(
    store,
    [
      JSON.stringify(rec("n-alpha", "alpha", "2026-09", false)),
      JSON.stringify(rec("n-legacy-worker", "worker", "2026-09", false)),
      JSON.stringify(rec("n-legacy-orch", "orchestrator", "2026-09", false)),
      JSON.stringify(rec("n-garbage-num", 123, "2026-09", false)),
      JSON.stringify(rec("n-garbage-text", "two words", "2026-09", false)),
      JSON.stringify(rec("n-empty", "", "2026-09", false)),
      JSON.stringify({ sessionId: "n-missing", month: "2026-09", hadSkillLoad: false }),
    ].join("\n") + "\n",
    "utf-8",
  );
  const byId = new Map(
    foldSessionRecords(readSessionRecords(store)).map((r) => [r.sessionId, r.role]),
  );
  assert.equal(byId.get("n-alpha"), "alpha", "profile names pass through");
  assert.equal(byId.get("n-legacy-worker"), "worker", "legacy role strings keep folding as-is");
  assert.equal(byId.get("n-legacy-orch"), "orchestrator", "legacy role strings keep folding as-is");
  assert.equal(byId.get("n-garbage-num"), NEUTRAL_SESSION_PROFILE);
  assert.equal(byId.get("n-garbage-text"), NEUTRAL_SESSION_PROFILE);
  assert.equal(byId.get("n-empty"), NEUTRAL_SESSION_PROFILE);
  assert.equal(byId.get("n-missing"), NEUTRAL_SESSION_PROFILE);
  rmSync(dir, { recursive: true, force: true });
});

await test("store reader is tolerant: torn lines, blank lines, garbage files, missing files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sr-tolerant-"));
  const store = join(dir, "skills-sessions.jsonl");
  appendSessionRecord(rec("ok1", "worker", "2026-09", false), store);
  appendFileSync(store, "{ torn line\n", "utf-8");
  appendFileSync(store, "\n", "utf-8");
  appendSessionRecord(rec("ok2", "orchestrator", "2026-09", true), store);
  assert.equal(readSessionRecords(store).length, 2, "corrupt/blank lines skipped, valid kept");

  const garbage = join(dir, "garbage.jsonl");
  writeFileSync(garbage, "not json at all\n", "utf-8");
  assert.deepEqual(readSessionRecords(garbage), [], "garbage file reads as empty");
  assert.deepEqual(
    readSessionRecords(join(dir, "does-not-exist.jsonl")),
    [],
    "missing file reads as empty",
  );
  rmSync(dir, { recursive: true, force: true });
});

await test("monthly rollup math: 3-month window, profile buckets, rate rounding, neutral excluded", async () => {
  const now = new Date(2026, 8, 9, 12, 0, 0); // Sep 9 2026, local
  const records = [
    rec("w1", "alpha", "2026-09", true),
    rec("w2", "alpha", "2026-09", false),
    rec("o1", "beta", "2026-09", true),
    rec("w3", "alpha", "2026-08", true),
    rec("o2", "beta", "2026-08", false),
    rec("w4", "alpha", "2026-07", true),
    rec("w5", "alpha", "2026-07", false),
    rec("w5b", "alpha", "2026-07", false),
    rec("w6", "alpha", "2026-06", true), // outside the window
    rec("x1", NEUTRAL_SESSION_PROFILE, "2026-09", true), // excluded from the rollup
  ];
  const rollup = computeMonthlyRollup(records, now);
  assert.deepEqual(rollup["2026-09"].alpha, {
    sessions: 2,
    sessionsWithLoad: 1,
    adoptionRate: 0.5,
  });
  assert.deepEqual(rollup["2026-09"].beta, {
    sessions: 1,
    sessionsWithLoad: 1,
    adoptionRate: 1,
  });
  assert.deepEqual(rollup["2026-08"].alpha, { sessions: 1, sessionsWithLoad: 1, adoptionRate: 1 });
  assert.deepEqual(rollup["2026-08"].beta, {
    sessions: 1,
    sessionsWithLoad: 0,
    adoptionRate: 0,
  });
  assert.deepEqual(
    rollup["2026-07"].alpha,
    { sessions: 3, sessionsWithLoad: 1, adoptionRate: 0.33 },
    "rate rounds to 2 decimals",
  );
  assert.equal(rollup["2026-06"], undefined, "months outside the window are not reported");
  assert.equal(
    rollup["2026-09"][NEUTRAL_SESSION_PROFILE],
    undefined,
    "neutral bucket excluded from the rollup",
  );

  const up = computeMonthlyRollup(
    [
      rec("a", "alpha", "2026-09", true),
      rec("b", "alpha", "2026-09", true),
      rec("c", "alpha", "2026-09", false),
    ],
    now,
  );
  assert.equal(up["2026-09"].alpha.adoptionRate, 0.67, "2/3 rounds up");
});

await test("agent-loop wiring: start record once per session, detected read flips hadSkillLoad", async () => {
  writeProfileConfig();
  const pi = fakePi();
  registerAutoInject(pi);
  const ctx = {
    sessionManager: { getSessionId: () => "sess-e2e-worker" },
    cwd: join(FAKE_HOME, "projects", "agents", "pi-braid"),
  };
  await pi.handlers.before_agent_start({ prompt: "just talk" }, ctx);
  let mine = readSessionRecords(SESSIONS_FILE).filter((r) => r.sessionId === "sess-e2e-worker");
  assert.equal(mine.length, 1, "start record written on the first turn");
  assert.equal(mine[0].role, "worker", "project checkout cwd → worker");
  assert.equal(mine[0].hadSkillLoad, false, "no load yet");

  await pi.handlers.before_agent_start({ prompt: "talk again" }, ctx);
  mine = readSessionRecords(SESSIONS_FILE).filter((r) => r.sessionId === "sess-e2e-worker");
  assert.equal(mine.length, 1, "second turn does not duplicate the start record");

  pi.handlers.tool_result(
    {
      toolName: "read",
      input: { path: "/tmp/e2e-skill/SKILL.md" },
      content: [{ type: "text", text: "---\nname: e2e-skill\n---\nbody" }],
    },
    ctx,
  );
  mine = readSessionRecords(SESSIONS_FILE).filter((r) => r.sessionId === "sess-e2e-worker");
  assert.equal(mine.length, 2, "detected read appends a load record");
  assert.equal(mine[1].hadSkillLoad, true, "load record carries hadSkillLoad");
  const folded = foldSessionRecords(readSessionRecords(SESSIONS_FILE)).find(
    (r) => r.sessionId === "sess-e2e-worker",
  );
  assert.equal(folded.hadSkillLoad, true, "folded record counts the session as an adoption");
});

await test("a LOADED probe claim never marks the session as an adoption", async () => {
  writeProfileConfig();
  const pi = fakePi();
  registerAutoInject(pi);
  const ctx = {
    sessionManager: { getSessionId: () => "sess-claim-only" },
    cwd: join(FAKE_HOME, ".pi", "agent", "braid", "orchestrator"),
  };
  await pi.handlers.before_agent_start({ prompt: "hello there" }, ctx);
  recordSkillClaim(ctx, "some-skill");
  const folded = foldSessionRecords(readSessionRecords(SESSIONS_FILE)).find(
    (r) => r.sessionId === "sess-claim-only",
  );
  assert.ok(folded, "start record exists");
  assert.equal(folded.role, NEUTRAL_SESSION_PROFILE, "cwd outside every profile → neutral");
  assert.equal(folded.hadSkillLoad, false, "verbal claim alone must not flip the flag");
});

await test("a ctx without session data records nothing and never throws", async () => {
  const pi = fakePi();
  registerAutoInject(pi);
  const before = readSessionRecords(SESSIONS_FILE).length;
  await pi.handlers.before_agent_start({ prompt: "no session manager here" }, fakeCtx());
  pi.handlers.tool_result(
    {
      toolName: "read",
      input: { path: "/tmp/orphan/SKILL.md" },
      content: [{ type: "text", text: "---\nname: orphan-skill\n---\nbody" }],
    },
    fakeCtx(),
  );
  assert.equal(readSessionRecords(SESSIONS_FILE).length, before, "no records without a session id");
});

await test("skill_stats surfaces the monthly rollup additively", async () => {
  const { default: skillsToolExtension } =
    await import("../../../../dist/extensions/core/skills-tool/index.js?sr-monthly");
  const pi = fakePi();
  skillsToolExtension(pi);
  const def = pi.tools.find((t) => t.name === "skill_stats");
  assert.ok(def, "skill_stats tool registered");

  const before = JSON.parse(
    (await def.execute("id", {}, undefined, undefined, fakeCtx())).content[0].text,
  );
  // Shape: 3 months, current first, per-profile buckets with the 3 fields; legacy fields untouched.
  assert.ok(before.monthly, "monthly section present");
  const monthKeys = Object.keys(before.monthly);
  assert.equal(monthKeys.length, 3, "current + previous 2 months");
  assert.equal(monthKeys[0], monthOf(new Date()), "current month is the first key");
  for (const key of monthKeys) {
    for (const profile of Object.keys(before.monthly[key])) {
      assert.notEqual(profile, NEUTRAL_SESSION_PROFILE, "neutral bucket stays out of the rollup");
      assert.deepEqual(
        Object.keys(before.monthly[key][profile]).sort(),
        ["adoptionRate", "sessions", "sessionsWithLoad"],
        "profile bucket fields",
      );
    }
  }
  for (const key of ["sessionHasSkillLoad", "skills", "allTime", "allTimeTotals"]) {
    assert.ok(key in before, `backward-compat field ${key} still present`);
  }

  // Deltas: one alpha-with-load, one beta-without, one neutral in the current month.
  const current = monthOf(new Date());
  const beforeAlpha = before.monthly[current].alpha ?? { sessions: 0, sessionsWithLoad: 0 };
  const beforeBeta = before.monthly[current].beta ?? { sessions: 0, sessionsWithLoad: 0 };
  appendSessionRecord(rec("roll-alpha", "alpha", current, true), SESSIONS_FILE);
  appendSessionRecord(rec("roll-beta", "beta", current, false), SESSIONS_FILE);
  appendSessionRecord(rec("roll-neutral", NEUTRAL_SESSION_PROFILE, current, true), SESSIONS_FILE);
  const result = await def.execute("id", {}, undefined, undefined, fakeCtx());
  const after = JSON.parse(result.content[0].text);
  assert.equal(after.monthly[current].alpha.sessions, beforeAlpha.sessions + 1);
  assert.equal(after.monthly[current].alpha.sessionsWithLoad, beforeAlpha.sessionsWithLoad + 1);
  assert.equal(after.monthly[current].beta.sessions, beforeBeta.sessions + 1);
  assert.equal(after.monthly[current].beta.sessionsWithLoad, beforeBeta.sessionsWithLoad);
  assert.equal(
    after.monthly[current][NEUTRAL_SESSION_PROFILE],
    undefined,
    "neutral bucket stays out",
  );
  assert.ok(result.details.monthly, "details carry the monthly rollup too");
});
}
