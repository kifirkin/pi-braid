#!/usr/bin/env node
// test-check-result.mjs — offline harness for check-result.mjs.
//
// Every repository a case needs is a temp fixture this file builds, so no
// verdict depends on a checkout that happens to exist on the machine running
// it. The gate's default repository set is exercised by pointing a fixture at
// `$PWD` or by asking which checkout the gate itself lives in; no case names a
// real one.
//
// Synthetic session fixtures (one assistant message carrying one fenced result
// block) cover the source-revision leg: a block without the field and a block
// with a malformed value exit 1; a well-formed sha that resolves in the fixture
// repo passes and names the repo it resolved in; a well-formed sha no repo
// resolves passes with a WARN line naming every repo tried. The block is
// otherwise valid in every case, so each verdict is attributable to the
// source-revision leg alone — each failing case must carry exactly one FAIL
// line. A session with no block still exits 2, the no-schema code. Section (h)
// covers the instrument-capability pairing read: it is warn-only, so every case
// there asserts exit 0 and reads the WARN claim-capability lines and the counter
// line instead of a refusal.
//
// The gate under test defaults to the script three directories up;
// CHECK_RESULT=<path> overrides it, which is how a RED run is recorded against a
// pre-change copy. BRAID_GATE_REPOS defaults to the fixture repo, so the default
// search path is what most cases exercise.
//
// Section (o) covers claim–row parity: a claim that names a runnable file must
// have a row naming the same file, and a `completed` block's row must exit 0.
// Its cases build the citation and the row explicitly rather than relying on the
// baseline block, whose verifier names no file so that every other case isolates
// one leg.

import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { registerRevisionCases } from "./test-check-result/revision-cases.mjs";
import { registerStampCapabilityCases } from "./test-check-result/stamp-capability-cases.mjs";
import { registerFreshnessEvidenceCases } from "./test-check-result/freshness-evidence-cases.mjs";
import { registerParitySessionCases } from "./test-check-result/parity-session-cases.mjs";

const CHECK_RESULT =
  process.env.CHECK_RESULT ||
  join(import.meta.dirname, "..", "..", "..", "scripts", "check-result.mjs");

const root = mkdtempSync(join(tmpdir(), "check-result-test-"));
const outputFile = join(root, "report.md");
writeFileSync(outputFile, "# fixture report\n\n## Placement\n\nfixture only\n");

// ── the fixture repository every resolve case reads ──────────────────────────
// Two commits on the main line and one on a side branch, so "this is HEAD",
// "the tree moved", "the revision never landed" and the tracked-entry census
// are all expressible without touching a real checkout.
const fixtureRepo = join(root, "fixture-repo");
// Host git configuration reaches a child through these variables as well as
// files; a hostile signing setting on the machine must not reach fixture
// commits.
const HOSTILE_GIT_ENV = /^GIT_CONFIG_(COUNT|KEY_.*|VALUE_.*|PARAMETERS)$/;
function fixtureGitEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (HOSTILE_GIT_ENV.test(key)) delete env[key];
  }
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
}
const SIGNING_OFF = ["-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];
function fixtureGit(dir, args, env = fixtureGitEnv()) {
  return spawnSync("git", ["-C", dir, ...SIGNING_OFF, ...args], {
    encoding: "utf8",
    env,
  });
}
function seedFixtureRepo(dir) {
  mkdirSync(dir, { recursive: true });
  fixtureGit(dir, ["init", "-q", "-b", "main"]);
  fixtureGit(dir, ["config", "user.email", "fixture@example.test"]);
  fixtureGit(dir, ["config", "user.name", "fixture"]);
  fixtureGit(dir, ["config", "commit.gpgsign", "false"]);
  fixtureGit(dir, ["config", "tag.gpgsign", "false"]);
}
const fx = (...args) => fixtureGit(fixtureRepo, args);
seedFixtureRepo(fixtureRepo);
writeFileSync(join(fixtureRepo, "first.txt"), "one\n");
fx("add", "-A");
fx("commit", "-q", "-m", "first");
const fixtureFirst = fx("rev-parse", "HEAD").stdout.trim();
writeFileSync(join(fixtureRepo, "second.txt"), "two\n");
fx("add", "-A");
fx("commit", "-q", "-m", "second");
const fixtureHead = fx("rev-parse", "HEAD").stdout.trim();
fx("checkout", "-q", "-b", "side");
writeFileSync(join(fixtureRepo, "side.txt"), "side\n");
fx("add", "-A");
fx("commit", "-q", "-m", "side");
const fixtureSide = fx("rev-parse", "HEAD").stdout.trim();
fx("checkout", "-q", "main");
/** Entries the fixture repo tracks at a revision: the census a stamp names. */
const fixtureCensus = fx("ls-tree", "-r", "--name-only", fixtureHead)
  .stdout.split("\n")
  .filter(Boolean).length;
/** The checkout holding the gate, when the gate is inside one (a copy-out is not). */
const gateCheckout = spawnSync(
  "git",
  ["-C", join(CHECK_RESULT, ".."), "rev-parse", "--show-toplevel"],
  { encoding: "utf8" },
);
const gateCheckoutRoot = gateCheckout.status === 0 ? gateCheckout.stdout.trim() : "";
/** Well-formed and resolvable nowhere: the shape every "isolate another leg" case uses. */
const ghost = "0123456789abcdef0123456789abcdef01234567";
/** Resolves through BRAID_GATE_REPOS, so a case can isolate some other leg. */
const settled = fixtureHead;


let checks = 0;
let failures = 0;
function check(name, ok, detail = "") {
  checks++;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

function makeSession(file, payload) {
  const path = join(root, file);
  const text =
    payload === null
      ? "No result block in this message."
      : `Result follows.\n\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\`\n`;
  const entry = { type: "message", message: { role: "assistant", content: [{ type: "text", text }] } };
  writeFileSync(path, `${JSON.stringify(entry)}\n`);
  return path;
}

function block(extra = {}) {
  return {
    worker: "fixture-worker",
    spec: "impl",
    status: "completed",
    output_file: outputFile,
    artifacts: [],
    gate_evidence: [{ cmd: "true", exit_code: 0 }],
    claims: [
      {
        claim: "fixture claim holds",
        // Names no runnable file: the cases below isolate one leg each, and a
        // baseline that cited a test would make every one of them a parity case
        // too. The parity leg has its own section, where each case builds the
        // citation and the row it needs.
        verified_by: "the fixture harness (offline, one assistant message per case)",
        predicts: "the gate exits 0 for a well-formed block",
      },
    ],
    ...extra,
  };
}

// The gate exports its evaluator. With it, the fixture drives every case in this
// process over its own arguments, so the verdict comes from the same code path
// without paying a fresh node startup per case. A CHECK_RESULT copy from before
// that export - the RED recording path - has no evaluator and falls back to the
// subprocess run above.
let evaluateInProcess = null;
if (!process.env.CHECK_RESULT) {
  try {
    const module = await import(pathToFileURL(CHECK_RESULT).href);
    if (typeof module.runResultCheck === "function") evaluateInProcess = module.runResultCheck;
  } catch {
    evaluateInProcess = null;
  }
}
const baseCwd = process.cwd();
async function runCase(session, extraArgs = [], opts = {}) {
  if (opts.checkResult || !evaluateInProcess) {
    return spawnAndWait(session, extraArgs, opts);
  }
  const applied = { BRAID_GATE_REPOS: fixtureRepo, ...opts.env };
  const saved = new Map();
  for (const [key, value] of Object.entries(applied)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    if (opts.cwd) process.chdir(opts.cwd);
    else process.chdir(baseCwd);
    return await evaluateInProcess([session, ...extraArgs], { capture: true });
  } finally {
    process.chdir(baseCwd);
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
function spawnAndWait(session, extraArgs = [], opts = {}) {
  const r = spawnSync(process.execPath, [opts.checkResult ?? CHECK_RESULT, session, ...extraArgs], {
    encoding: "utf8",
    cwd: opts.cwd,
    env: {
      ...process.env,
      BRAID_GATE_REPOS: fixtureRepo,
      ...opts.env,
    },
  });
  return { code: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}

const copyGate = (dir) => { const src = join(CHECK_RESULT, ".."); for (const n of readdirSync(src)) if (n === "check-result.mjs" || /^check-result-.+\.mjs$/.test(n)) copyFileSync(join(src, n), join(dir, n)); };
const failLines = (stdout) => (stdout.match(/^FAIL/gm) || []).length;
const withGates = (rows, extra = {}) => block({ source_revision: settled, gate_evidence: rows, ...extra });

console.log(`validator under test: ${CHECK_RESULT}\n`);

const ctx = {
  check,
  run: runCase,
  makeSession,
  block,
  failLines,
  copyGate,
  withGates,
  root,
  fixtureRepo,
  fixtureHead,
  fixtureFirst,
  fixtureSide,
  fixtureCensus,
  gateCheckoutRoot,
  ghost,
  settled,
  fx,
  fixtureGit,
  fixtureGitEnv,
  CHECK_RESULT,
};

await registerRevisionCases(ctx);
await registerStampCapabilityCases(ctx);
await registerFreshnessEvidenceCases(ctx);
await registerParitySessionCases(ctx);

// ── (r) fixture commits ignore hostile signing configuration in the env ──────
// The fixture helper strips GIT_CONFIG_* from the child environment and turns
// signing off at init; a hostile signing setting on the machine must not red
// the fixture commits or tags.
const hostileRepo = join(root, "hostile-signing");
const hostileSaved = {};
for (const [key, value] of Object.entries({
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "commit.gpgsign",
  GIT_CONFIG_VALUE_0: "true",
  GIT_CONFIG_KEY_1: "tag.gpgsign",
  GIT_CONFIG_VALUE_1: "true",
})) {
  hostileSaved[key] = process.env[key];
  process.env[key] = value;
}
let hostileOk;
let hostileDetail;
try {
  seedFixtureRepo(hostileRepo);
  writeFileSync(join(hostileRepo, "first.txt"), "one\n");
  fixtureGit(hostileRepo, ["add", "-A"]);
  const commit = fixtureGit(hostileRepo, ["commit", "-q", "-m", "hostile fixture"]);
  const tag = fixtureGit(hostileRepo, ["tag", "v-fixture"]);
  const head = fixtureGit(hostileRepo, ["rev-parse", "HEAD"]).stdout.trim();
  const config = (key) =>
    fixtureGit(hostileRepo, ["config", "--get", key]).stdout.trim();
  hostileOk =
    commit.status === 0 &&
    tag.status === 0 &&
    /^[0-9a-f]{40}$/.test(head) &&
    config("commit.gpgsign") === "false" &&
    config("tag.gpgsign") === "false";
  hostileDetail = `commit=${commit.status} tag=${tag.status} head=${head.slice(0, 12)}`;
} finally {
  for (const [key, value] of Object.entries(hostileSaved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
check(
  "(r) fixture commits and tags ignore hostile signing configuration in the environment",
  hostileOk,
  hostileDetail,
);

// ── Verdict ──────────────────────────────────────────────────────────────────

console.log(`\n${failures === 0 ? `RESULT: PASS (${checks} checks)` : `RESULT: FAIL (${failures}/${checks} checks)`}`);
if (failures === 0) rmSync(root, { recursive: true, force: true });
else console.log(`fixtures kept for inspection: ${root}`);
process.exit(failures === 0 ? 0 : 1);
