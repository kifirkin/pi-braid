/**
 * check-journal: the structural and currency instrument.
 *
 * The seat writes the journal about its own honesty, so this program reads the
 * file with its own parser and its own schema rather than reusing the writer's
 * validator. Each case below is one exit-2 shape the design specifies, crafted
 * as a raw line so the failure is in the file and not in the writer: a
 * duplicate seq, a regression, a decision with no reason, a constraint with no
 * expiry, a dangling supersedes, a fork, an evidence path that is inside the
 * fixture root and missing, an empty evidence list without the flag, an
 * unparseable timestamp, an archive boundary that overlaps the live file, and an
 * outcome line newer than every journal entry.
 *
 * The clean cases matter as much as the failures: a well-formed journal exits
 * 0, an unverified entry is allowed to carry no evidence, and a reference the
 * fixture root cannot adjudicate (a path whose first component is not there, or
 * one outside the root) is informational rather than a fabrication. A checker
 * that fails everything guards nothing. The intent's deadline is the third: the
 * field is admissible on `intent` and `constraint`, and a stamp already past is
 * not a finding on either, because an existing file's stamp aged where it sits
 * -- the checker reads a file, not the moment of writing.
 *
 * Run: node test/runtime/journal/test-journal-check.mjs
 */

import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CHECK = join(__dirname, "..", "..", "..", "scripts", "check-journal.mjs");
const APPEND = join(__dirname, "..", "..", "..", "scripts", "journal-append.mjs");

console.log("check-journal test\n");

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(` [v] ${name}`);
    passed++;
  } catch (err) {
    console.log(` [x] ${name}: ${err.message}`);
    failed++;
  }
}

/** A fixed September afternoon, built rather than written as a literal: the
 *  repository's placement gate scans date literals, and a fixture clock is not
 *  provenance. */
function stamp(day) {
  return new Date(Date.UTC(2026, 8, day, 12, 0, 0)).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function entry(seq, over = {}) {
  return {
    seq,
    at: stamp(seq),
    kind: "intent",
    subject: "check",
    status: "open",
    text: "A fixture line states one fact and says what it is for, so a reader can act on it.",
    reason: null,
    evidence: ["README.md"],
    supersedes: null,
    seat: { label: "fixture", session: "fixture-session", revision: "0000" },
    ...over,
  };
}

function run({
  lines,
  outcomes,
  journals = {},
  project: slug = "check",
  archives = {},
  digest = false,
  home,
  files = {},
  roots = [],
}) {
  const braidHome = home ?? mkdtempSync(join(tmpdir(), "journal-check-braid-"));
  const project = mkdtempSync(join(tmpdir(), "journal-check-proj-"));
  writeFileSync(join(project, "README.md"), "# fixture project\n");
  for (const [name, body] of Object.entries(files)) {
    const full = join(project, name);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
  const serialize = (rows) =>
    `${rows.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n")}\n`;
  const dir = join(braidHome, "journal", slug);
  mkdirSync(dir, { recursive: true });
  if (lines) writeFileSync(join(dir, "journal.jsonl"), serialize(lines));
  for (const [other, rows] of Object.entries(journals)) {
    const otherDir = join(braidHome, "journal", other);
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(join(otherDir, "journal.jsonl"), serialize(rows));
  }
  for (const [name, body] of Object.entries(archives)) writeFileSync(join(dir, name), body);
  if (outcomes) {
    mkdirSync(join(braidHome, "self-review"), { recursive: true });
    writeFileSync(
      join(braidHome, "self-review", "outcomes.jsonl"),
      `${outcomes.map((line) => JSON.stringify(line)).join("\n")}\n`,
    );
  }
  const result = spawnSync(
    process.execPath,
    [
      CHECK,
      "--cwd",
      project,
      "--project",
      slug,
      ...roots.flatMap((root) => ["--root", root]),
      ...(digest ? ["--digest"] : []),
    ],
    { env: { ...process.env, BRAID_HOME: braidHome }, encoding: "utf8" },
  );
  return result;
}

function expectFinding(result, pattern, label) {
  assert.equal(result.status, 2, `${label}: expected exit 2, got ${result.status}: ${result.stdout}`);
  assert.match(result.stdout, pattern, `${label}: ${result.stdout}`);
}

// ── Clean ─────────────────────────────────────────────────────────────────

test("a well-formed journal exits 0 with a population line", () => {
  const result = run({ lines: [entry(1), entry(2)] });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /journal .*: 2 entries, seq to 2, 1 subject; outcomes absent/);
});

test("an unverified entry may carry no evidence", () => {
  const result = run({ lines: [entry(1, { evidence: [], unverified: true })] });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

// ── Instrument A ──────────────────────────────────────────────────────────

test("a line that is not JSON is LINE", () => {
  expectFinding(run({ lines: ["{not json", entry(2)] }), /LINE 1: not JSON/, "LINE");
});

test("a duplicate seq is DUP", () => {
  expectFinding(run({ lines: [entry(1), entry(1)] }), /DUP seq 1/, "DUP");
});

test("a seq regression is ORDER", () => {
  expectFinding(run({ lines: [entry(2), entry(1)] }), /ORDER seq 1 follows 2/, "ORDER");
});

test("a decision without reason is FIELDS", () => {
  expectFinding(
    run({ lines: [entry(1, { kind: "decision", status: undefined, reason: null })] }),
    /decision without reason/,
    "FIELDS-decision",
  );
});

test("a constraint without expires_at is FIELDS", () => {
  expectFinding(
    run({ lines: [entry(1, { kind: "constraint", expires_at: undefined })] }),
    /constraint without expires_at/,
    "FIELDS-constraint",
  );
});

test("an intent may carry expires_at", () => {
  const result = run({ lines: [entry(1, { expires_at: stamp(3) })] });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("an expiry already past is aged, not a finding, on both kinds that carry one", () => {
  const aged = "2020-01-01T00:00:00Z";
  const intent = run({ lines: [entry(1, { expires_at: aged })] });
  assert.equal(intent.status, 0, `intent: ${intent.stdout}`);
  const constraint = run({ lines: [entry(1, { kind: "constraint", expires_at: aged })] });
  assert.equal(constraint.status, 0, `constraint: ${constraint.stdout}`);
});

test("an intent whose expires_at does not parse is TIME", () => {
  expectFinding(
    run({ lines: [entry(1, { expires_at: "next Tuesday" })] }),
    /TIME seq 1: expires_at .* does not parse/,
    "TIME-intent-expiry",
  );
});

test("the kinds with no window still report expires_at as FIELDS", () => {
  const expires_at = stamp(9);
  const cases = [
    {
      kind: "decision",
      label: "decision",
      over: { kind: "decision", status: undefined, reason: "a decision carries no window to lapse into" },
    },
    { kind: "outcome", label: "outcome", over: { kind: "outcome", status: undefined } },
    { kind: "seat", label: "seat", over: { kind: "seat", status: undefined } },
  ];
  for (const { kind, label, over } of cases) {
    expectFinding(
      run({ lines: [entry(1, { ...over, expires_at })] }),
      new RegExp(`expires_at is not a field of ${kind}`),
      `FIELDS-expiry-${label}`,
    );
  }
});

test("an unknown kind is FIELDS", () => {
  expectFinding(run({ lines: [entry(1, { kind: "task" })] }), /unknown kind "task"/, "FIELDS-kind");
});

test("an unparseable at is TIME", () => {
  expectFinding(run({ lines: [entry(1, { at: "yesterday" })] }), /TIME seq 1: at .* is not/, "TIME");
});

test("evidence [] without unverified is EVIDENCE", () => {
  expectFinding(
    run({ lines: [entry(1, { evidence: [] })] }),
    /EVIDENCE: seq 1 evidence \[\] without unverified/,
    "EVIDENCE-empty",
  );
});

test("a repo-relative evidence path whose parent exists and whose file does not is ABSENT", () => {
  expectFinding(
    run({
      lines: [entry(1, { evidence: ["packages/core/src/nope.ts"] })],
      files: { "packages/core/src/keep.ts": "// the directory this reference resolves through\n" },
    }),
    /ABSENT seq 1 names packages\/core\/src\/nope\.ts, missing under .* \(no unverified flag\)/,
    "ABSENT",
  );
});

test("the same reference with no directory to resolve through is UNRESOLVED and exits 0", () => {
  const result = run({ lines: [entry(1, { evidence: ["packages/core/src/nope.ts"] })] });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(
    result.stdout,
    /UNRESOLVED seq 1 names packages\/core\/src\/nope\.ts, cannot resolve from .*: no packages at the root/,
  );
});

test("a reference that exists only in a second root is ELSEWHERE, and ABSENT without that root", () => {
  const second = mkdtempSync(join(tmpdir(), "journal-check-second-"));
  mkdirSync(join(second, "shared"), { recursive: true });
  writeFileSync(join(second, "shared", "artifact.md"), "# the file lives in the other tree\n");
  const lines = [entry(1, { evidence: ["shared/artifact.md"] })];
  const files = { "shared/.keep": "" };
  const elsewhere = run({ lines, files, roots: [second] });
  assert.equal(elsewhere.status, 0, elsewhere.stdout + elsewhere.stderr);
  assert.ok(
    elsewhere.stdout.includes(`ELSEWHERE seq 1 names shared/artifact.md, resolved at ${second}`),
    elsewhere.stdout,
  );
  const absent = run({ lines, files });
  expectFinding(
    absent,
    /ABSENT seq 1 names shared\/artifact\.md, missing under .* \(no unverified flag\)/,
    "ABSENT-without-root",
  );
});

test("an absolute reference outside every root is UNRESOLVED and exits 0", () => {
  const result = run({ lines: [entry(1, { evidence: ["/nonexistent-braid-fixture/gone.ts"] })] });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(
    result.stdout,
    /UNRESOLVED seq 1 names \/nonexistent-braid-fixture\/gone\.ts, cannot resolve from .*: absolute and outside every root/,
  );
});

test("a declared legacy row stops excusing when its seq leaves the fixture: the count falls", () => {
  const withRow = run({ lines: [entry(300, { kind: "release" })] });
  assert.equal(withRow.status, 0, withRow.stdout + withRow.stderr);
  assert.match(withRow.stdout, /DECLARED seq 300 FIELDS line 1: unknown kind "release"/);
  assert.match(withRow.stdout, /declared 1 of \d+/);
  const withoutRow = run({ lines: [entry(1)] });
  assert.equal(withoutRow.status, 0, withoutRow.stdout + withoutRow.stderr);
  assert.match(withoutRow.stdout, /declared 0 of \d+/);
});

test("the current writer still refuses a release kind: history is declared, not admitted", () => {
  const home = mkdtempSync(join(tmpdir(), "journal-check-braid-"));
  const project = mkdtempSync(join(tmpdir(), "journal-check-proj-"));
  writeFileSync(join(project, "README.md"), "# fixture project\n");
  const result = spawnSync(process.execPath, [APPEND, "--cwd", project], {
    input: JSON.stringify({
      kind: "release",
      subject: "check",
      text: "A fixture line tries a kind the writer no longer emits.",
      evidence: ["README.md"],
    }),
    env: { ...process.env, BRAID_HOME: home, PI_SESSION_FILE: "", PI_SESSION_ID: "fixture-seat" },
    encoding: "utf8",
  });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr + result.stdout, /unknown kind "release"/);
});

test("a supersedes naming an absent seq is DANGLING", () => {
  expectFinding(
    run({ lines: [entry(1, { supersedes: 9 })] }),
    /DANGLING supersedes: seq 1 names 9, absent/,
    "DANGLING",
  );
});

test("a supersedes naming a later entry is DANGLING as a forward reference", () => {
  expectFinding(
    run({ lines: [entry(1, { supersedes: 5 }), entry(5)] }),
    /DANGLING supersedes: seq 1 names 5, forward/,
    "DANGLING-forward",
  );
});

test("a supersedes naming its own seq is DANGLING", () => {
  expectFinding(
    run({ lines: [entry(1, { supersedes: 1 })] }),
    /DANGLING supersedes: seq 1 names itself/,
    "DANGLING-self",
  );
});

test("two entries superseding one are FORK", () => {
  const lines = [
    entry(1),
    entry(2, { kind: "decision", status: undefined, reason: "the first successor reasons its choice", supersedes: 1 }),
    entry(3, { kind: "decision", status: undefined, reason: "the second successor reasons its choice", supersedes: 1 }),
  ];
  expectFinding(run({ lines }), /FORK: seq 2 and 3 both supersede 1/, "FORK");
});

test("an archive whose last seq reaches the live file is ARCHIVE", () => {
  const archive = `${JSON.stringify(entry(5))}\n${JSON.stringify(entry(6))}\n`;
  expectFinding(
    run({ lines: [entry(3)], archives: { "journal-2025.jsonl": archive } }),
    /ARCHIVE: journal-2025\.jsonl ends at seq 6, live file starts at 3/,
    "ARCHIVE",
  );
});

// ── Instrument B ──────────────────────────────────────────────────────────

test("an outcome newer than every journal entry is STALE, and the line counts the journals searched", () => {
  const result = run({
    lines: [entry(1)],
    outcomes: [{ at: stamp(2), date: "x", task: "a task closed with no journal entry for it" }],
  });
  expectFinding(
    result,
    /STALE: outcome appended .* with no journal entry since seq 1 at .*; searched 1 journal, newest ends seq 1 at /,
    "STALE",
  );
});

test("an outcome a second project's journal covers is green here and names that journal", () => {
  const outcomes = [{ at: stamp(2), date: "x", task: "a task closed in another project" }];
  expectFinding(run({ lines: [entry(1)], outcomes }), /STALE: outcome appended .*/, "STALE-before-cover");
  const covered = run({ lines: [entry(1)], outcomes, journals: { next: [entry(1, { at: stamp(2) })] } });
  assert.equal(covered.status, 0, covered.stdout + covered.stderr);
  assert.match(
    covered.stdout,
    /COVERED outcome appended .* is covered by .*next\/journal\.jsonl, whose newest entry is seq 1 at /,
    covered.stdout,
  );
});

test("an outcome exactly at the newest entry's time is not stale", () => {
  const result = run({
    lines: [entry(1)],
    outcomes: [{ at: stamp(1), date: "x", task: "a task closed at the same instant as the entry" }],
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /STALE/);
});

test("an outcome no journal covers is attributed to the newest journal, and only that project reports it", () => {
  const outcomes = [{ at: stamp(3), date: "x", task: "a task no journal recorded" }];
  const here = run({ lines: [entry(1)], outcomes, journals: { next: [entry(1, { at: stamp(2) })] } });
  assert.equal(here.status, 0, here.stdout + here.stderr);
  assert.match(
    here.stdout,
    /ATTRIBUTED outcome appended .* is attributed to .*next\/journal\.jsonl, whose newest entry is seq 1 at /,
    here.stdout,
  );
  // The attributed project is the one run that must report the unrecorded close.
  const attributed = run({
    project: "next",
    lines: [entry(1, { at: stamp(2) })],
    outcomes,
    journals: { check: [entry(1)] },
  });
  expectFinding(
    attributed,
    /STALE: outcome appended .*; searched 2 journals, newest ends seq 1 at /,
    "STALE-attributed",
  );
});

test("an outcome older than the newest entry is current", () => {
  const result = run({
    lines: [entry(2)],
    outcomes: [{ at: stamp(1), date: "x", task: "a task closed before the journal entry" }],
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /outcomes current as of/);
});

test("deleting the newest line reddens the next check: the close is now unjournalled", () => {
  const home = mkdtempSync(join(tmpdir(), "journal-check-braid-"));
  const outcomes = [{ at: stamp(2), date: "x", task: "closed with the entry for it on disk" }];
  const before = run({ lines: [entry(1), entry(2)], outcomes, home });
  assert.equal(before.status, 0, before.stdout + before.stderr);
  const after = run({ lines: [entry(1)], outcomes, home });
  assert.equal(after.status, 2, after.stdout);
  assert.match(
    after.stdout,
    /STALE: outcome appended .* with no journal entry since seq 1 at .*/,
    after.stdout,
  );
});

test("an outcome with no journal at all is STALE", () => {
  expectFinding(
    run({ outcomes: [{ at: stamp(3), task: "nothing was journalled" }] }),
    /STALE: outcome appended .* with no journal entry \(journal empty\)/,
    "STALE-empty",
  );
});

// ── The digest ────────────────────────────────────────────────────────────

test("the digest prints an open subject's newest decision", () => {
  const lines = [
    entry(1, { subject: "alpha" }),
    entry(2, {
      subject: "alpha",
      kind: "decision",
      status: undefined,
      reason: "the fixture needed a decision line to read back",
      text: "Alpha keeps its open intention and gains the decision that explains it.",
    }),
  ];
  const result = run({ lines, digest: true });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /#1 intent\/open alpha:/);
  assert.match(result.stdout, /decision #2: .*\(because: the fixture needed a decision line to read back\)/);
});

test("the digest stops reading a superseded intention as open", () => {
  const lines = [
    entry(1, { subject: "beta" }),
    entry(2, {
      subject: "beta",
      kind: "decision",
      status: undefined,
      reason: "the intention was replaced rather than rewritten",
      supersedes: 1,
    }),
  ];
  const result = run({ lines, digest: true });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /#1 intent\/open beta:/);
});

test("the digest prints a live window and drops one that closed before the reading", () => {
  const future = new Date(Date.now() + 86_400_000).toISOString();
  const past = new Date(Date.now() - 3_600_000).toISOString();
  const lines = [
    entry(1, { subject: "live", expires_at: future }),
    entry(2, { subject: "closed", expires_at: past }),
  ];
  const result = run({ lines, digest: true });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /#1 intent\/open live: /);
  assert.match(result.stdout, new RegExp(`\\(expires ${future.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)`));
  assert.doesNotMatch(result.stdout, /closed:/);
});

console.log(`\n Results: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
