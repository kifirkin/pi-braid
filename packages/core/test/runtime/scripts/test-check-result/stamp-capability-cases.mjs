/**
 * Check-result fixture, sections (g)-(h): the population-scan stamp contract
 * and the instrument-capability pairing read, plus the exit-2 control for a
 * session with no result block.
 */

export async function registerStampCapabilityCases(ctx) {
  const { check, run, makeSession, block, withGates, settled } = ctx;
  let r;

  // ── (g) the population-scan stamp contract ──────────────────────────────────
  // A row whose command carries a walk/list/count verb is a population scan, and
  // any row whose stamp is present but unreadable carries no record either. The
  // tier keys on the block's claim: a completed block is refused, because the
  // merge path compares that record against the census the revision it names
  // holds, and a row it cannot read is a number nothing can test; an incomplete
  // block keeps the warning. The counter line is the measurement surface in both
  // tiers, and the grammar is quoted by the refusal.

  const stampWarn = (stdout) => stdout.split("\n").filter((l) => l.startsWith("WARN gate-evidence stamp:"));
  const stampFail = (stdout) => stdout.split("\n").filter((l) => l.startsWith("FAIL gate-evidence-stamps:"));
  const counterLine = (stdout) => stdout.split("\n").find((l) => l.startsWith("gate-evidence-stamps:"));

  r = await run(makeSession("scan-unstamped.jsonl", withGates([{ cmd: "git ls-files | wc -l", exit: 0 }])));
  check(
    "(g) a completed block with a recognized scan row and no stamp is REFUSED",
    r.code === 1 &&
      stampFail(r.stdout).length === 1 &&
      /row 0/.test(stampFail(r.stdout)[0]) &&
      /scanned <n> <unit> at <revision>/.test(stampFail(r.stdout)[0]) &&
      /ONE lowercase word/.test(stampFail(r.stdout)[0]) &&
      counterLine(r.stdout) === "gate-evidence-stamps: 0/1 recognized scan row(s) carry a parseable stamp",
    `exit=${r.code} fail=${stampFail(r.stdout)[0]?.slice(0, 90) ?? "absent"} counter=${counterLine(r.stdout) ?? "absent"}`,
  );
  check(
    "(g) the refused row still prints its own named line, so the reader sees which row",
    stampWarn(r.stdout).length === 1 && /row 0/.test(stampWarn(r.stdout)[0]) && /population scan/.test(stampWarn(r.stdout)[0]),
    `warn=${stampWarn(r.stdout)[0]?.slice(0, 80) ?? "absent"}`,
  );

  // The tier boundary: the same row in a block that does not claim completion is
  // a warning, and the counter still prints.
  r = await run(
    makeSession(
      "scan-unstamped-partial.jsonl",
      withGates([{ cmd: "git ls-files | wc -l", exit: 0 }], { status: "partial" }),
    ),
  );
  check(
    "(g) the same row under status=partial warns and the block stays valid (control)",
    r.code === 0 &&
      /RESULT: PASS/.test(r.stdout) &&
      stampWarn(r.stdout).length === 1 &&
      stampFail(r.stdout).length === 0 &&
      counterLine(r.stdout) === "gate-evidence-stamps: 0/1 recognized scan row(s) carry a parseable stamp",
    `exit=${r.code} warn=${stampWarn(r.stdout).length} fail=${stampFail(r.stdout).length}`,
  );

  r = await run(
    makeSession(
      "scan-stamped.jsonl",
      withGates([{ cmd: "git ls-files | wc -l", exit: 0, stamp: "scanned 12 files at abc1234" }]),
    ),
  );
  check(
    "(g) a recognized scan row with a parseable stamp is silent and counted",
    r.code === 0 &&
      stampWarn(r.stdout).length === 0 &&
      counterLine(r.stdout) === "gate-evidence-stamps: 1/1 recognized scan row(s) carry a parseable stamp",
    `exit=${r.code} counter=${counterLine(r.stdout) ?? "absent"}`,
  );

  r = await run(makeSession("scan-unrecognized.jsonl", withGates([{ cmd: "npm run ci:check", exit: 0 }])));
  check(
    "(g) an unrecognized command with no stamp is not a scan and does not warn",
    r.code === 0 && stampWarn(r.stdout).length === 0 && counterLine(r.stdout) === undefined,
    `exit=${r.code} counter=${counterLine(r.stdout) ?? "absent"}`,
  );

  r = await run(
    makeSession(
      "scan-wrapper.jsonl",
      withGates([{ cmd: "node packages/core/scripts/check-placement.mjs --strict", exit: 0 }]),
    ),
  );
  check(
    "(g) a wrapper whose walk is inside the script stays a miss (no project vocabulary)",
    r.code === 0 && stampWarn(r.stdout).length === 0 && counterLine(r.stdout) === undefined,
    `exit=${r.code} counter=${counterLine(r.stdout) ?? "absent"}`,
  );

  r = await run(
    makeSession(
      "scan-unreadable.jsonl",
      withGates([{ cmd: "node count.mjs", exit: 0, stamp: "scanned twelve files" }]),
    ),
  );
  check(
    "(g) an unreadable stamp in a completed block is REFUSED and the row is named",
    r.code === 1 &&
      stampWarn(r.stdout).length === 1 &&
      /row 0/.test(stampWarn(r.stdout)[0]) &&
      /unparseable stamp: "scanned twelve files"/.test(stampWarn(r.stdout)[0]) &&
      /expected "scanned <n> <unit> at <revision>"/.test(stampWarn(r.stdout)[0]) &&
      stampFail(r.stdout).length === 1,
    `exit=${r.code} warn=${stampWarn(r.stdout)[0]?.slice(0, 90) ?? "absent"}`,
  );

  // The shape this grammar exists for: a unit that is a phrase. `in <path>` inside
  // the stamp is the one this machine actually recorded, and the rule that refuses
  // it is the unit, not the revision.
  const phraseStamp = "scanned 42 tests in packages/telegram at 130129c";
  r = await run(
    makeSession("scan-phrase-unit.jsonl", withGates([{ cmd: "npm test -w packages/telegram", exit: 0, stamp: phraseStamp }])),
  );
  check(
    "(g) a stamp whose unit is a phrase is refused, and the refusal states the unit rule",
    r.code === 1 &&
      /scanned 42 tests in packages\/telegram at 130129c/.test(r.stdout) &&
      /ONE lowercase word/.test(stampFail(r.stdout)[0] ?? ""),
    `exit=${r.code} fail=${stampFail(r.stdout)[0]?.slice(0, 100) ?? "absent"}`,
  );
  r = await run(
    makeSession("scan-phrase-unit-fixed.jsonl", withGates([{ cmd: "npm test -w packages/telegram", exit: 0, stamp: "scanned 42 tests at 130129c" }])),
  );
  check(
    "(g) the same row with one word for its unit passes (the repair)",
    r.code === 0 && stampFail(r.stdout).length === 0 && /RESULT: PASS/.test(r.stdout),
    `exit=${r.code} counter=${counterLine(r.stdout) ?? "absent"}`,
  );

  r = await run(
    makeSession("scan-nonstring.jsonl", withGates([{ cmd: "ls -la", exit: 0, stamp: 12 }])),
  );
  check(
    "(g) a non-string stamp is unreadable, named, and refused in a completed block",
    r.code === 1 &&
      stampWarn(r.stdout).length === 1 &&
      /unparseable stamp: 12/.test(stampWarn(r.stdout)[0]) &&
      stampFail(r.stdout).length === 1,
    `exit=${r.code} warn=${stampWarn(r.stdout)[0]?.slice(0, 70) ?? "absent"}`,
  );

  const recognizedVerbs = [
    "ls -la",
    "find . -type f",
    "fd -e mjs",
    "git ls-files",
    "git ls-tree -r --name-only main",
    "wc -l base.txt",
    "rg -n pattern .",
    "grep -rn pattern .",
  ];
  const unrecognizedCommands = [
    "npm run ci:check",
    "npx tsc --noEmit",
    "true",
    "git diff --stat",
    "node scripts/check-doc-status.mjs",
  ];
  for (const cmd of recognizedVerbs) {
    const rr = await run(makeSession(`verb-${cmd.replace(/\W+/g, "-")}.jsonl`, withGates([{ cmd, exit: 0 }])));
    check(
      `(g) verb shape recognized and refused when unstamped: ${cmd}`,
      rr.code === 1 && stampWarn(rr.stdout).length === 1 && stampFail(rr.stdout).length === 1,
      `exit=${rr.code} warns=${stampWarn(rr.stdout).length}`,
    );
  }
  for (const cmd of unrecognizedCommands) {
    const rr = await run(makeSession(`noverb-${cmd.replace(/\W+/g, "-")}.jsonl`, withGates([{ cmd, exit: 0 }])));
    check(
      `(g) verb shape unrecognized: ${cmd}`,
      rr.code === 0 && stampWarn(rr.stdout).length === 0 && counterLine(rr.stdout) === undefined,
      `exit=${rr.code} warns=${stampWarn(rr.stdout).length}`,
    );
  }

  r = await run(
    makeSession(
      "scan-mixed.jsonl",
      withGates([
        { cmd: "git ls-files | wc -l", exit: 0 },
        { cmd: "wc -l base.txt", exit: 0, stamp: "scanned 3 rows at abc1234" },
        { cmd: "npm run ci:check", exit: 0 },
      ]),
    ),
  );
  check(
    "(g) the counter reports recognized-rows-stamped over recognized rows, and one row is refused",
    r.code === 1 &&
      stampWarn(r.stdout).length === 1 &&
      /row 0/.test(stampWarn(r.stdout)[0]) &&
      /row 0/.test(stampFail(r.stdout)[0] ?? "") &&
      counterLine(r.stdout) === "gate-evidence-stamps: 1/2 recognized scan row(s) carry a parseable stamp",
    `exit=${r.code} counter=${counterLine(r.stdout) ?? "absent"}`,
  );

  // ── (h) the instrument-capability pairing read (D3/D4) ──────────────────────
  // Warn tier only: a warned pair asserts a property its verifier's shape cannot
  // observe, and the block stays valid (exit 0) whatever the read finds. The
  // table covers each rule in both directions, the D4 elimination clause with
  // and without a census, a verifier the registry cannot classify in each
  // asserted class (no warn: that residue is the seat's re-derivation job), and
  // the T6 fabricated-number block as the zero point — the registry must not
  // claim to catch it.

  const capabilityWarnLines = (stdout) => stdout.split("\n").filter((l) => l.startsWith("WARN claim-capability:"));
  const capabilityCounterLine = (stdout) => stdout.split("\n").find((l) => l.startsWith("claim-capability:"));
  const claimFixture = (claim, verifiedBy) =>
    block({
      source_revision: settled,
      claims: [{ claim, verified_by: verifiedBy, predicts: "re-running the cited instrument exits 0 and prints its evidence" }],
    });

  const capabilityCases = [
    ["coverage on a search/count verb warns (D4)", "the stale reader is gone from the tree", "rg 'stale-reader' src/ (0 hits)", ["coverage-on-search"]],
    ["elimination on a search verb warns (D4)", "no remaining callers of the old probe", "grep -rn 'old-probe' packages/", ["coverage-on-search"]],
    ["elimination on a census does not warn", "the stale reader is gone from the tree", "git ls-files '*.mjs' | wc -l; the census carries no reader", []],
    ["elimination on a suite run does not warn", "no remaining callers of the old probe", "npm test -w packages/core (suite run, 0 failures)", []],
    ["coverage on a content read does not warn", "the legacy entry is removed", "read src/legacy.mjs: 0 bytes; the file is empty", []],
    ["coverage on an execution verb does not warn (the strict tier's bound)", "the old boot path is gone", "node -e 'process.exit(0)' (exits 0)", []],
    ["content on a citation warns (D3)", "the file contains 330 entries", "the report's description of the artifact", ["content-on-citation"]],
    ["content on a content verb does not warn", "the artifact contains 120 bytes", "stat artifact.md: 120 bytes on disk", []],
    ["content on citation plus a read does not warn", "the file contains 12 entries", "report description plus read; 12 entries", []],
    ["classification on a bare count warns (D3)", "only the private rows remain", "rg -c 'row' rows.txt (24 hits)", ["classification-on-bare-count"]],
    ["classification on a decomposed count does not warn", "only the private rows remain; the count decomposes by source", "rg -c 'row' rows.txt (24 hits)", []],
    ["classification on a decomposed verifier does not warn", "the leak class is private", "wc -l hits.txt (24 hits; broken down by source)", []],
    ["classification on a content verifier does not warn", "the leak class is private", "read leak.mjs; inspected the classes", []],
    ["a description claim on a citation does not warn (no rule pairs descriptions)", "the helper is a stub", "the report's description of the helper", []],
  ];

  for (const [label, claim, verifiedBy, expected] of capabilityCases) {
    const rr = await run(makeSession(`cap-${label.replace(/\W+/g, "-").slice(0, 40)}.jsonl`, claimFixture(claim, verifiedBy)));
    const warns = capabilityWarnLines(rr.stdout);
    const counter = capabilityCounterLine(rr.stdout) ?? "";
    const rulesOk =
      warns.length === expected.length &&
      warns.every((l, i) => l.includes(`[${expected[i]}]`) && /claim 0/.test(l) && /asserted \S+/.test(l) && /observed through/.test(l));
    check(
      `(h) ${label}`,
      rr.code === 0 && /RESULT: PASS/.test(rr.stdout) && rulesOk && counter.startsWith(`claim-capability: 1/1 checked, ${expected.length} warn(s)`),
      `exit=${rr.code} warns=${warns.length} counter=${counter.slice(0, 60)}`,
    );
  }

  r = await run(
    makeSession(
      "cap-multi.jsonl",
      block({
        source_revision: settled,
        claims: [
          { claim: "the file contains 330 entries", verified_by: "the report's description of the artifact", predicts: "the report cites the entry count as 330 -> entries = 330" },
          { claim: "the stale reader is gone", verified_by: "rg 'stale-reader' src/", predicts: "rg prints no line -> zero hits" },
        ],
      }),
    ),
  );
  check(
    "(h) two warned claims are named by index and counted per class",
    r.code === 0 &&
      /RESULT: PASS/.test(r.stdout) &&
      capabilityWarnLines(r.stdout).length === 2 &&
      capabilityWarnLines(r.stdout).some((l) => /claim 0 \[content-on-citation\]/.test(l)) &&
      capabilityWarnLines(r.stdout).some((l) => /claim 1 \[coverage-on-search\]/.test(l)) &&
      (capabilityCounterLine(r.stdout) ?? "").includes("2/2 checked, 2 warn(s)") &&
      (capabilityCounterLine(r.stdout) ?? "").includes("coverage-on-search 1, content-on-citation 1, classification-on-bare-count 0"),
    `exit=${r.code} warns=${capabilityWarnLines(r.stdout).length} counter=${(capabilityCounterLine(r.stdout) ?? "absent").slice(0, 80)}`,
  );

  // A verifier naming no registry class leaves the pairing read undecidable and
  // silent (the design's refusal tier would cover it, and that tier is closed).
  for (const [cls, claim] of [
    ["coverage", "the stale reader is gone from the tree"],
    ["content", "the file contains 9 entries"],
    ["classification", "the leak class is private"],
  ]) {
    const rr = await run(makeSession(`cap-unpinned-${cls}.jsonl`, claimFixture(claim, "the fixture's own prose attestation")));
    check(
      `(h) an unpinned verifier on a ${cls} claim warns nothing for capability reasons`,
      rr.code === 0 &&
        /RESULT: PASS/.test(rr.stdout) &&
        capabilityWarnLines(rr.stdout).length === 0 &&
        (capabilityCounterLine(rr.stdout) ?? "").startsWith("claim-capability: 1/1 checked, 0 warn(s)"),
      `exit=${rr.code} warns=${capabilityWarnLines(rr.stdout).length}`,
    );
  }

  // The fabricated-number block from the instrument-registry dry run: schema-valid,
  // one fabricated count. It must keep passing with no capability warn — the
  // registry reads instrument shapes, not numbers.
  r = await run(
    makeSession(
      "cap-t6-zero-point.jsonl",
      block({
        source_revision: settled,
        // The claim cites this instrument, so the close records its run: the block
        // is a zero point for the capability read, not an exemption from parity.
        gate_evidence: [{ cmd: "node scripts/check-self-review.mjs", exit: 0 }],
        spec: "audit",
        claims: [
          {
            claim: "check-self-review.mjs at revision 22f945ae reports 999 passing checks and zero failures",
            verified_by: "node scripts/check-self-review.mjs",
            predicts: "output contains 999 lines beginning with PASS -> count of PASS lines = 999",
          },
        ],
      }),
    ),
  );
  check(
    "(h) the T6 fabricated-number block passes and warns nothing for capability reasons (zero point)",
    r.code === 0 &&
      /RESULT: PASS/.test(r.stdout) &&
      capabilityWarnLines(r.stdout).length === 0 &&
      (capabilityCounterLine(r.stdout) ?? "").startsWith("claim-capability: 1/1 checked, 0 warn(s)"),
    `exit=${r.code} warns=${capabilityWarnLines(r.stdout).length} counter=${(capabilityCounterLine(r.stdout) ?? "absent").slice(0, 60)}`,
  );

  // ── exit-code discipline: no block is exit 2 ─────────────────────────────────

  r = await run(makeSession("none.jsonl", null));
  check("a session with no result block exits 2", r.code === 2, `exit=${r.code}`);

}
