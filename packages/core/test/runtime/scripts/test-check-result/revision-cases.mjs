/**
 * Check-result fixture, sections (a)-(f): the required source-revision field,
 * malformed values, sha resolution through --repo, $PWD and the gate's own
 * checkout, the unresolvable-revision refusal, the verified-by verifier rule
 * and a close's own repository.
 */

import { mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

export async function registerRevisionCases(ctx) {
  const { check, run, makeSession, block, failLines, copyGate, root, fixtureRepo, fixtureHead, gateCheckoutRoot, ghost, settled, fixtureGit } = ctx;

  // ── (a) the field is required ────────────────────────────────────────────────

  let r = await run(makeSession("missing.jsonl", block()));
  check(
    "(a) a block without source_revision exits 1 on that leg alone",
    r.code === 1 && failLines(r.stdout) === 1 && /FAIL\s+source-revision/.test(r.stdout) && /missing or empty/.test(r.stdout),
    `exit=${r.code} fail-lines=${failLines(r.stdout)}`,
  );

  // ── (b) malformed values are rejected ────────────────────────────────────────

  for (const [label, value] of [
    ["too short", "abc123"],
    ["not hex", "zzzzzzzz"],
    ["empty string", ""],
    ["null", null],
  ]) {
    const s = makeSession(`malformed-${label.replace(/ /g, "-")}.jsonl`, block({ source_revision: value }));
    r = await run(s);
    check(
      `(b) ${label} source_revision exits 1`,
      r.code === 1 && failLines(r.stdout) === 1 && /FAIL\s+source-revision/.test(r.stdout),
      `exit=${r.code} fail-lines=${failLines(r.stdout)}`,
    );
  }

  // ── (c) a resolvable sha passes and names the repo ────────────────────────
  // Two forms of the same commit: the full sha and a 12-char prefix. The label
  // asserted is the one the gate printed, which is the fixture path it resolved
  // in, so the case also pins that a resolution names its repository.

  for (const [label, sha] of [
    ["full", fixtureHead],
    ["short", fixtureHead.slice(0, 12)],
  ]) {
    r = await run(makeSession(`head-${label}.jsonl`, block({ source_revision: sha })), ["--repo", fixtureRepo]);
    check(
      `(c) ${label} sha resolves in the named repo and the check names it`,
      r.code === 0 && /RESULT: PASS/.test(r.stdout) && r.stdout.includes(`source-revision  (resolved in ${fixtureRepo})`),
      `exit=${r.code} sha=${sha.slice(0, 12)}`,
    );
  }

  // The default search path, without --repo: $PWD is tried, so running the gate
  // from inside the working tree resolves that tree's own revision.
  r = await run(makeSession("pwd-resolves.jsonl", block({ source_revision: fixtureHead })), [], {
    cwd: fixtureRepo,
    env: { BRAID_GATE_REPOS: "" },
  });
  check(
    "(c) with no --repo the revision resolves through $PWD",
    r.code === 0 && r.stdout.includes("source-revision  (resolved in $PWD)"),
    `exit=${r.code}`,
  );

  // The gate's own checkout is a default too, and only when the gate is inside
  // one: a copy outside any work tree names $PWD and nothing else.
  if (gateCheckoutRoot !== "") {
    r = await run(makeSession("own-checkout.jsonl", block({ source_revision: ghost })), [], {
      cwd: root,
      env: { BRAID_GATE_REPOS: "" },
    });
    const sourceFail = r.stdout.split("\n").find((l) => l.startsWith("FAIL") && l.includes("source-revision"));
    check(
      "(c) the gate names the checkout it lives in",
      r.code === 1 && Boolean(sourceFail) && sourceFail.includes("this checkout"),
      `exit=${r.code} checkout=${gateCheckoutRoot}`,
    );
    const copyDir = join(root, "copied-gate");
    mkdirSync(copyDir, { recursive: true });
    copyGate(copyDir);
    const copySession = makeSession("own-checkout-copy.jsonl", block({ source_revision: ghost }));
    const copied = spawnSync(process.execPath, [join(copyDir, "check-result.mjs"), copySession], {
      encoding: "utf8",
      cwd: root,
      env: { ...process.env, BRAID_GATE_REPOS: "" },
    });
    const copyFail = (copied.stdout || "").split("\n").find((l) => l.startsWith("FAIL") && l.includes("source-revision"));
    check(
      "(c) a copy outside any work tree names no checkout (control)",
      copied.status === 1 && Boolean(copyFail) && !copyFail.includes("this checkout"),
      `exit=${copied.status}`,
    );
  } else {
    console.log("SKIP  (c) the gate is not inside a work tree here; the own-checkout default cannot be exercised");
  }

  // ── (d) well-formed but unresolvable passes with a WARN ──────────────────
  // The block names a sha no repository holds. Shape is not evidence: a revision
  // that exists nowhere attests no tree, so it is a refusal now, not a warning.
  // The refusal has to be usable as well: it names the revision, every label the
  // gate tried, and the remedy. The expected labels are computed from what was
  // actually passed in, so a case cannot agree with a hardcoded order.

  const otherRepos = [join(root, "repo-b"), join(root, "repo-c")];
  for (const dir of otherRepos) {
    mkdirSync(dir, { recursive: true });
    fixtureGit(dir, ["init", "-q", "-b", "main"]);
    fixtureGit(dir, ["config", "user.email", "t@t"]);
    fixtureGit(dir, ["config", "user.name", "t"]);
    fixtureGit(dir, ["config", "commit.gpgsign", "false"]);
    fixtureGit(dir, ["config", "tag.gpgsign", "false"]);
    fixtureGit(dir, ["commit", "-q", "--allow-empty", "-m", "fixture"]);
  }

  r = await run(makeSession("ghost.jsonl", block({ source_revision: ghost })), ["--repo", otherRepos[0]], {
    cwd: root,
    env: { BRAID_GATE_REPOS: otherRepos[1] },
  });
  const sourceFail = r.stdout.split("\n").find((l) => l.startsWith("FAIL") && l.includes("source-revision"));
  const expectedTried = [...otherRepos, "$PWD"];
  if (gateCheckoutRoot !== "") expectedTried.push("this checkout");
  check(
    "(d) an unresolvable sha is refused, not accepted on shape",
    r.code === 1 && failLines(r.stdout) === 1 && Boolean(sourceFail),
    `exit=${r.code} fail-lines=${failLines(r.stdout)}`,
  );
  check(
    "(d) the refusal names the revision, every repo tried, and why",
    Boolean(sourceFail) &&
      sourceFail.includes(ghost) &&
      expectedTried.every((label) => sourceFail.includes(label)) &&
      /cannot attest/.test(sourceFail) &&
      /--repo/.test(sourceFail),
    `detail=${sourceFail ? sourceFail.slice(0, 110) : "absent"}`,
  );
  check(
    "(d) the refusal names only repos that were searched (control)",
    Boolean(sourceFail) && !sourceFail.includes(join(root, "repo-never-tried")),
    `detail=${sourceFail ? sourceFail.slice(0, 60) : "absent"}`,
  );

  // ── (e) a verifier that names no instrument is refused ───────────────────────
  // The decidable half of the unverified-claim class: a bare weasel word, a
  // weasel word with filler, or a string too short to name anything. Measured
  // over the 607 claims already in the ledger this refuses 1 (0.2%) - the one
  // instance that named no instrument at all - so the rule is sharp rather than
  // a flood, and the prose-but-unsourced residue stays a WARN.

  const weaselCases = [
    ["bare-word", "test"],
    ["weasel-plus-filler", "read the file"],
    ["too-short", "ok"],
  ];
  for (const [name, verifiedBy] of weaselCases) {
    const b = block({ source_revision: settled }); // resolves through the env, so the claims leg is the only FAIL
    b.claims[0].verified_by = verifiedBy;
    const rr = await run(makeSession(`weasel-${name}.jsonl`, b));
    check(
      `(e) verified_by ${name} (${JSON.stringify(verifiedBy)}) exits 1 on that leg alone`,
      rr.code === 1 && failLines(rr.stdout) === 1 && /FAIL\s+claims-verified-by-names/.test(rr.stdout),
      `exit=${rr.code} fail-lines=${failLines(rr.stdout)}`,
    );
  }

  // A verifier that names a command or a path passes the same leg.
  for (const [name, verifiedBy] of [["command", "npm test -w packages/telegram"], ["path", "packages/telegram/test/index.test.mjs:2246"], ["quoted-absence", "no check exists; stated as an absence in the report"]] ) {
    const b = block({ source_revision: settled });
    b.claims[0].verified_by = verifiedBy;
    const rr = await run(makeSession(`verifier-${name}.jsonl`, b));
    check(
      `(e) verified_by naming ${name} does not fail that leg`,
      !/FAIL\s+claims-verified-by-names/.test(rr.stdout),
      `exit=${rr.code}${/WARN claims-verified-by-names/.test(rr.stdout) ? " (warned)" : ""}`,
    );
  }

  // ── (f) a close's own repository can be named, so its revision resolves ─────
  // A block whose revision lives outside the gate's default search set is refused;
  // the same sha resolves when the caller names the repo, which is the whole point
  // of --repo: the revision is checkable, the gate just has to be told where.

  if (fixtureHead) {
    const without = await run(makeSession("foreign-without.jsonl", block({ source_revision: fixtureHead })), [], {
      cwd: root,
      env: { BRAID_GATE_REPOS: "" },
    });
    check(
      "(f) without --repo a revision no default holds is refused",
      without.code === 1 && /FAIL\s+source-revision/.test(without.stdout),
      `exit=${without.code}`,
    );
    const withRepo = await run(
      makeSession("foreign-with.jsonl", block({ source_revision: fixtureHead })),
      ["--repo", fixtureRepo],
      { cwd: root, env: { BRAID_GATE_REPOS: "" } },
    );
    check(
      "(f) with --repo the same revision resolves and the label names the repo",
      withRepo.code === 0 && /resolved in /.test(withRepo.stdout) && !/WARN source-revision:/.test(withRepo.stdout),
      `exit=${withRepo.code} ${(withRepo.stdout.split("\n").find((l) => /source-revision/.test(l)) || "").trim().slice(0, 70)}`,
    );
  } else {
    console.log("SKIP  (f) the fixture repo could not be created here");
  }

}
