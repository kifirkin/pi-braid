/**
 * Check-result fixture, sections (i)-(n): source-revision freshness under
 * --strict-staleness, red-evidence pairing, census stamps, instrument
 * disclosure, gate-evidence shape and blocked-reason naming.
 */

export async function registerFreshnessEvidenceCases(ctx) {
  const { check, run, makeSession, block, failLines, withGates, settled, fixtureFirst, fixtureHead, fixtureSide, fixtureRepo, fixtureCensus, fx } = ctx;
  let r;

  // ── (i) source-revision-freshness: drift is named, and --strict-staleness is fatal ──
  // The fixture repo's first commit is one file behind its HEAD, so "the artifact's
  // revision" and "HEAD" differ by a known file and the moved count is a fact this
  // file can state rather than a number read from somewhere else.

  const driftSession = makeSession("drift.jsonl", block({ source_revision: fixtureFirst }));
  const relaxed = await run(driftSession, ["--repo", fixtureRepo]);
  check(
    "(i1) drift stays report-only by default, and the moved count is named in the transcript",
    relaxed.code === 0 && /moved:\s+\d+ file\(s\) since/.test(relaxed.stdout) && /PASS {2}source-revision-freshness/.test(relaxed.stdout),
    `exit=${relaxed.code}`,
  );

  const strictDrift = await run(driftSession, ["--repo", fixtureRepo, "--strict-staleness"]);
  check(
    "(i2) --strict-staleness turns the same drift into a failure that names the moved scope",
    strictDrift.code === 1 && /FAIL {2}source-revision-freshness/.test(strictDrift.stdout) && /FAIL \(--strict\): the artifact's scope moved/.test(strictDrift.stdout),
    `exit=${strictDrift.code}`,
  );

  const atHead = await run(makeSession("at-head.jsonl", block({ source_revision: fixtureHead })), ["--repo", fixtureRepo, "--strict-staleness"]);
  check(
    "(i3) a revision that IS HEAD passes even under --strict-staleness (the control)",
    atHead.code === 0 && /PASS {2}source-revision-freshness/.test(atHead.stdout),
    `exit=${atHead.code}`,
  );

  // The shape every close actually has: the block names its OWN commit, which is
  // not in HEAD until it is merged. This case is what the first real close exposed:
  // with it missing, the gate failed a correct block.
  const unmergedSession = makeSession("unmerged.jsonl", block({ source_revision: fixtureSide }));
  const unmergedRelaxed = await run(unmergedSession, ["--repo", fixtureRepo]);
  check(
    "(i4) an unmerged side-branch commit passes in report-only mode and the fact is stated",
    unmergedRelaxed.code === 0 && /PASS {2}source-revision-freshness/.test(unmergedRelaxed.stdout) && /unmerged or foreign revision/.test(unmergedRelaxed.stdout),
    `exit=${unmergedRelaxed.code}`,
  );

  const unmergedStrict = await run(unmergedSession, ["--repo", fixtureRepo, "--strict-staleness"]);
  check(
    "(i5) the same unmerged commit FAILS under --strict-staleness (consuming it as landed evidence)",
    unmergedStrict.code === 1 && /FAIL {2}source-revision-freshness/.test(unmergedStrict.stdout),
    `exit=${unmergedStrict.code}`,
  );

  // ── (j) red-evidence pairing: a RED row needs a build row beside it ─────────
  //
  // A planted revert reported from a tree that was never compiled is a RED for
  // the wrong reason, and the class has re-entered this ledger three times. The
  // read is warn-tier, so every case here asserts exit 0 and reads the WARN and
  // counter lines rather than a refusal.

  const redBuildWarn = (stdout) =>
    stdout.split("\n").filter((l) => l.startsWith("WARN gate-evidence red-build:"));
  const redBuildCounter = (stdout) =>
    stdout.split("\n").find((l) => l.startsWith("gate-evidence-red-build:"));

  r = await run(
    makeSession(
      "red-unpaired.jsonl",
      withGates([{ cmd: "revert src/extensions/foo.ts, then node test-foo.mjs", exit: 1 }]),
    ),
  );
  check(
    "(j1) a red row with no build row warns and counts 0/1",
    r.code === 0 &&
      redBuildWarn(r.stdout).length === 1 &&
      /no build or typecheck row/.test(redBuildWarn(r.stdout)[0]) &&
      redBuildCounter(r.stdout) === "gate-evidence-red-build: 0/1 red row(s) paired with a build row",
    `exit=${r.code} warn=${redBuildWarn(r.stdout)[0]?.slice(0, 70) ?? "absent"} counter=${redBuildCounter(r.stdout) ?? "absent"}`,
  );

  r = await run(
    makeSession(
      "red-paired.jsonl",
      withGates([
        { cmd: "revert src/extensions/foo.ts, then node test-foo.mjs", exit: 1 },
        { cmd: "cd packages/core && npx tsc --noEmit", exit: 0 },
      ]),
    ),
  );
  check(
    "(j2) the same red row paired with a build row is silent and counts 1/1",
    r.code === 0 &&
      redBuildWarn(r.stdout).length === 0 &&
      redBuildCounter(r.stdout) === "gate-evidence-red-build: 1/1 red row(s) paired with a build row",
    `exit=${r.code} warn=${redBuildWarn(r.stdout)[0]?.slice(0, 70) ?? "absent"} counter=${redBuildCounter(r.stdout) ?? "absent"}`,
  );

  r = await run(makeSession("no-red.jsonl", withGates([{ cmd: "npm run ci:check", exit: 0 }])));
  check(
    "(j3) a block with no red row is not asked the question and prints no counter",
    r.code === 0 && redBuildWarn(r.stdout).length === 0 && redBuildCounter(r.stdout) === undefined,
    `exit=${r.code} counter=${redBuildCounter(r.stdout) ?? "absent"}`,
  );

  // ── (k) a stamp must be the census of the revision it names ──────────────
  //
  // The failure this reads is a worker stamping the population it touched: the
  // number of changed files recorded where the merge path expects tracked entries.
  // The fixture repo's census at its HEAD is two entries, so a stamp of one is
  // wrong for its revision and a stamp of two is right, whatever the working tree
  // holds.

  const censusRun = fx("ls-tree", "-r", "--name-only", fixtureHead);
  if (censusRun.status === 0 && censusRun.stdout.trim() !== "") {
    // The census of the STAMPED revision, which is what the merge path compares
    // against; the working tree can legitimately differ from it.
    const tracked = fixtureCensus;
    r = await run(
      makeSession(
        "census-wrong.jsonl",
        block({ source_revision: fixtureHead, gate_evidence: [{ cmd: "node packages/core/scripts/check-placement.mjs --strict", exit: 0, stamp: `scanned ${tracked - 1} files at ${fixtureHead}` }] }),
      ),
      ["--repo", fixtureRepo],
    );
    check(
      "(k1) a stamp below the tracked census warns with both numbers",
      r.code === 0 && /WARN gate-evidence census: .*stamps \d+ but .* tracks \d+ entries/.test(r.stdout),
      `exit=${r.code} warn=${(r.stdout.match(/WARN gate-evidence census[^\n]*/) ?? ["absent"])[0].slice(0, 80)}`,
    );
    r = await run(
      makeSession(
        "census-right.jsonl",
        block({ source_revision: fixtureHead, gate_evidence: [{ cmd: "node packages/core/scripts/check-placement.mjs --strict", exit: 0, stamp: `scanned ${tracked} entries at ${fixtureHead}` }] }),
      ),
      ["--repo", fixtureRepo],
    );
    check(
      "(k2) the same row stamping the real census is silent",
      r.code === 0 && !/gate-evidence census/.test(r.stdout),
      `exit=${r.code} warn=${/gate-evidence census/.test(r.stdout) ? "present" : "absent"}`,
    );
  } else {
    check("(k) census fixture skipped: the fixture repo is not readable", false, `git -C ${fixtureRepo} ls-tree exited ${censusRun.status}`);
  }

  // ── (l) instrument disclosure: a figure must name the command that made it ──
  // The self-review store's most frequent class is a measurement taken through
  // something that changed what was measured, so this leg exists to make the
  // pairing decidable: a claim stating a figure with a program named is silent, the
  // same claim with prose only is a warning under an incomplete status and a
  // refusal once the block claims completion.

  {
    const disclosed = block({
      source_revision: settled, // the revision resolves, so the disclosure leg is the only subject
      claims: [
        {
          claim: "the suite passes 36 of 36 cases",
          verified_by: "npm run test in packages/telegram, exit 0",
          predicts: "node test-check-result.mjs exits 0",
        },
      ],
    });
    r = await run(makeSession("l-disclosed.jsonl", disclosed));
    check(
      "(l1) a figure with the command that produced it is silent",
      r.code === 0 && !/instrument-undisclosed/.test(r.stdout) && /instrument-disclosure: 1\/1 claim\(s\) carry a figure, 0 without a command/.test(r.stdout),
      `exit=${r.code} warn=${/instrument-undisclosed/.test(r.stdout) ? "present" : "absent"}`,
    );

    const prose = block({
      source_revision: settled,
      claims: [
        {
          claim: "the suite passes 36 of 36 cases",
          verified_by: "looked at the output and it was green",
          predicts: "node test-check-result.mjs exits 0",
        },
      ],
    });
    // The tier boundary: an incomplete result may state what it does not know.
    const prosePartial = { ...prose, status: "partial" };
    r = await run(makeSession("l-prose-completed.jsonl", prose));
    check(
      "(l2) a completed block whose figure names no command is REFUSED",
      r.code === 1 &&
        failLines(r.stdout) === 1 &&
        /FAIL\s+instrument-disclosure: 1 claim\(s\) state a figure with no command/.test(r.stdout) &&
        /a completed block attests a finished result/.test(r.stdout),
      `exit=${r.code} fail-lines=${failLines(r.stdout)}`,
    );
    r = await run(makeSession("l-prose-partial.jsonl", prosePartial));
    check(
      "(l2a) the same claim under status=partial warns and still passes (the tier boundary)",
      r.code === 0 &&
        /WARN instrument-undisclosed: claim 0 states "36 of 36"/.test(r.stdout) &&
        /1 without a command \(advisory: status is not completed/.test(r.stdout),
      `exit=${r.code} warn=${/WARN instrument-undisclosed/.test(r.stdout) ? "present" : "absent"}`,
    );

    r = await run(makeSession("l-prose.jsonl", prosePartial), ["--fail-on-instrument"]);
    check(
      "(l3) --fail-on-instrument lifts the warning tier for an incomplete block too",
      r.code === 1 && failLines(r.stdout) === 1 && /FAIL\s+instrument-disclosure: 1 claim\(s\) state a figure with no command/.test(r.stdout),
      `exit=${r.code} fail-lines=${failLines(r.stdout)}`,
    );

    // A named command field is disclosure even when the prose is quiet.
    const fieldCmd = block({
      source_revision: settled,
      // The command field names a runnable file, so the block also carries the row
      // that records that run: disclosure and parity are separate reads, and a
      // block that names a program is asked for both.
      gate_evidence: [{ cmd: "node check-dossiers.mjs --all", exit: 0 }],
      claims: [
        {
          claim: "72 dossiers were read",
          verified_by: "the dossier set",
          command: "node check-dossiers.mjs --all",
          predicts: "node check-dossiers.mjs --all exits 0",
        },
      ],
    });
    r = await run(makeSession("l-field.jsonl", fieldCmd));
    check(
      "(l4) a command field counts as disclosure",
      r.code === 0 && !/instrument-undisclosed/.test(r.stdout),
      `exit=${r.code} warn=${/instrument-undisclosed/.test(r.stdout) ? "present" : "absent"}`,
    );
  }

  // ── (m) gate-evidence shape: a row must carry {cmd, exit} ───────────────────
  // A prose row reads fine to a person and cannot be re-run by the sampler, so the
  // evidence behind a close is unreadable exactly when someone needs it. The gap
  // was a WARN until the registry was counted (2 899 of 2 899 rows already shaped),
  // and these cases pin the refusal.

  {
    const prose = block({ source_revision: settled, gate_evidence: ["check ran, all green", "placement clean (seat)"] });
    r = await run(makeSession("m-prose.jsonl", prose));
    check(
      "(m1) prose gate rows fail the shape check",
      r.code === 1 && /FAIL\s+gate-evidence-shape\s+\(0\/2 row/.test(r.stdout),
      `exit=${r.code} fail=${(r.stdout.match(/FAIL\s+gate-evidence-shape[^\n]*/) ?? ["absent"])[0].slice(0, 60)}`,
    );

    const noExit = block({ source_revision: settled, gate_evidence: [{ cmd: "true" }] });
    r = await run(makeSession("m-noexit.jsonl", noExit));
    check(
      "(m2) an object without an exit code fails the same way",
      r.code === 1 && /FAIL\s+gate-evidence-shape/.test(r.stdout),
      `exit=${r.code} fail=${(r.stdout.match(/FAIL\s+gate-evidence-shape[^\n]*/) ?? ["absent"])[0].slice(0, 60)}`,
    );

    const shaped = block({ source_revision: settled, gate_evidence: [{ cmd: "true", exit: 0 }] });
    r = await run(makeSession("m-shaped.jsonl", shaped));
    check(
      "(m3) a {cmd, exit} row passes",
      r.code === 0 && !/FAIL\s+gate-evidence-shape/.test(r.stdout),
      `exit=${r.code} fail=${/FAIL\s+gate-evidence-shape/.test(r.stdout) ? "present" : "absent"}`,
    );
  }

  // ── (n) a blocked close names the field the contract reads ──────────────────
  // The validator asks for `blocked_reason`. A close that writes only `reason`
  // has not said why it stopped, and the refusal has to name the field it wanted:
  // the writer that reads it is out of context, and a message naming no field
  // sends it to the same guess again. A legacy alias is not read, and the message
  // says so. Each block is otherwise valid, so the verdict is this leg alone.

  {
    const withReason = block({
      status: "blocked",
      source_revision: settled,
      blocked_reason: "waits on the fixture",
    });
    r = await run(makeSession("n-blocked-reason.jsonl", withReason));
    check(
      "(n1) a blocked block carrying blocked_reason passes",
      r.code === 0 && /PASS\s+blocked-reason/.test(r.stdout),
      `exit=${r.code} fail-lines=${failLines(r.stdout)}`,
    );

    const legacy = block({ status: "blocked", source_revision: settled, reason: "waits on the fixture" });
    r = await run(makeSession("n-legacy-reason.jsonl", legacy));
    check(
      "(n2) a blocked block carrying only reason fails, and the message names blocked_reason",
      r.code === 1 &&
        failLines(r.stdout) === 1 &&
        /FAIL\s+blocked-reason\s+\(blocked requires blocked_reason; a reason field is not read\)/.test(r.stdout),
      `exit=${r.code} fail-lines=${failLines(r.stdout)}`,
    );

    const neither = block({ status: "blocked", source_revision: settled });
    r = await run(makeSession("n-no-reason.jsonl", neither));
    check(
      "(n3) a blocked block carrying neither fails with the same field name",
      r.code === 1 &&
        failLines(r.stdout) === 1 &&
        /FAIL\s+blocked-reason\s+\(blocked requires blocked_reason\)/.test(r.stdout),
      `exit=${r.code} fail-lines=${failLines(r.stdout)}`,
    );
  }

}
