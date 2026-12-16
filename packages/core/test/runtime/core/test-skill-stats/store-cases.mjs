/**
 * Store and counter cases for the skill adoption counters fixture: session
 * counter semantics, the durable file shape, persistence round-trips and
 * corrupt/malformed-file recovery.
 *
 * Registration factory: the entry fixture calls registerStoreCases(shared) at
 * load, after HOME is redirected to the temp braid dir; this module registers
 * nothing and asserts nothing when the runner loads it on its own.
 */
import { strict as assert } from "node:assert";
import { chmodSync, readdirSync, writeFileSync } from "node:fs";

export async function registerStoreCases(ctx) {
  const {
    test,
    BRAID_DIR,
    USAGE_FILE,
    fakeCtx,
    freshAutoInject,
    readUsageFile,
    recordSkillSuggestion,
    recordSkillLoad,
    recordSkillClaim,
    recordSkillFullDelivery,
    getSkillStats,
    getDurableSkillStats,
  } = ctx;

// ── session counters keep their semantics (contract 1 + 2) ──────────────────

await test("recordSkillSuggestion increments suggested in session state and durable store", async () => {
  const ctx = fakeCtx();
  recordSkillSuggestion(ctx, ["counter-a"]);
  assert.equal(getSkillStats(ctx)["counter-a"].suggested, 1, "session suggested");
  const durable = getDurableSkillStats()["counter-a"];
  assert.equal(durable.suggested, 1, "durable suggested");
  assert.match(durable.lastAt, /^\d{4}-\d{2}-\d{2}T/, "lastAt is an ISO timestamp");
});

await test("recordSkillLoad increments loaded on both session and durable stores", async () => {
  const ctx = fakeCtx();
  recordSkillLoad(ctx, "counter-a");
  recordSkillLoad(ctx, "counter-a");
  assert.equal(getSkillStats(ctx)["counter-a"].loaded, 2, "session loaded");
  assert.equal(getSkillStats(ctx)["counter-a"].actual, 2, "session actual");
  assert.equal(getSkillStats(ctx)["counter-a"].claimed, 0, "no claims yet");
  assert.equal(getDurableSkillStats()["counter-a"].loaded, 2, "durable loaded");
  assert.equal(getDurableSkillStats()["counter-a"].actual, 2, "durable actual");
});

await test("a probe claim records claimed+loaded without touching actual", async () => {
  const ctx = fakeCtx();
  recordSkillClaim(ctx, "claim-only");
  assert.equal(getSkillStats(ctx)["claim-only"].claimed, 1, "session claim");
  assert.equal(getDurableSkillStats()["claim-only"].claimed, 1, "durable claim");
  assert.equal(getDurableSkillStats()["claim-only"].loaded, 1, "durable loaded sums");
  assert.equal(getDurableSkillStats()["claim-only"].actual, 0, "no detected read");
});

await test("a full-body delivery is counted beside the suggestion, not instead of it", async () => {
  const ctx = fakeCtx();
  recordSkillSuggestion(ctx, ["body-skill"]);
  recordSkillFullDelivery(ctx, "body-skill");
  const s = getSkillStats(ctx)["body-skill"];
  assert.equal(s.suggested, 1, "the message was a suggestion");
  assert.equal(s.fullBody, 1, "and its body arrived first-class");
  assert.equal(s.loaded, 0, "a delivery is not a load");
  const d = getDurableSkillStats()["body-skill"];
  assert.equal(d.suggested, 1, "durable suggested");
  assert.equal(d.fullBody, 1, "durable fullBody");
  assert.equal(d.loaded, 0, "the body tier is separable from the load counter");
  // An empty name writes nothing: the row would belong to no skill.
  recordSkillFullDelivery(ctx, "");
  assert.deepEqual(
    Object.keys(getSkillStats(ctx)).sort(),
    ["body-skill"],
    "an empty name adds no row",
  );
});

await test("claims and reads sum into loaded in the durable store", async () => {
  const ctx = fakeCtx();
  recordSkillClaim(ctx, "mixed-skill");
  recordSkillClaim(ctx, "mixed-skill");
  recordSkillLoad(ctx, "mixed-skill");
  const d = getDurableSkillStats()["mixed-skill"];
  assert.equal(d.claimed, 2);
  assert.equal(d.actual, 1);
  assert.equal(d.loaded, 3, "loaded = claimed + actual");
  assert.equal(d.suggested, 0);
});

await test("recordSkillLoad ignores an empty name (no session, no durable entry)", async () => {
  const ctx = fakeCtx();
  recordSkillLoad(ctx, "");
  assert.deepEqual(getSkillStats(ctx), {});
  assert.equal(getDurableSkillStats()[""], undefined);
});

// ── durable file shape + atomic-ish write ────────────────────────────────────

await test("usage file exists after recording with the full counter shape", async () => {
  const file = readUsageFile();
  assert.ok(file["counter-a"], "counter-a entry present on disk");
  assert.equal(typeof file["counter-a"].suggested, "number");
  assert.equal(typeof file["counter-a"].loaded, "number");
  assert.equal(typeof file["counter-a"].claimed, "number");
  assert.equal(typeof file["counter-a"].actual, "number");
  assert.equal(typeof file["counter-a"].lastAt, "string");
});

await test("write is atomic-ish: no temp files left behind in the braid dir", async () => {
  recordSkillSuggestion(fakeCtx(), ["counter-b"]);
  const leftovers = readdirSync(BRAID_DIR).filter((f) => f.includes(".tmp"));
  assert.deepEqual(leftovers, [], "temp write file must be renamed away");
});

// ── persistence round-trip: fresh module state reads back from disk ─────────

await test("round-trip: fresh module state reads persisted counters from disk", async () => {
  const fresh = await freshAutoInject("roundtrip");
  const durable = fresh.getDurableSkillStats();
  assert.equal(durable["counter-a"].suggested, 1, "suggested survives restart");
  assert.equal(durable["counter-a"].loaded, 2, "loaded survives restart");
  assert.equal(durable["counter-a"].actual, 2, "actual survives restart");
  assert.equal(durable["counter-a"].claimed, 0, "claimed survives restart");
  assert.ok(durable["counter-a"].lastAt, "lastAt survives restart");
  assert.equal(durable["counter-a"].epoch, "delivered", "epoch survives restart");
});

await test("round-trip: fresh module state writes through to the same file", async () => {
  const fresh = await freshAutoInject("writethrough");
  fresh.recordSkillLoad(fakeCtx(), "roundtrip-skill");
  const onDisk = readUsageFile();
  assert.equal(onDisk["roundtrip-skill"].loaded, 1, "fresh-process write landed on disk");
});

await test("session and durable scopes coexist for a new session", async () => {
  const ctx = fakeCtx();
  assert.deepEqual(getSkillStats(ctx), {}, "session counters start empty for a new session");
  assert.ok(getDurableSkillStats()["counter-a"], "durable history retained");
});

// ── corrupt / malformed file → fresh start, never throw (contract 3) ────────

await test("corrupt file → fresh start, then repair on next write", async () => {
  writeFileSync(USAGE_FILE, "{{{not json at all", "utf-8");
  const fresh = await freshAutoInject("corrupt");
  assert.deepEqual(fresh.getDurableSkillStats(), {}, "corrupt file must read as fresh");
  // Next recording must not throw AND must repair the file.
  fresh.recordSkillSuggestion(fakeCtx(), ["repaired"]);
  const onDisk = readUsageFile(); // throws if not valid JSON
  assert.equal(onDisk["repaired"].suggested, 1, "repair write landed as valid JSON");
});

await test("valid-but-wrong JSON shapes → fresh start, no throw", async () => {
  const bads = ["[]", '"string"', "42", "null"];
  for (let i = 0; i < bads.length; i++) {
    writeFileSync(USAGE_FILE, bads[i], "utf-8");
    const fresh = await freshAutoInject(`shape-${i}`);
    assert.deepEqual(fresh.getDurableSkillStats(), {}, `input ${bads[i]} must start fresh`);
  }
});

await test("per-entry garbage is dropped, valid entries kept, no throw", async () => {
  writeFileSync(
    USAGE_FILE,
    JSON.stringify({
      good: { suggested: 3, loaded: 1, lastAt: "2026-09-05T00:00:00.000Z" },
      arr: [1, 2],
      num: 7,
      nul: null,
      partial: { suggested: "nope" },
    }),
    "utf-8",
  );
  const fresh = await freshAutoInject("sanitized");
  const durable = fresh.getDurableSkillStats();
  // legacy `good`row: loads normalize to actual, claimed 0, epoch mixed
  assert.deepEqual(durable.good, {
    suggested: 3,
    loaded: 1,
    claimed: 0,
    actual: 1,
    fullBody: 0,
    reloads: 0,
    lastAt: "2026-09-05T00:00:00.000Z",
    epoch: "mixed",
  });
  assert.equal(durable.arr, undefined);
  assert.equal(durable.num, undefined);
  assert.equal(durable.nul, undefined);
  // partial: fields coerced to defaults rather than trusted
  assert.deepEqual(durable.partial, {
    suggested: 0,
    loaded: 0,
    claimed: 0,
    actual: 0,
    fullBody: 0,
    reloads: 0,
    lastAt: "",
    epoch: "mixed",
  });
  // writing still works from the sanitized state
  fresh.recordSkillLoad(fakeCtx(), "good");
  assert.equal(readUsageFile()["good"].loaded, 2);
});

await test("legacy rows load without migration errors: actual defaults to loaded, claimed to 0", async () => {
  writeFileSync(
    USAGE_FILE,
    JSON.stringify({
      legacy: { suggested: 20, loaded: 9, lastAt: "2026-09-01T00:00:00.000Z" },
    }),
    "utf-8",
  );
  const fresh = await freshAutoInject("legacy");
  const durable = fresh.getDurableSkillStats();
  assert.deepEqual(durable.legacy, {
    suggested: 20,
    loaded: 9,
    claimed: 0,
    actual: 9,
    fullBody: 0,
    reloads: 0,
    lastAt: "2026-09-01T00:00:00.000Z",
    epoch: "mixed",
  });
  // a new claim on top of a legacy row keeps the counters consistent
  fresh.recordSkillClaim(fakeCtx(), "legacy");
  const onDisk = readUsageFile()["legacy"];
  assert.equal(onDisk.claimed, 1);
  assert.equal(onDisk.actual, 9);
  assert.equal(onDisk.loaded, 10);
});

await test("unwritable braid dir → persistence error swallowed, record still succeeds", async () => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    console.log(" [skip] running as root — chmod isolation not effective");
    return;
  }
  const fresh = await freshAutoInject("eacces");
  chmodSync(BRAID_DIR, 0o500); // r-x: creating the temp write file must fail
  try {
    // Must NOT throw — best-effort persistence on the whisper path.
    fresh.recordSkillSuggestion(fakeCtx(), ["eacces-skill"]);
  } finally {
    chmodSync(BRAID_DIR, 0o755);
  }
  // In-memory store still recorded the event even though the flush failed.
  assert.equal(fresh.getDurableSkillStats()["eacces-skill"].suggested, 1);
});
}
