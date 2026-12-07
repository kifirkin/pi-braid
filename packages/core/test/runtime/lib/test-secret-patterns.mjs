/**
 * test-secret-patterns.mjs: the secret-pattern gate refuses what it claims to.
 *
 * The arms drive the real script as a child process against throwaway git
 * repositories they own, so each arm is independent of the checkout it runs
 * in. A gate is only worth its refusal, so every shape has a planted positive
 * and the clean arm is the control: the same kind of tree without the key
 * prints green.
 *
 *   1. the checkout is clean, the census names the population, two runs agree
 *   2. one fake key of each of the five shapes: exit 1, every pattern named at
 *      its file:line, and no fake key echoed into the report
 *   3. a clean tree passes
 *   4. an allowlisted placeholder in a doc is not a finding and the allowance
 *      is printed; the allowance covers only the pattern it names, so a
 *      second, unallowlisted key in the same file still reddens
 *   5. an allowance that suppresses nothing fails the run
 *   6. a binary entry is skipped and counted
 *   7. a tracked file missing from the working tree is unreadable input: exit 2
 *   8. a directory that is not a git working tree cannot be certified: exit 2
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CORE = join(HERE, "../../..");
const REPO = join(CORE, "../..");
const SCRIPT = join(CORE, "scripts", "check-secret-patterns.mjs");

/**
 * Fake keys, assembled from fragments: this file is inside the tree the gate
 * scans, so it must not carry a whole key-shaped literal between quotes.
 */
const FAKE = {
  "openai-key": "sk-" + "A1b2C3d4E5f6".repeat(2),
  "github-token": "ghp" + "_" + "0123456789abcdefghij",
  "slack-token": "xox" + "b-" + "1234567890-fixture",
  "aws-access-key-id": "AK" + "IA" + "FIXTURE0FIXTURE0",
  "google-api-key": "AI" + "za" + "FIXTURE0123456789abcdefghijklmnop",
};

/** Run the gate and keep every stream: the redaction arm reads all of them. */
function run(args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: REPO,
    encoding: "utf8",
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

function gitIn(dir, args) {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
}

/** A repository of its own: identity configured, no history yet. */
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "secret-gate-"));
  gitIn(dir, ["init", "-q", "-b", "main"]);
  gitIn(dir, ["config", "user.name", "Fixture"]);
  gitIn(dir, ["config", "user.email", "fixture@example.invalid"]);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Write `files` (path -> text), stage everything, commit. */
function commitAll(dir, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  gitIn(dir, ["add", "-A"]);
  gitIn(dir, ["commit", "-q", "-m", "fixture"]);
}

/** A module exporting ALLOWANCES, outside every repository the gate scans. */
function allowanceModule(t, entries) {
  const dir = mkdtempSync(join(tmpdir(), "secret-gate-allowances-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "allowances.mjs");
  writeFileSync(file, `export const ALLOWANCES = ${JSON.stringify(entries, null, 2)};\n`);
  return file;
}

// ── 1. the checkout this gate lives in ─────────────────────────────────────

test("the checkout is clean, the census names the population, and two runs agree", () => {
  const first = run(["--cwd", REPO]);
  assert.equal(first.status, 0, first.out);
  assert.match(first.out, /check-secret-patterns: clean/);
  const census = first.out.match(
    /tree: scanned (\d+) files at (\S+) \((\d+) read, (\d+) binary skipped, (\d+) unreadable\), (\d+) hit\(s\)/,
  );
  assert.ok(census, `the census names the tree population: ${first.out}`);
  assert.ok(Number(census[1]) > 0, "the tree population is not empty");
  assert.equal(Number(census[5]), 0, "this checkout has no unreadable entry");
  assert.equal(Number(census[6]), 0, "this checkout has no hit");

  const second = run(["--cwd", REPO]);
  assert.equal(second.out, first.out, "two runs over one tree print one report");
});

// ── 2. a fake key of every shape ────────────────────────────────────────────

test("one fake key of each shape reddens, and the report never echoes it", (t) => {
  const dir = scratch(t);
  const names = Object.keys(FAKE);
  const text = names.map((name) => `${name}: ${FAKE[name]}`).join("\n") + "\n";
  commitAll(dir, { "src/index.ts": text });

  const result = run(["--cwd", dir]);
  assert.equal(result.status, 1, result.out);
  assert.match(result.out, /check-secret-patterns: 5 finding\(s\)/);
  for (const [index, name] of names.entries()) {
    assert.match(
      result.out,
      new RegExp(`src/index\\.ts:${index + 1}: ${name} <redacted>`),
      `${name} is reported at its file:line`,
    );
    assert.ok(!result.out.includes(FAKE[name]), `${name} is echoed into the report`);
  }
});

// ── 3. the clean control ───────────────────────────────────────────────────

test("a clean tree passes", (t) => {
  const dir = scratch(t);
  commitAll(dir, { "src/index.ts": "export const greeting = 'hello';\n" });
  const result = run(["--cwd", dir]);
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /check-secret-patterns: clean/);
  assert.match(result.out, /0 hit\(s\)/);
});

// ── 4. the allowlist ──────────────────────────────────────────────────────

test("an allowlisted placeholder is not a finding, and the allowance stays scoped", (t) => {
  const dir = scratch(t);
  const doc =
    [
      "Examples, not credentials:",
      `OPENAI_EXAMPLE = "${FAKE["openai-key"]}"`,
      `SLACK_EXAMPLE = "${FAKE["slack-token"]}"`,
    ].join("\n") + "\n";
  commitAll(dir, { "docs/keys.md": doc });

  const control = run(["--cwd", dir]);
  assert.equal(control.status, 1, "the control: no allowance, both placeholders red");
  assert.match(control.out, /docs\/keys\.md:2: openai-key <redacted>/);
  assert.match(control.out, /docs\/keys\.md:3: slack-token <redacted>/);

  const openaiOnly = allowanceModule(t, [
    {
      file: "docs/keys.md",
      pattern: "openai-key",
      reason: "fixture: the doc quotes a placeholder key",
    },
  ]);
  const partial = run(["--cwd", dir, "--allowances", openaiOnly]);
  assert.equal(partial.status, 1, "the unallowlisted slack placeholder still reddens");
  assert.match(partial.out, /docs\/keys\.md:3: slack-token <redacted>/);
  assert.doesNotMatch(partial.out, /docs\/keys\.md:2: openai-key/);
  assert.match(partial.out, /allowance applied: docs\/keys\.md \[openai-key\] whole file x1/);

  const both = allowanceModule(t, [
    {
      file: "docs/keys.md",
      pattern: "openai-key",
      reason: "fixture: the doc quotes a placeholder key",
    },
    {
      file: "docs/keys.md",
      pattern: "slack-token",
      lines: [3, 3],
      reason: "fixture: the doc quotes a placeholder key on one line",
    },
  ]);
  const green = run(["--cwd", dir, "--allowances", both]);
  assert.equal(green.status, 0, green.out);
  assert.match(green.out, /check-secret-patterns: clean/);
  assert.match(green.out, /allowance applied: docs\/keys\.md \[slack-token\] line 3 x1/);
});

// ── 5. a stale allowance ──────────────────────────────────────────────────

test("an allowance that suppresses nothing fails the run", (t) => {
  const dir = scratch(t);
  commitAll(dir, { "docs/keys.md": "No key-shaped text here.\n" });
  const stale = allowanceModule(t, [
    { file: "docs/keys.md", pattern: "openai-key", reason: "fixture: nothing reaches it" },
  ]);
  const result = run(["--cwd", dir, "--allowances", stale]);
  assert.equal(result.status, 1, result.out);
  assert.match(result.out, /suppresses nothing/);
});

// ── 6. a binary entry ─────────────────────────────────────────────────────

test("a binary entry is skipped and counted", (t) => {
  const dir = scratch(t);
  const blob = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]),
    Buffer.from(`key=${FAKE["openai-key"]}\n`),
  ]);
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "assets/blob.bin"), blob);
  gitIn(dir, ["add", "-A"]);
  gitIn(dir, ["commit", "-q", "-m", "binary"]);

  const result = run(["--cwd", dir]);
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /1 binary skipped/);
  assert.match(result.out, /0 hit\(s\)/);
});

// ── 7. unreadable input ──────────────────────────────────────────────────

test("a tracked file missing from the working tree is unreadable input", (t) => {
  const dir = scratch(t);
  commitAll(dir, { "src/index.ts": "hello\n" });
  rmSync(join(dir, "src/index.ts"));
  const result = run(["--cwd", dir]);
  assert.equal(result.status, 2, result.out);
  assert.match(result.out, /src\/index\.ts/);
  assert.match(result.out, /1 unreadable input\(s\)/);
});

// ── 8. not a repository ──────────────────────────────────────────────────

test("a directory that is not a git working tree cannot be certified", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "secret-gate-plain-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = run(["--cwd", dir]);
  assert.equal(result.status, 2, result.out);
  assert.match(result.out, /not a git working tree/);
});
