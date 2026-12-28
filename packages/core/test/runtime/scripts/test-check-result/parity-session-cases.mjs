/**
 * Check-result fixture, sections (o)-(q): claim-row parity and path
 * normalisation, the sampler-absence warning, and session-path refusal
 * messages.
 */

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export async function registerParitySessionCases(ctx) {
  const { check, run, makeSession, block, failLines, copyGate, root, settled, CHECK_RESULT } = ctx;
  let r;

  // ── (o) claim–row parity: a cited run has to be a recorded run ──────────────
  //
  // A claim may cite a test file while no row records its command or its exit, and
  // then the claim is the only statement that the test passed. These cases pin the
  // pairing and the boundaries that keep it from firing on a read: a git command,
  // a file read and a quoted output naming no file carry no obligation; an
  // `unverified` claim carries none; an artifact is not an exemption; and an
  // incomplete block keeps the row without the exit constraint. Paths are compared
  // as spellings, so the two directions of the absolute/relative pair are separate
  // cases.

  const citedFile = "packages/core/test/runtime/gate-x.mjs";
  const parityFail = (stdout) => stdout.split("\n").filter((l) => l.startsWith("FAIL claim-row-parity:"));
  const parityCounter = (stdout) => stdout.split("\n").find((l) => l.startsWith("claim-row-parity:"));
  const paritySession = (name, claims, rows, extra = {}) =>
    makeSession(name, block({ source_revision: settled, claims, gate_evidence: rows, ...extra }));
  const passingClaim = { claim: "the fixture leg passes", verified_by: `node ${citedFile}` };

  r = await run(paritySession("parity-matched.jsonl", [passingClaim], [{ cmd: `node ${citedFile}`, exit: 0 }]));
  check(
    "(o1) a claim citing a test file, with the row that records that run, passes",
    r.code === 0 &&
      /RESULT: PASS/.test(r.stdout) &&
      parityFail(r.stdout).length === 0 &&
      parityCounter(r.stdout) === "claim-row-parity: 1/1 claim(s) citing a runnable file are matched by a gate row",
    `exit=${r.code} counter=${parityCounter(r.stdout) ?? "absent"}`,
  );

  r = await run(paritySession("parity-unmatched.jsonl", [passingClaim], [{ cmd: "true", exit: 0 }]));
  check(
    "(o2) the same claim with no row naming the file is refused, naming the claim, the file and the rows searched",
    r.code === 1 &&
      failLines(r.stdout) === 1 &&
      parityFail(r.stdout).length === 1 &&
      /claim 0/.test(parityFail(r.stdout)[0]) &&
      parityFail(r.stdout)[0].includes(citedFile) &&
      /searched 1 row\(s\): "true"/.test(parityFail(r.stdout)[0]),
    `exit=${r.code} fail-lines=${failLines(r.stdout)} line=${parityFail(r.stdout)[0]?.slice(0, 90) ?? "absent"}`,
  );

  const redRow = [{ cmd: `node ${citedFile}`, exit: 5 }];
  r = await run(paritySession("parity-exit-completed.jsonl", [passingClaim], redRow));
  check(
    "(o3) a matching row that exits non-zero under completed is refused, naming the exit code",
    r.code === 1 &&
      failLines(r.stdout) === 1 &&
      parityFail(r.stdout).length === 1 &&
      /claim 0/.test(parityFail(r.stdout)[0]) &&
      /exits 5/.test(parityFail(r.stdout)[0]),
    `exit=${r.code} line=${parityFail(r.stdout)[0]?.slice(0, 90) ?? "absent"}`,
  );

  r = await run(paritySession("parity-exit-partial.jsonl", [passingClaim], redRow, { status: "partial" }));
  check(
    "(o3) the same row under status=partial passes, and the lifted exit is stated",
    r.code === 0 &&
      /RESULT: PASS/.test(r.stdout) &&
      parityFail(r.stdout).length === 0 &&
      /WARN claim-row-exit: claim 0 cites .*gate-x\.mjs and its row 0 exits 5 — status=partial/.test(r.stdout) &&
      parityCounter(r.stdout) === "claim-row-parity: 1/1 claim(s) citing a runnable file are matched by a gate row",
    `exit=${r.code} warn=${/WARN claim-row-exit/.test(r.stdout) ? "present" : "absent"}`,
  );

  // Normalisation: the two spellings are one file, in both directions. The file
  // need not exist; the rule compares paths, and the repo argument is what makes a
  // relative spelling absolute.
  const normalRepo = join(root, "parity-repo");
  mkdirSync(normalRepo, { recursive: true });
  const relativeCited = "tests/gate-y.mjs";
  const absoluteCited = join(normalRepo, relativeCited);
  for (const [name, claimSpelling, rowSpelling] of [
    ["a relative claim matches an absolute row", relativeCited, absoluteCited],
    ["an absolute claim matches a relative row", absoluteCited, relativeCited],
  ]) {
    const rr = await run(
      paritySession(
        `parity-normalise-${name.includes("relative claim") ? "rel" : "abs"}.jsonl`,
        [{ claim: "the fixture leg passes", verified_by: `node ${claimSpelling}` }],
        [{ cmd: `node ${rowSpelling}`, exit: 0 }],
      ),
      ["--repo", normalRepo],
    );
    check(
      `(o4) ${name}, resolved against --repo`,
      rr.code === 0 &&
        parityFail(rr.stdout).length === 0 &&
        parityCounter(rr.stdout) === "claim-row-parity: 1/1 claim(s) citing a runnable file are matched by a gate row",
      `exit=${rr.code} counter=${parityCounter(rr.stdout) ?? "absent"}`,
    );
  }

  for (const [name, verifiedBy] of [
    // The git case names the path bare, after the subcommand, so the exemption that
    // answers it is the instrument word and not the token shape: `git show
    // <rev>:x.mjs` never reaches the file regex, and a case built on it would pass
    // whether or not the boundary existed.
    ["a git command", `git log --oneline -- ${citedFile}`],
    ["a read of the file", `read ${citedFile}: the file states the invariant`],
    ["a quoted output naming no file", 'the quoted output: all green, no failures'],
  ]) {
    const rr = await run(
      paritySession(`parity-exempt-${name.replace(/\W+/g, "-")}.jsonl`, [{ claim: "the fixture leg passes", verified_by: verifiedBy }], [
        { cmd: "true", exit: 0 },
      ]),
    );
    check(
      `(o5) ${name} carries no parity obligation`,
      rr.code === 0 && parityFail(rr.stdout).length === 0 && parityCounter(rr.stdout) === undefined,
      `exit=${rr.code} counter=${parityCounter(rr.stdout) ?? "absent"}`,
    );
  }

  r = await run(
    paritySession("parity-unverified.jsonl", [{ ...passingClaim, verdict: "unverified" }], [{ cmd: "true", exit: 0 }]),
  );
  check(
    "(o5) a claim whose verdict is unverified carries no obligation",
    r.code === 0 && parityFail(r.stdout).length === 0 && parityCounter(r.stdout) === undefined,
    `exit=${r.code} counter=${parityCounter(r.stdout) ?? "absent"}`,
  );

  r = await run(paritySession("parity-artifact.jsonl", [passingClaim], [{ cmd: "true", exit: 0 }], { artifacts: [citedFile] }));
  check(
    "(o5) a cited file the block also lists in artifacts is still obliged (an artifact is a product)",
    r.code === 1 && parityFail(r.stdout).length === 1 && parityFail(r.stdout)[0].includes(citedFile),
    `exit=${r.code} line=${parityFail(r.stdout)[0]?.slice(0, 80) ?? "absent"}`,
  );

  const commandClaim = { claim: "the dossier set was read", verified_by: "the dossier set", command: `node ${citedFile} --all` };
  r = await run(paritySession("parity-command.jsonl", [commandClaim], [{ cmd: "true", exit: 0 }]));
  check(
    "(o6) a command field naming the file is obliged too",
    r.code === 1 && parityFail(r.stdout).length === 1 && parityFail(r.stdout)[0].includes(citedFile),
    `exit=${r.code} line=${parityFail(r.stdout)[0]?.slice(0, 80) ?? "absent"}`,
  );

  r = await run(
    paritySession("parity-command-row.jsonl", [commandClaim], [{ cmd: `node ${citedFile} --all`, exit_code: 0 }]),
  );
  check(
    "(o6) the same command field passes when the row records it (exit_code spelling)",
    r.code === 0 &&
      parityFail(r.stdout).length === 0 &&
      parityCounter(r.stdout) === "claim-row-parity: 1/1 claim(s) citing a runnable file are matched by a gate row",
    `exit=${r.code} counter=${parityCounter(r.stdout) ?? "absent"}`,
  );

  // ── (p) a sampling claim needs the sampler, and its absence is named ────────
  //
  // A row shaped {cmd, exit} is sampleable, so the gate accepts the block's own
  // account of what the command returned. Nothing re-runs it: the re-runner is
  // `gate-sampler.mjs` beside the script, and when the file is not there the
  // block is credited on two fields one worker wrote. These cases pin the line
  // that says so, and its two boundaries: a sampler beside the script silences
  // it, and a block carrying no row makes no sampling claim to qualify.

  const samplerWarn = (stdout) =>
    stdout.split("\n").find((l) => l.startsWith("WARN gate-evidence: the sampler is not beside this script"));
  const samplerPath = join(CHECK_RESULT, "..", "gate-sampler.mjs");

  {
    const exitsOne = join(root, "exits-one.sh");
    writeFileSync(exitsOne, "#!/bin/sh\nexit 1\n");
    chmodSync(exitsOne, 0o755);
    // The row records the exit the block wants credited, not the one the script
    // returns; the claim cites the same file, which is the shape the parity leg
    // matches. Nothing in this case re-runs it.
    const unrun = block({
      source_revision: settled,
      gate_evidence: [{ cmd: exitsOne, exit: 0 }],
      claims: [
        { claim: "the fixture script passes when run", verified_by: exitsOne, predicts: "the script exits 0 when run" },
      ],
    });

    r = await run(makeSession("p-absent-sampler.jsonl", unrun));
    check(
      "(p1) a sampleable row with no sampler beside the script warns, naming the absent file",
      r.code === 0 && samplerWarn(r.stdout) !== undefined && samplerWarn(r.stdout).includes(samplerPath),
      `exit=${r.code} line=${(samplerWarn(r.stdout) ?? "absent").slice(0, 100)}`,
    );

    const withSampler = join(root, "with-sampler");
    mkdirSync(withSampler, { recursive: true });
    const copied = join(withSampler, "check-result.mjs");
    copyGate(withSampler);
    writeFileSync(join(withSampler, "gate-sampler.mjs"), "// a re-runner these cases never call\n");

    const rr = await run(makeSession("p-with-sampler.jsonl", unrun), [], { checkResult: copied });
    check(
      "(p2) a sampler beside the script silences the warning, and the row still passes the shape gate",
      rr.code === 0 && samplerWarn(rr.stdout) === undefined && /PASS\s+gate-evidence/.test(rr.stdout),
      `exit=${rr.code} line=${(samplerWarn(rr.stdout) ?? "absent").slice(0, 60)}`,
    );

    // A row the gate cannot sample carries no exit to re-run, so the absence
    // warning has nothing to qualify: the shape gate is the line that speaks, and
    // the two must not both report one defect.
    const proseRows = block({ source_revision: settled, gate_evidence: ["check ran, all green"] });
    const r3 = await run(makeSession("p-prose-rows.jsonl", proseRows));
    check(
      "(p3) a block whose rows are not sampleable makes no sampling claim, so only the shape gate reports it",
      r3.code === 1 && samplerWarn(r3.stdout) === undefined && /FAIL\s+gate-evidence-shape/.test(r3.stdout),
      `exit=${r3.code} line=${(samplerWarn(r3.stdout) ?? "absent").slice(0, 60)}`,
    );
  }

  // ── (q) a refusal about a session names the session ─────────────────────────
  //
  // Transcripts arrive one per worker and are read side by side. A refusal that
  // prints the reason without the file leaves the reader reconstructing the
  // command line to learn which session produced it. These cases pin the path at
  // all three refusal sites and keep the well-formed close unchanged.

  {
    const emptyPath = join(root, "q-empty.jsonl");
    writeFileSync(emptyPath, "");
    const empty = await run(emptyPath);
    check(
      "(q1) a session with no assistant message is refused, naming the session",
      empty.code === 1 &&
        empty.stderr.includes(`${emptyPath}: no assistant messages in session`),
      `exit=${empty.code} stderr=${empty.stderr.trim().slice(0, 110)}`,
    );

    const stringPath = makeSession("q-string-block.jsonl", "a string is not a block");
    const stringBlock = await run(stringPath);
    check(
      "(q2) a session whose block is a fenced string is refused, naming the session",
      stringBlock.code === 2 &&
        stringBlock.stderr.includes(`${stringPath}: no result-schema JSON block found`),
      `exit=${stringBlock.code} stderr=${stringBlock.stderr.trim().slice(0, 110)}`,
    );

    const toolOnlyPath = join(root, "q-tool-only.jsonl");
    writeFileSync(
      toolOnlyPath,
      `${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "tool_use", name: "read" }] } })}\n`,
    );
    const toolOnly = await run(toolOnlyPath);
    check(
      "(q3) a session with assistant entries and no text is refused as mid-flight, naming the session",
      toolOnly.code === 1 &&
        toolOnly.stderr.includes(`${toolOnlyPath}: no assistant TEXT yet`),
      `exit=${toolOnly.code} stderr=${toolOnly.stderr.trim().slice(0, 110)}`,
    );

    const wellFormed = await run(makeSession("q-well-formed.jsonl", block({ source_revision: settled })));
    check(
      "(q4) a well-formed close is unchanged: it passes and refuses nothing",
      wellFormed.code === 0 && /RESULT: PASS/.test(wellFormed.stdout) && wellFormed.stderr.trim() === "",
      `exit=${wellFormed.code} stderr=${wellFormed.stderr.trim().slice(0, 80)}`,
    );
  }
}
