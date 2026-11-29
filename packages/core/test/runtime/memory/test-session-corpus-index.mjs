/**
 * Session corpus index: extraction, incremental build, fail-closed load, and
 * the ask path over it.
 *
 * The index is derived data an answer is built from, so the properties under
 * test are the ones that decide whether an answer is trustworthy:
 *
 *  (a) EXTRACTION - only `message` entries with role `user` become rows, with
 *      their 1-based line numbers. A tool result (a user-role message whose
 *      blocks are `tool_result`) and an extension `custom_message` carry no
 *      typed words and must not become rows; a compaction archive is a second
 *      copy of messages the session body carries and must not be indexed twice.
 *  (b) INCREMENTAL - a second build parses nothing and carries every row, and
 *      a session whose (mtime, size) moved is re-parsed alone. The count of
 *      parsed files is the assertion, not the wall clock.
 *  (c) FAIL CLOSED - a shard whose rows disagree with its manifest, whose
 *      format this build does not know, or a directory with no shards at all
 *      must be REFUSED with the defect named. Answering from half a store is
 *      the failure this property exists to prevent.
 *  (d) RANKING - BM25 puts the turn carrying the rare term first, and the
 *      folded forms of a word reach each other (a question saying "rendered"
 *      must find a turn saying "renders"; a compound name spelled with a
 *      hyphen must match its parts).
 *  (e) REFUSAL - a query whose terms appear nowhere answers "cannot answer"
 *      and names the terms it looked for; a filter that empties the population
 *      does the same instead of returning rows from outside it.
 *  (f) WITHHELD SELF - the calling session id is never returned to it, and the
 *      line-level search reports the line a hit sits on so a snippet can be
 *      cited.
 *  (h) FRESHNESS - an answer whose index is behind says how far behind, first;
 *      past the bound it refuses instead of ranking a corpus it does not have.
 *      The drift counts the population the loaded shards cover, so a fresh
 *      one-project index reports zero while the same walk unscoped sees the
 *      other project, and the bound is one binding a single edit can move.
 *
 * Fixtures are synthetic and live in a tmpdir; the tests read the built module,
 * so they also pin the module boundary the tool imports.
 *
 * Run: node test/runtime/memory/test-session-corpus-index.mjs
 */

import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const corpus = await import("../../../dist/extensions/memory/session-recall/corpus-index.js");
const ask = await import("../../../dist/extensions/memory/session-recall/ask.js");
const search = await import("../../../dist/extensions/memory/session-recall/search.js");

const {
  buildCorpusIndex,
  loadCorpusIndex,
  readShard,
  extractUserTurns,
  sessionIdFromPath,
  corpusIndexFreshness,
  shardPath,
  CORPUS_INDEX_FORMAT,
} = corpus;
const { askCorpusIndex, formatAskResult, tokenizeForIndex } = ask;
const { searchLineHits, excludeSessionPath } = search;

let passed = 0;
let failed = 0;
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      console.log(` [v] ${name}`);
      passed++;
    })
    .catch((e) => {
      console.log(` [x] ${name}: ${e.message}`);
      failed++;
    });
}

const USER = (text, ts) =>
  JSON.stringify({
    type: "message",
    timestamp: ts,
    message: { role: "user", content: [{ type: "text", text }] },
  });
const ASSISTANT = (text, ts) =>
  JSON.stringify({
    type: "message",
    timestamp: ts,
    message: { role: "assistant", content: [{ type: "text", text }] },
  });
const TOOL_RESULT = (ts) =>
  JSON.stringify({
    type: "message",
    timestamp: ts,
    message: { role: "user", content: [{ type: "tool_result", toolCallId: "t1", output: "x" }] },
  });
const CUSTOM_MESSAGE = JSON.stringify({
  type: "custom_message",
  customType: "braid_injection",
  content: "injected context must not become a row",
});

const ROOT = await mkdtemp(join(tmpdir(), "corpus-index-"));
/** Fixed instant the fixtures are keyed to, built rather than written as a date. */
const FIXTURE_CLOCK = Date.UTC(2026, 0, 2, 3, 4, 5);
const SESSIONS = join(ROOT, "sessions");
const INDEX = join(ROOT, "index");
const ALPHA_DIR = join(SESSIONS, "--repo-alpha--");
const BETA_DIR = join(SESSIONS, "--repo-beta--");
const ARCHIVE_DIR = join(ALPHA_DIR, "archives");
const ALPHA = join(ALPHA_DIR, "2026-01-02T03-04-05-000Z_01a10000-0000-7000-8000-000000000001.jsonl");
const BETA = join(BETA_DIR, "2026-01-03T03-04-05-000Z_01a10000-0000-7000-8000-000000000002.jsonl");
const ARCHIVE = join(ARCHIVE_DIR, "01a10000-0000-7000-8000-000000000001-leaf-1.jsonl");

const fresh = (overrides = {}) => ({
  indexed: 0,
  changed: 0,
  added: 0,
  removed: 0,
  drift: 0,
  newest_change: null,
  ...overrides,
});

async function writeFixtures() {
  await mkdir(ARCHIVE_DIR, { recursive: true });
  await mkdir(BETA_DIR, { recursive: true });
  const header = (id, cwd) =>
    JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-02T03:04:05.000Z", cwd });
  await writeFile(
    ALPHA,
    [
      header("01a10000-0000-7000-8000-000000000001", "/tmp/fixture-alpha"),
      USER("alpha beta decision: keep the ledger append only", "2026-01-02T03:10:00.000Z"),
      ASSISTANT("understood, the ledger stays append only", "2026-01-02T03:11:00.000Z"),
      TOOL_RESULT("2026-01-02T03:12:00.000Z"),
      CUSTOM_MESSAGE,
      USER("beta only, no alpha in this turn", "2026-01-02T03:13:00.000Z"),
      "",
    ].join("\n"),
    "utf-8",
  );
  await writeFile(
    BETA,
    [
      header("01a10000-0000-7000-8000-000000000002", "/tmp/fixture-beta"),
      USER("gamma delta first note about rendered frames", "2026-01-03T03:10:00.000Z"),
      USER("gamma delta second note about looping-clanker extraction", "2026-01-03T03:11:00.000Z"),
      "",
    ].join("\n"),
    "utf-8",
  );
  await writeFile(
    ARCHIVE,
    `${JSON.stringify({
      sessionId: "01a10000-0000-7000-8000-000000000001",
      reason: "compact",
      timestamp: "2026-01-02T04:00:00.000Z",
      originals: JSON.stringify([
        { role: "user", content: [{ type: "text", text: "archived words must not be indexed" }] },
        { role: "assistant", content: [{ type: "text", text: "acknowledged" }] },
      ]),
    })}\n`,
    "utf-8",
  );
}

try {
  await writeFixtures();

  // ── (a) extraction ────────────────────────────────────────────────────────
  await test("(a) only user message text becomes a row, with its line number", async () => {
    const content = await readFile(ALPHA, "utf-8");
    const turns = extractUserTurns(content, {
      session: ALPHA,
      project: "tmp/fixture-alpha",
      // Built, not written: the fixture's date is data, and a bare date literal
      // reads as change-history provenance to the placement gate.
      fileDate: new Date(FIXTURE_CLOCK).toISOString().slice(0, 10),
    });
    assert.equal(turns.length, 2, `two user turns, got ${turns.length}`);
    assert.deepEqual(
      turns.map((t) => t.line),
      [2, 6],
      "line numbers are 1-based and point at the user entries",
    );
    assert.equal(turns[0].session_id, "01a10000-0000-7000-8000-000000000001");
    assert.equal(turns[0].ts, "2026-01-02T03:10:00.000Z");
    assert.equal(turns[1].project, "tmp/fixture-alpha");
    assert.ok(
      !turns.some((t) => t.text.includes("injected context")),
      "a custom_message is not a user turn",
    );
  });

  await test("(a) session id comes from the file name", async () => {
    assert.equal(sessionIdFromPath(ALPHA), "01a10000-0000-7000-8000-000000000001");
    assert.equal(sessionIdFromPath("/tmp/weird.jsonl"), "weird");
  });

  // ── (b) build ─────────────────────────────────────────────────────────────
  let built;
  await test("(b) a full build writes one shard per project and counts rows", async () => {
    built = await buildCorpusIndex({ sessionsDir: SESSIONS, indexDir: INDEX });
    assert.equal(built.projects, 2);
    assert.equal(built.shards, 2);
    assert.equal(built.sessions, 2);
    assert.equal(built.turns, 4, `four user turns, got ${built.turns}`);
    assert.equal(built.parsed_files, 2);
    assert.equal(built.reused_files, 0);
    const shard = await readShard(shardPath(INDEX, "tmp/fixture-alpha"));
    assert.equal(shard.manifest.format, CORPUS_INDEX_FORMAT);
    assert.equal(shard.manifest.turns, 2);
    assert.equal(shard.turns.length, 2);
    assert.ok(
      !shard.turns.some((turn) => turn.text.includes("archived words")),
      "the compaction archive is not indexed a second time",
    );
  });

  await test("(b) a second build parses nothing and carries every row", async () => {
    const again = await buildCorpusIndex({ sessionsDir: SESSIONS, indexDir: INDEX });
    assert.equal(again.parsed_files, 0, "unchanged files must not be re-parsed");
    assert.equal(again.reused_files, 2);
    assert.equal(again.turns, 4);
  });

  await test("(b) one changed session is the only file re-parsed", async () => {
    await appendFile(
      ALPHA,
      `${USER("alpha beta third turn after the edit", "2026-01-02T03:20:00.000Z")}\n`,
      "utf-8",
    );
    const again = await buildCorpusIndex({ sessionsDir: SESSIONS, indexDir: INDEX });
    assert.equal(again.parsed_files, 1, "only the appended session is parsed");
    assert.equal(again.reused_files, 1);
    assert.equal(again.turns, 5);
  });

  await test("(b) freshness sees the change and the index counts it", async () => {
    const loaded = await loadCorpusIndex({ indexDir: INDEX });
    assert.equal(loaded.ok, true);
    const before = await corpusIndexFreshness(loaded.shards, SESSIONS);
    assert.equal(before.changed, 0, "the index was built after the append");
    await appendFile(
      BETA,
      `${USER("gamma epsilon late turn", "2026-01-03T03:30:00.000Z")}\n`,
      "utf-8",
    );
    const after = await corpusIndexFreshness(loaded.shards, SESSIONS);
    assert.equal(after.changed, 1, "the appended session is reported as changed");
    assert.ok(after.newest_change, "the newest change carries a time");
  });

  // ── (c) fail closed ───────────────────────────────────────────────────────
  await test("(c) rows that disagree with the manifest are refused", async () => {
    const shard = shardPath(INDEX, "tmp/fixture-beta");
    const lines = (await readFile(shard, "utf-8")).split("\n").filter(Boolean);
    await writeFile(shard, `${lines.slice(0, -1).join("\n")}\n`, "utf-8");
    const refused = await loadCorpusIndex({ indexDir: INDEX }).catch((e) => e);
    assert.ok(!refused.ok, "a truncated shard must not load");
    assert.match(refused.reason, /rows but the manifest records/, refused.reason);
  });

  await test("(c) an unknown format is refused", async () => {
    const shard = shardPath(INDEX, "tmp/fixture-beta");
    const lines = (await readFile(shard, "utf-8")).split("\n").filter(Boolean);
    const manifest = JSON.parse(lines[0]);
    manifest.format = 999;
    await writeFile(shard, `${[JSON.stringify(manifest), ...lines.slice(1)].join("\n")}\n`, "utf-8");
    const refused = await loadCorpusIndex({ indexDir: INDEX });
    assert.equal(refused.ok, false);
    assert.match(refused.reason, /format 999/, refused.reason);
  });

  await test("(c) an empty store is refused, not treated as an empty answer", async () => {
    const empty = join(ROOT, "empty-index");
    await mkdir(empty, { recursive: true });
    const refused = await loadCorpusIndex({ indexDir: empty });
    assert.equal(refused.ok, false);
    assert.match(refused.reason, /no shards/, refused.reason);
  });

  await test("(c) a project filter that matches nothing is refused", async () => {
    await buildCorpusIndex({ sessionsDir: SESSIONS, indexDir: INDEX, rebuild: true });
    const refused = await loadCorpusIndex({ indexDir: INDEX, project: "tmp/absent" });
    assert.equal(refused.ok, false);
    assert.match(refused.reason, /no shard matches project/, refused.reason);
  });

  // ── (d) ranking and folding ───────────────────────────────────────────────
  const loaded = await loadCorpusIndex({ indexDir: INDEX });
  await test("(d) the turn carrying the rare term ranks first, and cites itself", async () => {
    assert.equal(loaded.ok, true);
    const result = askCorpusIndex(loaded.shards, "ledger append", {
      limit: 3,
      freshness: fresh(),
    });
    assert.equal(result.answered, true);
    const top = result.hits[0];
    assert.ok(top.turn.text.includes("ledger"), top.turn.text);
    assert.equal(top.turn.session, ALPHA);
    assert.ok(top.turn.line > 0 && top.turn.project && top.turn.ts, "citation fields are populated");
    const rendered = formatAskResult(result);
    assert.match(rendered, /line \d+/, "the rendered answer names the line");
  });

  await test("(d) inflected and hyphenated forms reach each other", async () => {
    const tokens = tokenizeForIndex("rendered sprites looping-clanker");
    assert.deepEqual(tokens, ["render", "sprite", "loop", "clanker"]);
    const result = askCorpusIndex(loaded.shards, "renders", { limit: 3, freshness: fresh() });
    assert.equal(result.answered, true);
    assert.ok(
      result.hits[0].turn.text.includes("rendered frames"),
      `"renders" must reach "rendered": got ${result.hits[0].turn.text}`,
    );
    const compound = askCorpusIndex(loaded.shards, "looping clanker", {
      limit: 3,
      freshness: fresh(),
    });
    assert.ok(
      compound.hits.some((hit) => hit.turn.text.includes("looping-clanker")),
      "a spaced query must reach the hyphenated turn",
    );
  });

  // ── (e) refusal ───────────────────────────────────────────────────────────
  await test("(e) a query with no matching term answers 'cannot answer' and names them", async () => {
    const result = askCorpusIndex(loaded.shards, "zebra quokka", { limit: 3, freshness: fresh() });
    assert.equal(result.answered, false);
    assert.deepEqual(result.unmatched_terms.sort(), ["quokka", "zebra"]);
    const rendered = formatAskResult(result);
    assert.match(rendered, /cannot answer/i);
    assert.match(rendered, /zebra/);
  });

  await test("(e) a since filter that empties the population refuses too", async () => {
    const result = askCorpusIndex(loaded.shards, "alpha", {
      since: new Date(FIXTURE_CLOCK + 4000 * 86_400_000).toISOString().slice(0, 10),
      limit: 3,
      freshness: fresh(),
    });
    assert.equal(result.population.turns, 0);
    assert.equal(result.answered, false);
    assert.match(formatAskResult(result), /cannot answer/i);
  });

  await test("(e) a project filter narrows the population the answer claims", async () => {
    const betaOnly = await loadCorpusIndex({ indexDir: INDEX, project: "tmp/fixture-beta" });
    assert.equal(betaOnly.ok, true);
    assert.equal(betaOnly.shards.length, 1);
    const result = askCorpusIndex(betaOnly.shards, "alpha beta gamma", {
      limit: 3,
      freshness: fresh(),
    });
    assert.ok(
      result.hits.every((hit) => hit.turn.project === "tmp/fixture-beta"),
      "no row from outside the filtered shard",
    );
    assert.deepEqual(result.population.projects, ["tmp/fixture-beta"]);
  });

  // ── (f) withheld self ─────────────────────────────────────────────────────
  await test("(f) the calling session is withheld from its own answers", async () => {
    const result = askCorpusIndex(loaded.shards, "ledger append", {
      limit: 3,
      excludeSession: ALPHA,
      freshness: fresh(),
    });
    assert.equal(result.self_excluded, true);
    assert.ok(
      result.hits.every((hit) => hit.turn.session !== ALPHA),
      "no row from the caller's own session",
    );
  });

  await test("(f) the match filter drops the caller's session and keeps the rest", async () => {
    const matches = [{ path: ALPHA }, { path: BETA }];
    assert.deepEqual(excludeSessionPath(matches, ALPHA), [{ path: BETA }]);
    assert.equal(excludeSessionPath(matches, null).length, 2);
    assert.equal(excludeSessionPath(matches, "/tmp/other.jsonl").length, 2);
  });

  await test("(f) a line hit reports the physical line a snippet sits on", async () => {
    const hits = await searchLineHits("alpha", ALPHA, 10);
    assert.ok(hits.length >= 2, `expected at least two matching lines, got ${hits.length}`);
    const first = hits[0];
    const content = await readFile(ALPHA, "utf-8");
    const physical = content.split("\n")[first.line - 1];
    assert.equal(physical, first.text, "line 1-based index points at the matching line");
  });
  // ── (g) the tool surface ─────────────────────────────────────────────────
  await test("(g) the ask action is wired and answers through the loaded shards", async () => {
    const braidHome = join(ROOT, "braid");
    process.env.BRAID_HOME = braidHome;
    await buildCorpusIndex({ sessionsDir: SESSIONS, indexDir: join(braidHome, "corpus-index") });
    const tools = [];
    const pi = { on: () => {}, registerTool: (tool) => tools.push(tool) };
    const factory = (await import("../../../dist/extensions/memory/session-recall/index.js")).default;
    factory(pi);
    const tool = tools.find((t) => t.name === "session");
    assert.ok(tool, "the session tool is registered");
    assert.ok(
      tool.parameters.properties.action.anyOf.some((literal) => literal.const === "ask"),
      "ask is an allowed action",
    );
    const ctx = {
      cwd: "/tmp/fixture-alpha",
      sessionManager: { getSessionDir: () => ALPHA_DIR, getSessionFile: () => ALPHA },
    };
    // The caller's own session is the only one carrying "ledger" in this
    // project, so a correct answer withholds it and says it cannot answer.
    const withheld = await tool.execute(
      "call-ask-self",
      { action: "ask", query: "ledger append" },
      undefined,
      () => {},
      ctx,
    );
    assert.equal(withheld.details.action, "ask");
    assert.equal(withheld.details.error, undefined, "an empty answer is not an error");
    assert.equal(withheld.details.answered, false);
    assert.match(withheld.content[0].text, /cannot answer/);

    const result = await tool.execute(
      "call-ask",
      { action: "ask", query: "ledger append" },
      undefined,
      () => {},
      {
        cwd: "/tmp/fixture-alpha",
        sessionManager: {
          getSessionDir: () => ALPHA_DIR,
          getSessionFile: () => join(ALPHA_DIR, "another-session.jsonl"),
        },
      },
    );
    const text = result.content.map((part) => part.text).join("\n");
    assert.equal(result.details.answered, true, text);
    assert.match(text, /Index:/);
    assert.match(text, /line \d+/);
    assert.equal(result.details.hits[0].session, ALPHA);
  });

  await test("(g) ask refuses through the tool when the index is absent", async () => {
    process.env.BRAID_HOME = join(ROOT, "braid-empty");
    const tools = [];
    const pi = { on: () => {}, registerTool: (tool) => tools.push(tool) };
    const factory = (await import("../../../dist/extensions/memory/session-recall/index.js")).default;
    factory(pi);
    const tool = tools.find((t) => t.name === "session");
    const result = await tool.execute(
      "call-ask-missing",
      { action: "ask", query: "ledger" },
      undefined,
      () => {},
      { cwd: "/tmp/fixture-alpha", sessionManager: { getSessionDir: () => ALPHA_DIR } },
    );
    const text = result.content.map((part) => part.text).join("\n");
    assert.equal(result.details.error, true);
    assert.match(text, /cannot answer/);
    assert.match(text, /build-corpus-index\.mjs/);
  });

  await test("(g) batch withholds the calling session and renders matched lines", async () => {
    const tools = [];
    const pi = { on: () => {}, registerTool: (tool) => tools.push(tool) };
    const factory = (await import("../../../dist/extensions/memory/session-recall/index.js")).default;
    factory(pi);
    const tool = tools.find((t) => t.name === "session");
    const self = await tool.execute(
      "call-batch-self",
      { action: "batch", pattern: "alpha beta" },
      undefined,
      () => {},
      {
        cwd: "/tmp/fixture-alpha",
        sessionManager: { getSessionDir: () => ALPHA_DIR, getSessionFile: () => ALPHA },
      },
    );
    assert.equal(self.details.matchCount, 0, "the caller's own file is the only match");
    assert.match(self.content[0].text, /No sessions found/);
    const other = await tool.execute(
      "call-batch-other",
      { action: "batch", pattern: "alpha beta" },
      undefined,
      () => {},
      {
        cwd: "/tmp/fixture-alpha",
        sessionManager: {
          getSessionDir: () => ALPHA_DIR,
          getSessionFile: () => join(ALPHA_DIR, "another-session.jsonl"),
        },
      },
    );
    assert.match(other.content[0].text, /Matched lines/, other.content[0].text);
    assert.match(other.content[0].text, /:\d+/, "a rendered passage names its line");
    assert.equal(other.details.selfSessionExcluded, true);
  });

  // ── (h) the freshness contract ────────────────────────────────────────────
  // Its own root, shaped the way pi lays one out - a session root holding one
  // directory per project, the braid tree beside it - because the drift is
  // measured against the session root the tool derives, not against a path the
  // test can hand it. These cases add session files and rebuild the store, so
  // they keep their own fixtures.
  const H_AGENT = join(ROOT, "h", "agent");
  const H_SESSIONS = join(H_AGENT, "sessions");
  const H_ALPHA_DIR = join(H_SESSIONS, "--repo-alpha--");
  const H_BETA_DIR = join(H_SESSIONS, "--repo-beta--");
  const H_BRAID = join(H_AGENT, "braid");
  const H_INDEX = join(H_BRAID, "corpus-index");
  const REPO_ROOT = fileURLToPath(new URL("../../../../..", import.meta.url));
  const H_ISO = new Date(Date.UTC(2026, 1, 2, 3, 4, 5)).toISOString();
  const hId = (n) => `01a20000-0000-7000-8000-${String(n).padStart(12, "0")}`;
  const hSession = async (dir, n, cwd, text) => {
    const id = hId(n);
    await writeFile(
      join(dir, `${H_ISO.replace(/[:.]/g, "-")}_${id}.jsonl`),
      `${JSON.stringify({ type: "session", version: 3, id, timestamp: H_ISO, cwd })}\n` +
        `${USER(text, H_ISO)}\n`,
      "utf-8",
    );
  };

  await mkdir(H_ALPHA_DIR, { recursive: true });
  await mkdir(H_BETA_DIR, { recursive: true });
  await hSession(H_ALPHA_DIR, 1, "/tmp/fixture-alpha", "keep the ledger append only");
  await hSession(H_BETA_DIR, 2, "/tmp/fixture-beta", "beta one");
  await hSession(H_BETA_DIR, 3, "/tmp/fixture-beta", "beta two");
  await hSession(H_BETA_DIR, 4, "/tmp/fixture-beta", "beta three");
  const hBuilt = await buildCorpusIndex({ sessionsDir: H_SESSIONS, indexDir: H_INDEX });

  const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.BRAID_HOME = H_BRAID;
  process.env.PI_CODING_AGENT_DIR = H_AGENT;
  const hTools = [];
  const hFactory = (await import("../../../dist/extensions/memory/session-recall/index.js"))
    .default;
  hFactory({ on: () => {}, registerTool: (tool) => hTools.push(tool) });
  const hTool = hTools.find((t) => t.name === "session");
  // The session manager names a project directory under the default session
  // root, which is how pi's own reports it: the tool then walks the root, so a
  // one-project answer is measured over a tree holding two projects.
  const hCtx = {
    cwd: "/tmp/fixture-alpha",
    sessionManager: {
      getSessionDir: () => H_ALPHA_DIR,
      getSessionFile: () => join(H_ALPHA_DIR, "caller-in-flight.jsonl"),
    },
  };
  const hAsk = (query) =>
    hTool.execute("call-h-ask", { action: "ask", query }, undefined, () => {}, hCtx);
  const hText = (answer) => answer.content.map((part) => part.text).join("\n");
  const hFirstLine = (answer) => hText(answer).split("\n")[0];
  let hRefusalText = "";

  await test("(h) B0 a fresh index reports zero drift for the project it answers", async () => {
    assert.equal(hBuilt.projects, 2, "the fixture holds two projects");
    const alpha = await loadCorpusIndex({ indexDir: H_INDEX, project: "tmp/fixture-alpha" });
    assert.equal(alpha.ok, true);
    const scoped = await corpusIndexFreshness(alpha.shards, H_SESSIONS, {
      project: "tmp/fixture-alpha",
    });
    const whole = await corpusIndexFreshness(alpha.shards, H_SESSIONS);
    console.log(`      B0 scoped: ${JSON.stringify(scoped)}`);
    console.log(`      B0 unscoped (the population that reported the false drift): ${JSON.stringify(whole)}`);
    assert.equal(scoped.drift, 0, `the alpha shard covers every alpha file: ${JSON.stringify(scoped)}`);
    assert.equal(scoped.added, 0);
    assert.equal(whole.added, 3, "the other project's files are drift only for a claim over them");
    const answer = await hAsk("ledger append");
    console.log(`      B0 first line: ${hFirstLine(answer)}`);
    assert.equal(answer.details.error, undefined);
    assert.equal(answer.details.answered, true, hText(answer));
    assert.equal(answer.details.freshness.drift, 0, "a build moments old has no drift for this project");
    assert.match(hText(answer), /current \(0 session files newer than the build\)/, hText(answer));
  });

  await test("(h) B1 one session file newer than the build is answered, drift first", async () => {
    await hSession(H_ALPHA_DIR, 5, "/tmp/fixture-alpha", "ledger append, typed after the build");
    const answer = await hAsk("ledger append");
    const first = hFirstLine(answer);
    console.log(`      B1 first line: ${first}`);
    assert.equal(answer.details.error, undefined, "one drifted file is inside the bound");
    assert.equal(answer.details.freshness.drift, 1);
    assert.ok(answer.details.hits.length >= 1, "the hits are still returned");
    assert.match(first, /^\*\*Index drift:\*\*/, "the drift is the first thing the reader meets");
    assert.match(first, /built \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/, "it names the build time");
    assert.match(first, /1 session file newer than it/, first);
    assert.match(first, /newest \d{4}-\d{2}-\d{2}T/, "it names the newest uncovered change");
  });

  await test("(h) B3 the bound is live: moving it moves the refusal", async () => {
    await hSession(H_ALPHA_DIR, 6, "/tmp/fixture-alpha", "ledger append, a second time");
    const shipped = corpus.ASK_STALE_REFUSAL_FILES;
    const insideBound = await hAsk("ledger append");
    assert.equal(
      insideBound.details.error,
      undefined,
      `two files are inside the shipped bound of ${shipped}`,
    );
    assert.equal(insideBound.details.freshness.drift, 2);
    assert.equal(corpus.setAskStaleRefusalFiles(1), 1);
    try {
      const refused = await hAsk("ledger append");
      console.log(`      B3 first line at a bound of 1: ${hFirstLine(refused)}`);
      assert.equal(refused.details.error, true, "a drift of two is past a bound of one");
      assert.equal(refused.details.freshness.drift, 2);
      assert.equal(refused.details.staleRefusalFiles, 1, "the refusal reports the bound it used");
      assert.ok(!refused.details.hits, "no rows accompany the refusal");
    } finally {
      assert.equal(corpus.setAskStaleRefusalFiles(shipped), shipped, "the bound is put back");
    }
    assert.equal(corpus.ASK_STALE_REFUSAL_FILES, shipped, "the module reads the restored value");
    const again = await hAsk("ledger append");
    assert.equal(again.details.error, undefined, "the same corpus answers at the restored bound");
  });

  await test("(h) B2 drift past the bound is refused, with the count and the command", async () => {
    const bound = corpus.ASK_STALE_REFUSAL_FILES;
    for (let i = 0; i < bound; i++) {
      await hSession(H_ALPHA_DIR, 1000 + i, "/tmp/fixture-alpha", `seeded turn ${i}`);
    }
    const answer = await hAsk("ledger append");
    const text = hText(answer);
    const drift = answer.details.freshness.drift;
    console.log(`      B2 drift ${drift} against a bound of ${bound}`);
    console.log(`      B2 first line: ${hFirstLine(answer)}`);
    console.log(
      `      B2 command: ${text.split("\n").find((line) => line.startsWith("node "))}`,
    );
    assert.equal(answer.details.error, true);
    assert.equal(answer.details.action, "ask");
    assert.ok(
      !answer.details.hits || answer.details.hits.length === 0,
      "no hits a reader could mistake for a reading of the current corpus",
    );
    assert.equal(drift, bound + 2, "the two files B1 and B3 added, plus the seeded ones");
    assert.match(text, new RegExp(`${drift} session files on disk are newer`), text);
    assert.match(text, /build-corpus-index/, "the refusal names the rebuild script");
    assert.ok(!text.includes("ranked by BM25"), "a refusal carries no ranked block");
    hRefusalText = text;
  });

  await test("(h) B4 the named command rebuilds the store and the next ask answers", async () => {
    const command = hRefusalText.split("\n").find((line) => line.startsWith("node "));
    assert.ok(command, "the refusal prints the command on its own line");
    const run = spawnSync("sh", ["-c", command], {
      cwd: REPO_ROOT,
      encoding: "utf-8",
      env: { ...process.env },
    });
    console.log(`      B4 exit ${run.status}: ${command}`);
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    const answer = await hAsk("ledger append");
    console.log(`      B4 first line after the rebuild: ${hFirstLine(answer)}`);
    assert.equal(answer.details.error, undefined, hText(answer));
    assert.equal(answer.details.freshness.drift, 0, "the rebuild covers every session file");
    assert.match(hText(answer), /current \(0 session files newer than the build\)/, hText(answer));
    assert.ok(answer.details.hits.length >= 1, "the hits come back with the fresh store");
  });

  await test("(h) an index whose only difference is a deleted file does not claim to be current", async () => {
    const rebuilt = await loadCorpusIndex({ indexDir: H_INDEX, project: "tmp/fixture-alpha" });
    assert.equal(rebuilt.ok, true);
    const result = askCorpusIndex(rebuilt.shards, "ledger append", {
      limit: 1,
      freshness: fresh({ removed: 2, drift: 0 }),
    });
    const line = formatAskResult(result)
      .split("\n")
      .find((entry) => entry.startsWith("Index:"));
    console.log(`      removed-only Index line: ${line}`);
    assert.match(line, /current, but 2 indexed session files gone from disk/, line);
  });

  if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
} finally {
  await rm(ROOT, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
