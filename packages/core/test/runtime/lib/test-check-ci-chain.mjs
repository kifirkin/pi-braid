/**
 * test-check-ci-chain.mjs — the quality gate is one chain, and an advisory
 * exemption has to be one in every command it runs.
 *
 * The check reads the workflow and the manifest of the repo root it sits in,
 * so each case runs a copy of the script against a throwaway root it owns:
 * a minimal `ci.yml`, a minimal `package.json`, and nothing else.
 *
 * Cases:
 *   1. the chain is the only run command and the advisory body is a single
 *      command carrying `--no-exit-code` -> exit 0
 *   2. a `check:*` script declared in the manifest but missing from the chain
 *      -> exit 1 (a check outside the chain can never fail the gate)
 *   3. the workflow re-lists a check next to the chain -> exit 1
 *   4. two chain invocations -> exit 1
 *   5. a block-scalar `run:` is reported rather than guessed at -> exit 1
 *   6. the advisory body loses `--no-exit-code` -> exit 1
 *   7. the flag sits in a fallback segment (`knip … || echo --no-exit-code`):
 *      the check keeps its own exit code -> exit 1
 *   8. the flag sits in a shell comment -> exit 1
 *   9. the flag sits in an earlier segment of the body -> exit 1
 *  10. a multi-command body with the flag on every segment -> exit 0
 *  11. a quoted flag on the check segment still counts (the shell passes the
 *      same argument) -> exit 0
 *  12. a flag embedded in a longer quoted argument (`"json --no-exit-code"`,
 *      `" --no-exit-code"`) is not the flag -> exit 1
 *  13. a flag on an earlier line of a newline body does not speak for the
 *      check on the last line -> exit 1
 *  14. the other command boundaries (a newline, a pipe stage, a background `&`
 *      segment) are held fail-closed -> exit 1
 *  15. a `--no-exit-code=1` suffix, an env-assignment spelling and a subshell
 *      echo are not the flag -> exit 1
 *  16. inside double quotes only `$`, a backtick, `"`, `\` and a newline are
 *      escaped, so a backslash before an ordinary character stays in the
 *      argument (`"\-\-no-exit-code"` is not the flag) -> exit 1, while a
 *      backslash-newline is a line continuation -> exit 0
 *  17. a body the shell cannot parse is refused rather than exempted: an open
 *      quote, a leading boundary operator and a dangling `&&`, `||` or `|`
 *      -> exit 1, while a body ending on `;` or `&` (a command) stays clean
 *  18. an opening group the body never closes and a body left dangling by a
 *      trailing newline are refused too (`{ knip …`, `(knip …`, `knip … &&\n`)
 *      -> exit 1, while brace expansion, an expansion, an argument `}` and a
 *      line continued after `&&` stay clean -> exit 0
 *  19. outside quotes a backslash quotes the next character: `\(` and `\( x`
 *      are word characters, not a group token (`knip … \(`, `\( knip …`,
 *      `a\(b`, `\( \(` stay clean -> exit 0), an escaped `;` or `&` is not a
 *      boundary either (`knip … \; echo fails` stays one command -> exit 0),
 *      while the second `&` of `\&&` is a real boundary -> exit 1
 *  20. a `#` begins a comment at a word start: after `;`, `&` and a `(` it runs
 *      to the end of its line (`knip …;#( oops`, `knip … &#( oops` -> exit 0),
 *      while `&&#( oops` and `|#( oops` are refused as dangling boundaries,
 *      `(#( oops` as an open group, and a `#` inside a word (`{#(`, `x=#(`,
 *      `\;#(`) or after `)` stays in the word -> exit 1
 *  21. the one ripgrep provisioning step is sanctioned beside the chain, while
 *      a near miss (a second apt package) and an unsanctioned neighbour
 *      (`curl … | sh`, a re-listed `coverage:upload` step) are still reported
 *      -> exit 0 for the step, exit 1 for the rest
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "../../..");
const SCRIPT = join(ROOT, "scripts", "check-ci-chain.mjs");

const CHAIN = "npm run check:docs && npm run check:write-scope && npm run check:ci-chain";

/** A manifest whose chain runs every declared `check:*` script. */
function manifest(chain, deadcode = "knip --reporter json --no-exit-code") {
  return {
    name: "fake-root",
    scripts: {
      "ci:check": chain,
      "check:docs": "node packages/core/scripts/check-doc-status.mjs",
      "check:write-scope": "node packages/core/scripts/check-write-scope.mjs",
      "check:ci-chain": "node packages/core/scripts/check-ci-chain.mjs",
      "check:deadcode": deadcode,
    },
  };
}

/** A workflow with one single-line `run:` per step, in order. */
function workflow(runs) {
  const steps = runs
    .map((command, i) => `      - name: step ${i}\n        run: ${command}\n`)
    .join("");
  return (
    "name: CI\non:\n  push:\n    branches: [main]\njobs:\n  quality:\n" +
    "    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n" +
    steps
  );
}

/** Build a throwaway root, run the check, remove the root. */
function runCase({ ciYml, manifest: pkg, coordinator, extras, testShard }) {
  const tree = mkdtempSync(join(tmpdir(), "cichain-"));
  try {
    const scriptsDir = join(tree, "packages/core/scripts");
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(join(tree, ".github/workflows"), { recursive: true });
    copyFileSync(SCRIPT, join(scriptsDir, "check-ci-chain.mjs"));
    if (coordinator !== undefined || extras !== undefined) {
      mkdirSync(join(tree, "scripts"), { recursive: true });
      const listed = coordinator ?? [];
      const extraList = extras ?? [];
      writeFileSync(
        join(tree, "scripts", "run-ci-gates.mjs"),
        `if (process.argv.includes("--list-extras")) {\n` +
          `  for (const line of ${JSON.stringify(extraList)}) console.log(line);\n` +
          `} else {\n` +
          `  for (const line of ${JSON.stringify(listed)}) console.log(line);\n` +
          `}\n`,
      );
    }
    if (testShard) {
      mkdirSync(join(tree, "scripts"), { recursive: true });
      writeFileSync(join(tree, "scripts", "run-ci-test-shard.mjs"), "// stub\n");
    }
    writeFileSync(join(tree, ".github/workflows/ci.yml"), ciYml);
    writeFileSync(join(tree, "package.json"), JSON.stringify(pkg, null, 2));
    const r = spawnSync("node", [join(scriptsDir, "check-ci-chain.mjs")], {
      cwd: tree,
      encoding: "utf8",
    });
    return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
}

test("the chain alone, with an advisory body that cannot fail, is clean", () => {
  const { status, out } = runCase({
    ciYml: workflow(["npm ci", "npm run ci:check"]),
    manifest: manifest(CHAIN),
  });
  assert.equal(status, 0, out);
  assert.match(out, /check-ci-chain: clean/);
});

test("a declared check the chain never runs is reported", () => {
  const { status, out } = runCase({
    ciYml: workflow(["npm ci", "npm run ci:check"]),
    manifest: manifest("npm run check:docs && npm run check:ci-chain"),
  });
  assert.equal(status, 1, out);
  assert.match(out, /check:write-scope: declared in package\.json but never run by ci:check/);
});

test("the workflow re-listing a check next to the chain is reported", () => {
  const { status, out } = runCase({
    ciYml: workflow(["npm ci", "npm run ci:check", "npm run check:write-scope"]),
    manifest: manifest(CHAIN),
  });
  assert.equal(status, 1, out);
  assert.match(out, /runs outside the chain/);
});

test("two chain invocations and a block scalar are both reported", () => {
  const twice = runCase({
    ciYml: workflow(["npm ci", "npm run ci:check", "npm run ci:check"]),
    manifest: manifest(CHAIN),
  });
  assert.equal(twice.status, 1, twice.out);
  assert.match(twice.out, /expected exactly one "npm run ci:check" invocation, found 2/);

  const block = runCase({
    ciYml:
      "name: CI\njobs:\n  quality:\n    steps:\n      - name: gates\n        run: |\n          npm run ci:check\n",
    manifest: manifest(CHAIN),
  });
  assert.equal(block.status, 1, block.out);
  assert.match(block.out, /block-scalar "run:" is not inspected/);
});

test("an advisory body without the flag is reported", () => {
  const { status, out } = runCase({
    ciYml: workflow(["npm ci", "npm run ci:check"]),
    manifest: manifest(CHAIN, "knip --reporter json"),
  });
  assert.equal(status, 1, out);
  assert.match(out, /check:deadcode: exempted as advisory/);
});

test("a flag in a fallback segment does not make the check advisory", () => {
  const { status, out } = runCase({
    ciYml: workflow(["npm ci", "npm run ci:check"]),
    manifest: manifest(CHAIN, "knip --reporter json || echo --no-exit-code"),
  });
  assert.equal(status, 1, out);
  assert.match(out, /"knip --reporter json" does not pass --no-exit-code/);
});

test("a flag in a shell comment or in an earlier segment is reported", () => {
  const comment = runCase({
    ciYml: workflow(["npm ci", "npm run ci:check"]),
    manifest: manifest(CHAIN, "knip --reporter json # --no-exit-code"),
  });
  assert.equal(comment.status, 1, comment.out);
  assert.match(comment.out, /does not pass --no-exit-code/);

  const earlier = runCase({
    ciYml: workflow(["npm ci", "npm run ci:check"]),
    manifest: manifest(CHAIN, "echo --no-exit-code && knip --reporter json"),
  });
  assert.equal(earlier.status, 1, earlier.out);
  assert.match(earlier.out, /"knip --reporter json" does not pass --no-exit-code/);
});

test("a flag on every segment, quoted or not, keeps the body advisory", () => {
  const everySegment = runCase({
    ciYml: workflow(["npm ci", "npm run ci:check"]),
    manifest: manifest(CHAIN, "npx knip --no-exit-code && echo --no-exit-code"),
  });
  assert.equal(everySegment.status, 0, everySegment.out);

  const quoted = runCase({
    ciYml: workflow(["npm ci", "npm run ci:check"]),
    manifest: manifest(CHAIN, 'knip --reporter json "--no-exit-code"'),
  });
  assert.equal(quoted.status, 0, quoted.out);
  assert.match(quoted.out, /check-ci-chain: clean/);
});

test("a flag embedded in a longer quoted argument is not the flag", () => {
  for (const body of [
    'knip --reporter "json --no-exit-code"',
    "knip --reporter 'json --no-exit-code'",
    'knip --reporter json " --no-exit-code"',
  ]) {
    const { status, out } = runCase({
      ciYml: workflow(["npm ci", "npm run ci:check"]),
      manifest: manifest(CHAIN, body),
    });
    assert.equal(status, 1, `${body}: ${out}`);
    assert.match(out, /does not pass --no-exit-code/);
  }
});

test("a flag on an earlier command does not speak for the check on the last", () => {
  const newline = runCase({
    ciYml: workflow(["npm ci", "npm run ci:check"]),
    manifest: manifest(CHAIN, "echo --no-exit-code\nknip --reporter json"),
  });
  assert.equal(newline.status, 1, newline.out);
  assert.match(newline.out, /"knip --reporter json" does not pass --no-exit-code/);

  // A newline, a pipe and a background `&` are command boundaries too: a
  // segment whose failure cannot, alone, reach the exit code still has to
  // carry the flag (fail-closed).
  for (const body of [
    "knip --reporter json\necho --no-exit-code",
    "knip --reporter json | tee --no-exit-code",
    "echo --no-exit-code & knip --reporter json",
  ]) {
    const { status, out } = runCase({
      ciYml: workflow(["npm ci", "npm run ci:check"]),
      manifest: manifest(CHAIN, body),
    });
    assert.equal(status, 1, `${body}: ${out}`);
    assert.match(out, /does not pass --no-exit-code/);
  }
});

test("a flag suffix, an env assignment or a subshell echo is not the flag", () => {
  for (const body of [
    "knip --reporter json --no-exit-code=1",
    "KNIP=--no-exit-code knip --reporter json",
    "(echo --no-exit-code) && knip --reporter json",
  ]) {
    const { status, out } = runCase({
      ciYml: workflow(["npm ci", "npm run ci:check"]),
      manifest: manifest(CHAIN, body),
    });
    assert.equal(status, 1, `${body}: ${out}`);
    assert.match(out, /does not pass --no-exit-code/);
  }
});

test("a backslash inside double quotes escapes only what the shell escapes", () => {
  // Inside double quotes only `$`, a backtick, `"`, `\` and a newline are
  // escaped (POSIX 2.2.3), which is what the shells do. Each row spells the
  // flag through one escape: only the newline is removed without leaving a
  // character behind, so only that row hands the command the flag.
  for (const body of [
    'knip --reporter json "\\-\\-no-exit-code"', // an ordinary character
    'knip --reporter json "--no-exit-\\$code"',
    'knip --reporter json "--no-exit-\\`code"',
    'knip --reporter json "--no-exit-\\"code"',
    'knip --reporter json "--no-exit-\\\\code"',
    "knip --reporter json \\-\\-no-exit-code", // the unquoted twin
    'knip --reporter json "--no-exit-\ncode"', // a raw newline stays
  ]) {
    const { status, out } = runCase({
      ciYml: workflow(["npm ci", "npm run ci:check"]),
      manifest: manifest(CHAIN, body),
    });
    assert.equal(status, 1, `${JSON.stringify(body)}: ${out}`);
    assert.match(out, /does not pass --no-exit-code/);
  }

  // A backslash before a newline is removed with it (a line continuation):
  // the shells hand the command `--no-exit-code`, so the body stays advisory.
  const continuation = runCase({
    ciYml: workflow(["npm ci", "npm run ci:check"]),
    manifest: manifest(CHAIN, 'knip --reporter json "--no-exit-\\\ncode"'),
  });
  assert.equal(continuation.status, 0, continuation.out);
  assert.match(continuation.out, /check-ci-chain: clean/);
});

test("a body the shell cannot parse is refused, not exempted", () => {
  // `sh -c` ends in a syntax error for each of these, so no command carries
  // the flag: an exemption over no command verifies nothing.
  for (const body of [
    'knip --reporter json --no-exit-code "oops',
    "knip --reporter json --no-exit-code &&",
    "knip --reporter json --no-exit-code ||",
    "knip --reporter json --no-exit-code |",
    "&& knip --reporter json --no-exit-code",
    "; knip --reporter json --no-exit-code",
  ]) {
    const { status, out } = runCase({
      ciYml: workflow(["npm ci", "npm run ci:check"]),
      manifest: manifest(CHAIN, body),
    });
    assert.equal(status, 1, `${JSON.stringify(body)}: ${out}`);
    assert.match(out, /is not a command `sh -c` can run/);
  }

  // A body that ends on `;` or `&`, or on a newline, is a command: it stays
  // clean as long as every segment carries the flag.
  for (const body of [
    "knip --reporter json --no-exit-code;",
    "knip --reporter json --no-exit-code &",
    "knip --reporter json --no-exit-code\n",
  ]) {
    const { status, out } = runCase({
      ciYml: workflow(["npm ci", "npm run ci:check"]),
      manifest: manifest(CHAIN, body),
    });
    assert.equal(status, 0, `${JSON.stringify(body)}: ${out}`);
    assert.match(out, /check-ci-chain: clean/);
  }
});

test("an opening group the shell never closes is refused, not exempted", () => {
  // Every shell refuses these: the `{` group or the `(` never closes, so no
  // command in the body runs and the exemption would vouch for nothing.
  for (const [body, reason] of [
    ["{ knip --reporter json --no-exit-code", /a `\{` group is never closed/],
    ["(knip --reporter json --no-exit-code", /a `\(` is never closed/],
    ["echo ({) --no-exit-code", /a `\{` group is never closed/],
    ["knip --reporter json --no-exit-code &&\n", /ends on `&&` with no command after it/],
    ["knip --reporter json --no-exit-code |\n", /ends on `\|` with no command after it/],
  ]) {
    const { status, out } = runCase({
      ciYml: workflow(["npm ci", "npm run ci:check"]),
      manifest: manifest(CHAIN, body),
    });
    assert.equal(status, 1, `${JSON.stringify(body)}: ${out}`);
    assert.match(out, /is not a command `sh -c` can run/);
    assert.match(out, reason, `${JSON.stringify(body)}: ${out}`);
  }

  // A `{` inside a word is brace expansion, a `(` can close on the same line,
  // a `}` can be an argument and a line can continue after `&&`: these run, so
  // they stay clean.
  for (const body of [
    "knip --reporter json --no-exit-code {a,b}",
    "knip --reporter json --no-exit-code ${VAR}",
    "knip --reporter json --no-exit-code }",
    "( knip --reporter json --no-exit-code )",
    "knip --reporter json --no-exit-code &&\n echo --no-exit-code",
  ]) {
    const { status, out } = runCase({
      ciYml: workflow(["npm ci", "npm run ci:check"]),
      manifest: manifest(CHAIN, body),
    });
    assert.equal(status, 0, `${JSON.stringify(body)}: ${out}`);
    assert.match(out, /check-ci-chain: clean/);
  }

  // A stray close with no open and an empty command between boundaries are not
  // read as errors (a `)` delimits a case pattern and a `}` can be an
  // argument); the header names them as the shapes the balance does not model.
  for (const body of [
    "knip --reporter json --no-exit-code )",
    "knip --reporter json --no-exit-code && ; knip --reporter json --no-exit-code",
  ]) {
    const { status, out } = runCase({
      ciYml: workflow(["npm ci", "npm run ci:check"]),
      manifest: manifest(CHAIN, body),
    });
    assert.equal(status, 0, `${JSON.stringify(body)}: ${out}`);
    assert.match(out, /check-ci-chain: clean/);
  }
});

test("an escaped group token is a word character, not an open group", () => {
  // Outside quotes a backslash quotes the next character (POSIX 2.2.1), so
  // `\(` is the argument `(` — not a group token — and every one of these
  // bodies parses in all four shells (`sh`, `bash`, `zsh`, `dash`).
  for (const body of [
    "knip --reporter json --no-exit-code \\(",
    "\\( knip --reporter json --no-exit-code",
    "knip --reporter json --no-exit-code a\\(b",
    "knip --reporter json --no-exit-code \\( \\(",
    "knip --reporter json --no-exit-code \\( x",
    "knip --reporter json --no-exit-code \\)",
    "knip --reporter json --no-exit-code \\{",
    "knip --reporter json --no-exit-code \\( x \\)",
  ]) {
    const { status, out } = runCase({
      ciYml: workflow(["npm ci", "npm run ci:check"]),
      manifest: manifest(CHAIN, body),
    });
    assert.equal(status, 0, `${JSON.stringify(body)}: ${out}`);
    assert.match(out, /check-ci-chain: clean/);
  }

  // An escaped boundary is a word character too: `\;` and `\&` leave one
  // command, which the shells run with the flag. The second `&` of `\&&` is a
  // real background operator, so the segment after it has to carry the flag.
  for (const body of [
    "knip --reporter json --no-exit-code \\; echo fails",
    "knip --reporter json --no-exit-code \\& echo fails",
  ]) {
    const { status, out } = runCase({
      ciYml: workflow(["npm ci", "npm run ci:check"]),
      manifest: manifest(CHAIN, body),
    });
    assert.equal(status, 0, `${JSON.stringify(body)}: ${out}`);
  }
  const background = runCase({
    ciYml: workflow(["npm ci", "npm run ci:check"]),
    manifest: manifest(CHAIN, "knip --reporter json --no-exit-code \\&& echo fails"),
  });
  assert.equal(background.status, 1, background.out);
  assert.match(background.out, /"echo fails" does not pass --no-exit-code/);
});

test("a `#` begins a comment at a word start", () => {
  // The shells drop a `#` that begins a word and run what is left; the gate
  // reads the same word starts (start of body, whitespace, `;`, `&`, `|`, `(`)
  // and refuses what `sh`, `bash` and `dash` refuse.
  for (const body of [
    "knip --reporter json --no-exit-code;#( oops",
    "knip --reporter json --no-exit-code &#( oops",
    "knip --reporter json --no-exit-code;#( oops ; knip --reporter json --no-exit-code",
    "knip --reporter json --no-exit-code &#( oops ; knip --reporter json --no-exit-code",
    "knip --reporter json --no-exit-code ;# oops",
  ]) {
    const { status, out } = runCase({
      ciYml: workflow(["npm ci", "npm run ci:check"]),
      manifest: manifest(CHAIN, body),
    });
    assert.equal(status, 0, `${JSON.stringify(body)}: ${out}`);
    assert.match(out, /check-ci-chain: clean/);
  }

  // A comment after a completing operator leaves the operator dangling, which
  // is the refusal the shells give too: `sh`, `bash` and `dash` end on
  // "unexpected end of file" for `knip … &&#( oops` (zsh accepts a body that
  // ends on `&&` — the operator divergence, not a comment one).
  for (const [body, reason] of [
    ["knip --reporter json --no-exit-code &&#( oops", /ends on `&&` with no command after it/],
    ["knip --reporter json --no-exit-code ||#( oops", /ends on `\|\|` with no command after it/],
    ["knip --reporter json --no-exit-code |#( oops", /ends on `\|` with no command after it/],
    ["knip --reporter json --no-exit-code (#( oops", /a `\(` is never closed/],
  ]) {
    const { status, out } = runCase({
      ciYml: workflow(["npm ci", "npm run ci:check"]),
      manifest: manifest(CHAIN, body),
    });
    assert.equal(status, 1, `${JSON.stringify(body)}: ${out}`);
    assert.match(out, /is not a command `sh -c` can run/, `${JSON.stringify(body)}: ${out}`);
    assert.match(out, reason, `${JSON.stringify(body)}: ${out}`);
  }

  // Where a `#` sits inside a word it stays there: `sh`, `bash` and `dash` read
  // `{#(`, `}#(`, `x=#(` and an escaped `\;#(` as one word, and the gate reads
  // them the same way, so the `(` is still an unclosed group (zsh reads `{#` as
  // a comment, one of its divergences). The shells' two remaining word
  // starts — after `)` and after a redirection operator — are deliberately not
  // followed (the shape they leave behind is not modelled), so the body is
  // refused as the shells refuse it.
  for (const body of [
    "knip --reporter json --no-exit-code {#( oops",
    "knip --reporter json --no-exit-code }#( oops",
    "knip --reporter json --no-exit-code x=#( oops",
    "knip --reporter json --no-exit-code \\;#( oops",
    "knip --reporter json --no-exit-code )#( oops",
    "knip --reporter json --no-exit-code <#( oops",
    "knip --reporter json --no-exit-code >#( oops",
  ]) {
    const { status, out } = runCase({
      ciYml: workflow(["npm ci", "npm run ci:check"]),
      manifest: manifest(CHAIN, body),
    });
    assert.equal(status, 1, `${JSON.stringify(body)}: ${out}`);
    assert.match(out, /a `\(` is never closed/, `${JSON.stringify(body)}: ${out}`);
  }
});

test("the ripgrep provisioning step is sanctioned, its neighbours are not", () => {
  const provisioned = runCase({
    ciYml: workflow(["npm ci", "sudo apt-get install -y ripgrep", "npm run ci:check"]),
    manifest: manifest(CHAIN),
  });
  assert.equal(provisioned.status, 0, provisioned.out);
  assert.match(provisioned.out, /check-ci-chain: clean/);

  // The sanction is that one command, not an "apt install" shape: a second
  // package is a different command and has to be a deliberate edit.
  const nearMiss = runCase({
    ciYml: workflow(["npm ci", "sudo apt-get install -y ripgrep jq", "npm run ci:check"]),
    manifest: manifest(CHAIN),
  });
  assert.equal(nearMiss.status, 1, nearMiss.out);
  assert.match(nearMiss.out, /runs outside the chain/);

  // A neighbour that installs from the network or re-lists work fails too.
  for (const neighbour of [
    "curl -fsSL https://example.test/install.sh | sh",
    "npm run coverage:upload",
  ]) {
    const { status, out } = runCase({
      ciYml: workflow([
        "npm ci",
        "sudo apt-get install -y ripgrep",
        neighbour,
        "npm run ci:check",
      ]),
      manifest: manifest(CHAIN),
    });
    assert.equal(status, 1, `${neighbour}: ${out}`);
    assert.match(out, /runs outside the chain/, `${neighbour}: ${out}`);
  }
});

test("a chain segment delegating to the gate coordinator covers the checks it lists", () => {
  const delegated = manifest("npm run check:docs && node scripts/run-ci-gates.mjs");
  const clean = runCase({
    ciYml: workflow(["npm ci", "npm run ci:check"]),
    manifest: delegated,
    coordinator: ["check:write-scope"],
  });
  assert.equal(clean.status, 0, clean.out);
  assert.match(clean.out, /check-ci-chain: clean/);

  const missing = runCase({
    ciYml: workflow(["npm ci", "npm run ci:check"]),
    manifest: delegated,
    coordinator: [],
  });
  assert.equal(missing.status, 1, missing.out);
  assert.match(missing.out, /check:write-scope: declared in package\.json but never run by ci:check/);

  const bogus = runCase({
    ciYml: workflow(["npm ci", "npm run ci:check"]),
    manifest: delegated,
    coordinator: ["check:write-scope", "not-a-check"],
  });
  assert.equal(bogus.status, 1, bogus.out);
  assert.match(bogus.out, /not a check:\* script/);

  const undeclared = runCase({
    ciYml: workflow(["npm ci", "npm run ci:check"]),
    manifest: delegated,
    coordinator: ["check:write-scope", "check:ghost"],
  });
  assert.equal(undeclared.status, 1, undeclared.out);
  assert.match(undeclared.out, /check:ghost: delegated to node scripts\/run-ci-gates\.mjs/);
});


/** The aggregate guard command the split workflow must carry. */
const GUARD =
  "node -e \"const r=JSON.parse(process.env.NEEDS_JSON); const bad=Object.entries(r).filter(([,v])=>v.result!=='success'); if(bad.length){console.error('required jobs failed',bad.map(([k,v])=>k+'='+v.result).join(', ')); process.exit(1)}\"";
const SPLIT_STATIC =
  "npm run build:clean && npm run check:docs && npm run check:ci-chain && node scripts/run-ci-gates.mjs --skip-extra && npm run check:provenance";

/** A manifest carrying the split CI legs. */
function splitManifest({ ciStatic = SPLIT_STATIC, ciTest = "node scripts/run-ci-test-shard.mjs" } = {}) {
  const pkg = manifest(CHAIN);
  pkg.scripts["ci:static"] = ciStatic;
  pkg.scripts["ci:test"] = ciTest;
  return pkg;
}

/** A parallel workflow with one single-line run per step. */
function splitWorkflow({
  mergeGroup = true,
  staticCommand = "npm run ci:static",
  extras = ["lint", "format:check", "typecheck"],
  build = true,
  matrix = "[1, 2, 3, 4, 5, 6]",
  shardCommand = "npm run ci:test -- ${{ matrix.shard }}/6",
  guard = true,
  aggregate = true,
} = {}) {
  const job = (name, runs) =>
    `  ${name}:\n    runs-on: ubuntu-latest\n    steps:\n` +
    runs
      .map((command, i) => `      - name: step ${i}\n        run: ${command}\n`)
      .join("");
  let out = "name: CI\non:\n  push:\n    branches: [main]\n  pull_request:\n    branches: [main]\n";
  if (mergeGroup) out += "  merge_group:\n";
  out += "jobs:\n";
  out += job("static-checks", ["npm ci", "sudo apt-get install -y ripgrep", staticCommand]);
  for (const extra of extras) out += job(extra, ["npm ci", `npm run ${extra}`]);
  const testRuns = ["npm ci", ...(build ? ["npm run build:clean"] : []), shardCommand];
  out +=
    "  tests:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        shard: " +
    matrix +
    "\n    steps:\n" +
    testRuns
      .map((command, i) => `      - name: step ${i}\n        run: ${command}\n`)
      .join("");
  if (aggregate) {
    out += job("quality-gates", guard ? [GUARD] : []);
  }
  return out;
}

test("a split workflow covering every chain leg once is clean", () => {
  const { status, out } = runCase({
    ciYml: splitWorkflow(),
    manifest: splitManifest(),
    coordinator: [],
    extras: ["lint", "format:check", "typecheck"],
    testShard: true,
  });
  assert.equal(status, 0, out);
  assert.match(out, /check-ci-chain: clean/);
});

test("a split workflow dropping a static leg is reported", () => {
  const missing = runCase({
    ciYml: splitWorkflow(),
    manifest: splitManifest({
      ciStatic:
        "npm run build:clean && npm run check:docs && npm run check:ci-chain && node scripts/run-ci-gates.mjs --skip-extra",
    }),
    coordinator: [],
    extras: ["lint", "format:check", "typecheck"],
    testShard: true,
  });
  assert.equal(missing.status, 1, missing.out);
  assert.match(missing.out, /"ci:static" no longer runs "npm run check:provenance"/);
});

test("a split workflow missing or duplicating an extra gate job is reported", () => {
  const missing = runCase({
    ciYml: splitWorkflow({ extras: ["lint", "format:check"] }),
    manifest: splitManifest(),
    coordinator: [],
    extras: ["lint", "format:check", "typecheck"],
    testShard: true,
  });
  assert.equal(missing.status, 1, missing.out);
  assert.match(missing.out, /expected exactly one "npm run typecheck" job/);

  const duplicated = runCase({
    ciYml: splitWorkflow({ extras: ["lint", "lint", "format:check", "typecheck"] }),
    manifest: splitManifest(),
    coordinator: [],
    extras: ["lint", "format:check", "typecheck"],
    testShard: true,
  });
  assert.equal(duplicated.status, 1, duplicated.out);
  assert.match(duplicated.out, /expected exactly one "npm run lint" job/);

  const fullStatic = runCase({
    ciYml: splitWorkflow({ extras: ["lint", "format:check", "typecheck"] }),
    manifest: splitManifest({
      ciStatic:
        "npm run build:clean && npm run check:docs && npm run check:ci-chain && node scripts/run-ci-gates.mjs && npm run check:provenance",
    }),
    coordinator: [],
    extras: ["lint", "format:check", "typecheck"],
    testShard: true,
  });
  assert.equal(fullStatic.status, 1, fullStatic.out);
  assert.match(fullStatic.out, /runs beside a ci:static that already runs it/);
});

test("a split workflow must cover every shard in its matrix", () => {
  const wrongMatrix = runCase({
    ciYml: splitWorkflow({ matrix: "[1, 2, 3, 4, 5]" }),
    manifest: splitManifest(),
    coordinator: [],
    extras: ["lint", "format:check", "typecheck"],
    testShard: true,
  });
  assert.equal(wrongMatrix.status, 1, wrongMatrix.out);
  assert.match(wrongMatrix.out, /matrix shard list must be \[1, 2, 3, 4, 5, 6\]/);

  const noTests = runCase({
    ciYml: splitWorkflow({ shardCommand: "npm run ci:test -- 1/6" }),
    manifest: splitManifest(),
    coordinator: [],
    extras: ["lint", "format:check", "typecheck"],
    testShard: true,
  });
  assert.equal(noTests.status, 1, noTests.out);
  assert.match(noTests.out, /literal shard invocations must cover \[1, 2, 3, 4, 5, 6\] exactly once/);
});

test("a split workflow needs merge_group and the aggregate quality-gates job", () => {
  const noMerge = runCase({
    ciYml: splitWorkflow({ mergeGroup: false }),
    manifest: splitManifest(),
    coordinator: [],
    extras: ["lint", "format:check", "typecheck"],
    testShard: true,
  });
  assert.equal(noMerge.status, 1, noMerge.out);
  assert.match(noMerge.out, /missing merge_group trigger/);

  const noAggregate = runCase({
    ciYml: splitWorkflow({ aggregate: false }),
    manifest: splitManifest(),
    coordinator: [],
    extras: ["lint", "format:check", "typecheck"],
    testShard: true,
  });
  assert.equal(noAggregate.status, 1, noAggregate.out);
  assert.match(noAggregate.out, /missing aggregate quality-gates job/);

  const noGuard = runCase({
    ciYml: splitWorkflow({ guard: false }),
    manifest: splitManifest(),
    coordinator: [],
    extras: ["lint", "format:check", "typecheck"],
    testShard: true,
  });
  assert.equal(noGuard.status, 1, noGuard.out);
  assert.match(noGuard.out, /exactly one aggregate quality-gates guard command, found 0/);
});

test("a split workflow command outside the contract is reported", () => {
  const { status, out } = runCase({
    ciYml: splitWorkflow({ staticCommand: "npm run check:docs" }),
    manifest: splitManifest(),
    coordinator: [],
    extras: ["lint", "format:check", "typecheck"],
    testShard: true,
  });
  assert.equal(status, 1, out);
  assert.match(out, /runs outside the split ci:check contract/);
  assert.match(out, /expected exactly one "npm run ci:static" invocation, found 0/);
});
