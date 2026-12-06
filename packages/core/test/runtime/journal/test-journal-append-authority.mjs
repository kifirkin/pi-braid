/**
 * journal-append: the target journal has one authority.
 *
 * The failure this guards is a line in the wrong record. A journal is keyed by
 * the slug of the directory a seat works in, and --project is that identity
 * spelled a second time; when the two disagree the writer used to pick one
 * silently, and lines once landed in another project's journal. The second
 * shape is a missing file: a fresh seq-1 chain beside an existing journal for
 * the same project splits one record in two. Both are refusals that write
 * nothing. The last cases are the control in the other direction: an agreeing
 * run still appends, continues the sequence, and refuses to skip ahead.
 *
 * Run: node test/runtime/journal/test-journal-append-authority.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const APPEND = resolve(here, "../../../scripts/journal-append.mjs");

const { projectSlugFromCwd } = await import(
  new URL("../../../dist/extensions/memory/scratchpad/persistence.js", import.meta.url).href
);

const PAYLOAD = JSON.stringify({
  kind: "intent",
  subject: "authority",
  status: "open",
  text: "The journal a seat writes is the journal the seat reads, spelled once.",
  evidence: ["README.md"],
});

/** The journal path of one project slug under one BRAID_HOME. */
function journalOf(home, slug) {
  return join(home, "journal", slug, "journal.jsonl");
}

function run(home, args, payload = PAYLOAD) {
  return spawnSync(process.execPath, [APPEND, ...args], {
    input: payload,
    env: {
      ...process.env,
      BRAID_HOME: home,
      PI_SESSION_FILE: "",
      PI_SESSION_ID: "authority-fixture",
    },
    encoding: "utf8",
  });
}

function withDirs(prefixes, fn) {
  const dirs = prefixes.map((prefix) => mkdtempSync(join(tmpdir(), prefix)));
  try {
    return fn(...dirs);
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
}

test("a cwd and a --project that disagree are refused, and nothing is written", () => {
  withDirs(["journal-authority-home-", "journal-authority-proj-"], (home, project) => {
    const result = run(home, ["--cwd", project, "--project", "some-other-project"]);
    assert.notEqual(result.status, 0, "the writer must refuse a disagreement");
    assert.ok(result.stderr.includes("some-other-project"), "the refusal names --project");
    assert.ok(
      result.stderr.includes(projectSlugFromCwd(project)),
      "the refusal names the project the cwd is in",
    );
    assert.equal(existsSync(journalOf(home, "some-other-project")), false);
    assert.equal(existsSync(journalOf(home, projectSlugFromCwd(project))), false);
  });
});

test("a missing journal is refused when the same project's journal exists under another spelling", () => {
  withDirs(
    ["journal-authority-home-", "journal-authority-real-", "journal-authority-link-"],
    (home, real, linkParent) => {
      const link = join(linkParent, "linked");
      symlinkSync(real, link, "dir");

      const canonical = realpathSync(real);
      const canonicalJournal = journalOf(home, projectSlugFromCwd(canonical));
      mkdirSync(dirname(canonicalJournal), { recursive: true });
      const prior = `${JSON.stringify({
        seq: 7,
        at: "2026-01-01T00:00:00Z",
        kind: "outcome",
        subject: "prior-chain",
        text: "A line the second spelling must not append past in a separate chain.",
        reason: null,
        evidence: ["fixture"],
        supersedes: null,
        seat: { label: "seat", session: "fixture", revision: "none" },
      })}\n`;
      writeFileSync(canonicalJournal, prior);

      const target = journalOf(home, projectSlugFromCwd(link));
      assert.notEqual(target, canonicalJournal, "the two spellings must key different journals");

      const result = run(home, ["--cwd", link]);
      assert.notEqual(result.status, 0, "the writer must refuse a second seq-1 chain");
      assert.ok(
        result.stderr.includes(canonicalJournal),
        "the refusal names the journal it found instead",
      );
      assert.equal(existsSync(target), false, "nothing may be written at the missing target");
      assert.equal(readFileSync(canonicalJournal, "utf8"), prior, "the found journal is untouched");
    },
  );
});

test("an agreeing run appends and continues the sequence", () => {
  withDirs(["journal-authority-home-", "journal-authority-proj-"], (home, project) => {
    const slug = projectSlugFromCwd(project);
    const first = run(home, ["--cwd", project]);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(JSON.parse(first.stdout).seq, 1);

    const second = run(home, ["--cwd", project, "--project", slug]);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(JSON.parse(second.stdout).seq, 2);

    const lines = readFileSync(journalOf(home, slug), "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
  });
});

test("a seq that skips past the journal's last row is refused", () => {
  withDirs(["journal-authority-home-", "journal-authority-proj-"], (home, project) => {
    const first = run(home, ["--cwd", project]);
    assert.equal(first.status, 0, first.stderr);

    const gap = run(home, ["--cwd", project], JSON.stringify({ ...JSON.parse(PAYLOAD), seq: 5 }));
    assert.notEqual(gap.status, 0);
    assert.match(gap.stderr, /does not continue the journal/);
    const lines = readFileSync(journalOf(home, projectSlugFromCwd(project)), "utf8")
      .trim()
      .split("\n");
    assert.equal(lines.length, 1, "the refused row is not written");
  });
});
