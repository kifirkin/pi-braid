#!/usr/bin/env node
/**
 * check-ci-chain.mjs — the quality gate is one chain.
 *
 * The local gate is the root `ci:check` script. The CI quality workflow
 * (`.github/workflows/ci.yml`) must run that same chain and must not re-list
 * individual checks: a check present in one chain only can never fail the
 * other, which is exactly how the two chains drifted (nine checks ran locally
 * but never in CI, one ran in CI but never locally).
 *
 * This gate reads `.github/workflows/ci.yml`, extracts each `run:` command,
 * and fails when:
 *   - no run command invokes `npm run ci:check`, or
 *   - a run command does anything else except install (`npm ci ...` and the
 *     single ripgrep provisioning step below), or
 *   - a `check:*` script declared in the root manifest never appears in the
 *     chain (a check outside `ci:check` can never fail the gate, which is how
 *     `npm run check:write-scope` was dropped from the chain once with both
 *     this gate and check-suite-coverage still clean).
 *
 * Install steps and setup actions are the only sanctioned extra work; every
 * other check belongs in `ci:check`. Other workflow files are not the quality
 * gate and are not inspected. The only scripts allowed outside the chain are
 * the advisory reporters in ADVISORY below, each verified to be unable to
 * fail: `--no-exit-code` must be an argument of its own in every command of
 * the script body. Commands are the segments between the shell's command
 * boundaries (`&&`, `||`, `;`, a newline, `&` or `|`), with shell comments
 * dropped, and each segment is split into shell-style arguments, so a quoted
 * run is one argument: `"--no-exit-code"` counts (the shell hands the command
 * the same argument), while `"json --no-exit-code"` and `" --no-exit-code"`
 * do not. A comment is a `#` that begins a word — at the start of the body,
 * after whitespace, or after one of the metacharacters `;`, `&`, `|` and `(`
 * — and runs to the end of its line; a `#` after `{`, `}`, `=`, a word
 * character or a backslash-escaped character stays in the word in `sh`, `bash`
 * and `dash` (zsh reads `{#` as a comment — a divergence the gate does not
 * follow). The shells
 * also begin a comment after `)` and after a redirection operator; the gate
 * leaves those in the word, because what such a comment leaves behind (a
 * stray `)` or a redirection with no target) is not modelled, and reading it
 * as a comment could accept a body the shells refuse. The argument model
 * follows the shells inside double quotes: only `$`, a backtick, `"`, `\` and
 * a newline are escaped there, so a backslash before any other character
 * stays literal and `"\-\-no-exit-code"` is the argument `\-\-no-exit-code`,
 * not the flag. Outside quotes a backslash quotes the next character, so
 * `\(`, `\{`, `\;` and `\&` are word characters — never a group token or a
 * boundary — and `knip … \(` is the one command the shells run. A body the
 * shell cannot parse is refused rather than read — an open quote, a leading
 * boundary operator, a
 * body ending on `&&`, `||` or `|` (a trailing newline does not complete one),
 * and an opening `(` or `{` group token that is never closed are `sh -c`
 * syntax errors — because no command runs, and an exemption over no command
 * verifies nothing. The remaining unparsed shapes stay accepted and are read
 * as what they lexically are: a stray `)` or `}` with no open (a `)` delimits
 * a case pattern and a `}` can be an argument), a `(` that is not in a
 * command position (`knip … ( ; echo --no-exit-code )`, a syntax error in
 * every shell, read as segments with the `(` and `)` left where they stand),
 * the `((…))` arithmetic spelling (`knip … ((1+1))`: a syntax error in sh,
 * bash and dash, arithmetic to zsh, and balanced in every shell), a `case`
 * region (`case x in x) knip …`: the pattern's `)` reads as a stray close and
 * the missing `esac` is not a token the splitter knows), an empty command
 * between boundaries (`knip … && ; knip …`, and `;;` read as two boundaries
 * with nothing between them), an unclosed `${…}` expansion, and a
 * heredoc's body, which is read as commands rather than as its own text.
 * Splitting
 * at every boundary is deliberately stricter than the shell's exit-code flow:
 * a segment whose failure cannot, on its own, reach
 * the chain's exit code (an earlier line of a newline-separated body, an
 * earlier stage of a pipeline) still has to carry the flag. A test over the
 * whole body would accept `knip … || echo --no-exit-code` (the flag is
 * echoed; knip keeps its exit code) and `knip … # --no-exit-code` (the flag
 * is prose). The rule verifies that the flag is passed, not that every
 * command obeys it: an advisory entry has to own that claim in its reason.
 *
 * Usage: node packages/core/scripts/check-ci-chain.mjs
 * Exit code: 0 = one chain, 1 = drift
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..", "..", "..");
const workflow = join(root, ".github", "workflows", "ci.yml");
const manifestPath = join(root, "package.json");

const CHAIN = "npm run ci:check";

/**
 * Inside double quotes, a backslash escapes only these characters (POSIX
 * 2.2.3); before any other character it stays literal.
 */
const DQ_ESCAPABLE = new Set(["$", "`", '"', "\\", "\n"]);

/** The boundary operators a command must follow. */
const DANGLING_BOUNDARY = new Set(["&&", "||", "|"]);

/**
 * A `{` or `}` is a grouping token only as a word of its own at a command
 * position (`{ cmd; }`, `f() { cmd; }`); inside a word it is brace expansion
 * (`x={a,b}`) or an expansion (`${VAR}`), which the shells run. A newline
 * starts a command, a space does not, so `echo hi {` is one word while
 * `echo hi\n{` opens a group.
 */
function isGroupBrace(body, i) {
  const after = body[i + 1];
  if (after !== undefined && !/[\s;&|(){}]/.test(after)) return false;
  let k = i - 1;
  while (k >= 0 && (body[k] === " " || body[k] === "\t")) k--;
  if (k < 0) return true;
  return body[k] === "\n" || /[;&|(){}]/.test(body[k]);
}

/**
 * `check:*` scripts deliberately outside the chain. Each must be advisory by
 * construction: every command in the script body is verified to pass
 * `--no-exit-code` as an argument of its own, so an entry cannot silently
 * exempt a check that can actually fail.
 */
const ADVISORY = new Map([
  [
    "check:deadcode",
    "knip --reporter json --no-exit-code: reports dead code, never fails",
  ],
]);

/**
 * Drop shell comments: a `#` that begins a word runs to the end of its line.
 * A word begins at the start of the body, after whitespace or after one of the
 * metacharacters `;`, `&`, `|` and `(`; a `#` after `{`, `}`, `=`, a word
 * character or a backslash-escaped character is part of the word, and the
 * shells' two remaining word starts — after `)` and after a redirection
 * operator — stay in the word too, because the shape they leave behind is not
 * modelled (see the header).
 */
function stripComments(body) {
  let out = "";
  let quote = null;
  let wordStart = true;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote !== null) {
      out += ch;
      if (ch === "\\" && quote === '"') {
        out += body[i + 1] ?? "";
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      wordStart = false;
      out += ch;
      continue;
    }
    if (ch === "\\") {
      // Outside quotes a backslash quotes the next character: the pair is a
      // word, never a comment or an operator.
      out += ch;
      if (i + 1 < body.length) {
        out += body[i + 1];
        i++;
      }
      wordStart = false;
      continue;
    }
    if (ch === "#" && wordStart) {
      const nl = body.indexOf("\n", i);
      if (nl === -1) break;
      i = nl - 1;
      wordStart = true;
      continue;
    }
    out += ch;
    wordStart = /\s/.test(ch) || /[;&|(]/.test(ch);
  }
  return out;
}

/**
 * The commands a script body runs, in order: split on the shell's command
 * boundaries (`&&`, `||`, `;`, a newline, `&` or `|`), quotes respected.
 * Splitting at every boundary keeps the rule fail-closed: a segment whose
 * failure cannot, on its own, reach the script's exit code (an earlier line
 * of a newline-separated body, an earlier stage of a pipeline) still has to
 * carry the flag.
 *
 * The split also reports the ways a body is not a command the shell can run
 * at all, because an exemption cannot be verified against one: a quote left
 * open, a body that starts with a boundary operator, a body whose last
 * boundary operator is `&&`, `||` or `|` with no command after it, and an
 * opening group (`(`, or `{` as a group token) the body never closes. (`;` and
 * `&` may end a body — `knip ... ;` runs — so only the three completing
 * operators are refused.) A backslash outside quotes escapes the next
 * character, so `\(` counts as no group token and `\;` as no boundary.
 */
function scriptSegments(body) {
  const parts = [];
  let current = "";
  let quote = null;
  let lastCommandBoundary = null;
  let parens = 0;
  let braces = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote !== null) {
      current += ch;
      if (ch === "\\" && quote === '"') {
        current += body[i + 1] ?? "";
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "\\") {
      // Outside quotes a backslash quotes the next character, so an escaped
      // `(`, `{`, `&`, `;` or `|` is a word character, not a token.
      current += ch;
      const next = body[i + 1];
      if (next !== undefined) {
        current += next;
        i++;
      }
      continue;
    }
    const pair = body.slice(i, i + 2);
    const boundary =
      pair === "&&" || pair === "||" || ch === ";" || ch === "\n" || ch === "&" || ch === "|";
    if (boundary) {
      parts.push(current);
      // A newline ends a line, not necessarily a command: `knip … &&\n knip …`
      // continues. Only a non-newline boundary can leave the body dangling.
      if (ch !== "\n") lastCommandBoundary = pair === "&&" || pair === "||" ? pair : ch;
      current = "";
      if (pair === "&&" || pair === "||") i++;
      continue;
    }
    // Group balance: an opening `(` or `{` group that the body never closes is
    // a syntax error in every shell. A `)` or `}` with nothing open is not read
    // as an error (a `)` delimits a case pattern, a `}` can be an argument),
    // so only openings count forward and a stray close is left in place.
    if (ch === "(") parens++;
    else if (ch === ")" && parens > 0) parens--;
    else if (ch === "{" && isGroupBrace(body, i)) braces++;
    else if (ch === "}" && braces > 0 && isGroupBrace(body, i)) braces--;
    current += ch;
  }
  parts.push(current);
  const tail = parts[parts.length - 1];
  return {
    segments: parts.map((s) => s.trim()).filter((s) => s !== ""),
    openQuote: quote !== null,
    leading: /^[;&|]+/.exec(body.trimStart())?.[0] ?? null,
    dangling:
      lastCommandBoundary !== null &&
      tail.trim() === "" &&
      DANGLING_BOUNDARY.has(lastCommandBoundary)
        ? lastCommandBoundary
        : null,
    unclosed: parens > 0 ? "(" : braces > 0 ? "{" : null,
  };
}

/**
 * A command's shell-style arguments: whitespace separates them, a quoted run
 * is one argument with its quotes removed, and a run that adjoins quoted and
 * unquoted text stays one argument. `"--no-exit-code"` is the flag itself;
 * `"json --no-exit-code"` is one longer argument, never the flag. Inside
 * double quotes the shell's escape rule applies: only `$`, a backtick, `"`,
 * `\` and a newline are escaped, and a backslash before any other character
 * stays in the argument.
 */
function shellArgs(segment) {
  const args = [];
  let current = "";
  let started = false;
  let quote = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote === '"' && ch === "\\") {
      const next = segment[i + 1];
      if (next !== undefined && DQ_ESCAPABLE.has(next)) {
        if (next !== "\n") current += next;
        i++;
        continue;
      }
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) args.push(current);
      current = "";
      started = false;
      continue;
    }
    current += ch;
    started = true;
  }
  if (started) args.push(current);
  return args;
}

/**
 * The segments of an advisory body that do not pass `--no-exit-code` as an
 * argument of their own. Quoting the flag (`"--no-exit-code"`) still counts:
 * the shell hands the command the same argument either way.
 */
function segmentsWithoutFlag({ segments }) {
  return segments.filter((segment) => !shellArgs(segment).includes("--no-exit-code"));
}

/**
 * The reason `sh -c` cannot run this body at all, or null. An exemption rests
 * on every command in the body carrying the flag; a body a shell refuses to
 * parse runs no command, so the exemption would vouch for nothing.
 */
function shellRefusal({ openQuote, leading, dangling, unclosed }) {
  if (openQuote) return "a quote is left open";
  if (leading !== null) return `it starts with \`${leading}\``;
  if (dangling !== null) return `it ends on \`${dangling}\` with no command after it`;
  if (unclosed === "(") return "a `(` is never closed";
  if (unclosed === "{") return "a `{` group is never closed";
  return null;
}

/**
 * The one provisioning command CI needs beside `npm ci`: the suite's
 * session-recall tests assert the ripgrep backend, which the runner image does
 * not ship. Spelled in full, not matched as an `apt-get install` shape: a new
 * run command outside the chain has to be a deliberate edit to this list, not
 * another argument on a sanctioned one.
 */
const RIPGREP_INSTALL = "sudo apt-get install -y ripgrep";

/** A run command is sanctioned when it is the chain or an install. */
function isSanctioned(command) {
  return command === CHAIN || /^npm ci(\s|$)/.test(command) || command === RIPGREP_INSTALL;
}

/** Single-line `run:` values. Block scalars are reported, never guessed at. */
function runCommands(text) {
  const commands = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^\s*run:\s*(.*)$/);
    if (!match) continue;
    const raw = match[1].trim();
    if (raw === "" || raw === "|" || raw === ">" || raw === "|-" || raw === ">-") {
      commands.push({ line: i + 1, value: null, block: true });
      continue;
    }
    const quoted =
      raw.length >= 2 &&
      (raw[0] === '"' || raw[0] === "'") &&
      raw[raw.length - 1] === raw[0];
    commands.push({ line: i + 1, value: quoted ? raw.slice(1, -1) : raw, block: false });
  }
  return commands;
}

/** Split-CI contract: the workflow runs these legs instead of one ci:check. */
const COORDINATOR_SEGMENT = "node scripts/run-ci-gates.mjs";
const SPLIT_STATIC = "npm run ci:static";
const SPLIT_TEST = "npm run ci:test";
const SPLIT_BUILD = "npm run build:clean";
const AGGREGATE_GUARD =
  "node -e \"const r=JSON.parse(process.env.NEEDS_JSON); const bad=Object.entries(r).filter(([,v])=>v.result!=='success'); if(bad.length){console.error('required jobs failed',bad.map(([k,v])=>k+'='+v.result).join(', ')); process.exit(1)}\"";
const SPLIT_TEST_RE = /^npm run ci:test -- (.+)$/;

/** The extra gates run-ci-gates knows, via its own `--list-extras` answer. */
function extraGates(problems) {
  const script = join(root, "scripts", "run-ci-gates.mjs");
  if (!existsSync(script)) {
    problems.push(`split CI: ${relative(root, script)} does not exist`);
    return null;
  }
  const listed = spawnSync(process.execPath, [script, "--list-extras"], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (listed.status !== 0) {
    problems.push(
      `${relative(root, script)} --list-extras exited ${listed.status ?? listed.signal}: ${(listed.stderr ?? "").trim() || "no output"}`,
    );
    return null;
  }
  return (listed.stdout ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/**
 * Validate the parallel-workflow shape: a static leg that runs every static
 * gate, separate jobs for the extra gates, sharded test jobs, and one aggregate
 * quality-gates job. Each piece is a slice of ci:check, and the gate reads the
 * manifest scripts and workflow commands to prove no slice was dropped.
 */
function validateSplit(text, commands, manifest, problems) {
  if (!/^\s*merge_group:\s*$/m.test(text)) {
    problems.push("ci.yml: missing merge_group trigger (the merge queue needs it)");
  }
  if (!/^\s{2}quality-gates:\s*$/m.test(text)) {
    problems.push("ci.yml: missing aggregate quality-gates job");
  }

  const extras = extraGates(problems) ?? [];
  const extraSet = new Set(extras);

  let staticCount = 0;
  let guardCount = 0;
  let buildCount = 0;
  const extraCounts = new Map([...extraSet].map((name) => [name, 0]));
  const testSpecs = [];
  for (const { line, value, block } of commands) {
    if (block) {
      problems.push(`ci.yml:${line}: block-scalar "run:" is not inspected; use a one-line command`);
      continue;
    }
    if (isSanctioned(value)) continue;
    if (value === SPLIT_STATIC) {
      staticCount += 1;
      continue;
    }
    if (value === SPLIT_BUILD) {
      buildCount += 1;
      continue;
    }
    if (value === AGGREGATE_GUARD) {
      guardCount += 1;
      continue;
    }
    const extraMatch = /^npm run (\S+)$/.exec(value);
    if (extraMatch && extraSet.has(extraMatch[1])) {
      extraCounts.set(extraMatch[1], extraCounts.get(extraMatch[1]) + 1);
      continue;
    }
    const testMatch = SPLIT_TEST_RE.exec(value);
    if (testMatch) {
      testSpecs.push({ line, arg: testMatch[1] });
      continue;
    }
    problems.push(
      `ci.yml:${line}: "${value}" runs outside the split ci:check contract; use ci:static, the extra gates, ci:test, or install`,
    );
  }

  if (staticCount !== 1) {
    problems.push(`ci.yml: expected exactly one "${SPLIT_STATIC}" invocation, found ${staticCount}`);
  }
  if (guardCount !== 1) {
    problems.push(
      `ci.yml: expected exactly one aggregate quality-gates guard command, found ${guardCount}`,
    );
  }
  if (buildCount < 1) {
    problems.push(`ci.yml: expected at least one "${SPLIT_BUILD}" step before the sharded tests`);
  }
  if (testSpecs.length === 0) {
    problems.push(`ci.yml: expected at least one "${SPLIT_TEST} -- <index>/<total>" invocation`);
  }

  const staticBody = manifest.scripts["ci:static"];
  let skipExtra = false;
  if (typeof staticBody !== "string") {
    problems.push('package.json: missing "ci:static" script for the split CI');
  } else {
    const segments = staticBody.split("&&").map((segment) => segment.trim());
    const required = [
      "npm run build:clean",
      "npm run check:docs",
      "npm run check:ci-chain",
      "npm run check:provenance",
    ];
    for (const leg of required) {
      if (!segments.includes(leg)) {
        problems.push(`package.json: "ci:static" no longer runs "${leg}"`);
      }
    }
    const coordinator = segments.find((segment) => segment.startsWith(COORDINATOR_SEGMENT));
    if (!coordinator) {
      problems.push(`package.json: "ci:static" no longer runs "${COORDINATOR_SEGMENT}"`);
    } else if (coordinator === `${COORDINATOR_SEGMENT} --skip-extra`) {
      skipExtra = true;
    } else if (coordinator !== COORDINATOR_SEGMENT) {
      problems.push(
        `package.json: "ci:static" runs "${coordinator}"; expected "${COORDINATOR_SEGMENT}" or "${COORDINATOR_SEGMENT} --skip-extra"`,
      );
    }
  }

  for (const extra of extras) {
    const count = extraCounts.get(extra) ?? 0;
    if (skipExtra && count !== 1) {
      problems.push(
        `ci.yml: expected exactly one "npm run ${extra}" job because ci:static runs "${COORDINATOR_SEGMENT} --skip-extra", found ${count}`,
      );
    }
    if (!skipExtra && count !== 0) {
      problems.push(
        `ci.yml: "npm run ${extra}" runs beside a ci:static that already runs it (${count} duplicate invocation(s))`,
      );
    }
  }

  const testBody = manifest.scripts["ci:test"];
  if (
    typeof testBody !== "string" ||
    !testBody.trim().startsWith("node scripts/run-ci-test-shard.mjs")
  ) {
    problems.push(
      'package.json: missing "ci:test" script delegating to scripts/run-ci-test-shard.mjs',
    );
  }
  if (!existsSync(join(root, "scripts", "run-ci-test-shard.mjs"))) {
    problems.push("scripts/run-ci-test-shard.mjs does not exist");
  }

  if (testSpecs.length > 0) {
    const totals = new Set();
    const literals = [];
    let hasMatrix = false;
    for (const { line, arg } of testSpecs) {
      const match = /^(\d+|\$\{\{\s*matrix\.shard\s*\}\})\/(\d+)$/.exec(arg);
      if (!match) {
        problems.push(
          `ci.yml:${line}: "${arg}" is not a shard spec of <index>/<total> or \${{ matrix.shard }}/<total>`,
        );
        continue;
      }
      totals.add(Number(match[2]));
      if (match[1].startsWith("$")) hasMatrix = true;
      else literals.push(Number(match[1]));
    }
    if (totals.size > 1) {
      problems.push(`ci.yml: sharded test commands disagree on the shard total (${[...totals].join(", ")})`);
    } else if (totals.size === 1) {
      const total = [...totals][0];
      const expected = Array.from({ length: total }, (_, i) => i + 1);
      if (hasMatrix) {
        if (testSpecs.length !== 1) {
          problems.push(
            `ci.yml: expected one matrix-driven "${SPLIT_TEST}" command, found ${testSpecs.length}`,
          );
        }
        const matrix = /^[ \t]*shard:\s*\[([^\]]*)\][ \t]*$/m.exec(text);
        const values = matrix
          ? matrix[1].split(",").map((part) => Number(part.trim()))
          : [];
        if (
          values.length !== total ||
          values.some((value, index) => value !== expected[index])
        ) {
          problems.push(
            `ci.yml: matrix shard list must be [${expected.join(", ")}] to match the ${total} shards`,
          );
        }
      } else {
        const sorted = [...literals].sort((a, b) => a - b);
        if (
          sorted.length !== total ||
          sorted.some((value, index) => value !== expected[index])
        ) {
          problems.push(
            `ci.yml: literal shard invocations must cover [${expected.join(", ")}] exactly once`,
          );
        }
      }
    }
  }
}

const problems = [];
const manifest = existsSync(manifestPath)
  ? JSON.parse(readFileSync(manifestPath, "utf8"))
  : null;
if (!manifest?.scripts) {
  console.error(`check-ci-chain: ${manifestPath}: no scripts block`);
  process.exit(1);
}

let splitMode = false;
if (!existsSync(workflow)) {
  problems.push(`${workflow}: the quality workflow is missing`);
} else {
  const text = readFileSync(workflow, "utf8");
  const commands = runCommands(text);
  let chains = 0;
  for (const { line, value, block } of commands) {
    if (block) {
      problems.push(`ci.yml:${line}: block-scalar "run:" is not inspected; use a one-line command`);
      continue;
    }
    if (value === CHAIN) chains += 1;
  }
  splitMode = chains === 0;
  if (!splitMode) {
    for (const { line, value, block } of commands) {
      if (block || value === CHAIN) continue;
      if (!isSanctioned(value)) {
        problems.push(
          `ci.yml:${line}: "${value}" runs outside the chain; move it into ci:check or drop it`,
        );
      }
    }
    if (chains !== 1) problems.push(`ci.yml: expected exactly one "${CHAIN}" invocation, found ${chains}`);
  } else {
    validateSplit(text, commands, manifest, problems);
  }
}

if (problems.length > 0) {
  console.error(`check-ci-chain: ${problems.length} problem(s)`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

// ── the manifest's check scripts are all in the chain ───────────────────────

const chainBody = manifest.scripts["ci:check"] ?? "";
/** Chain segments: `npm run <name>` plus optional flags is one segment. */
const chainSegments = chainBody.split("&&").map((s) => s.trim());
const chainRuns = (name) =>
  chainSegments.some(
    (seg) => seg === `npm run ${name}` || seg.startsWith(`npm run ${name} `),
  );

/**
 * The check names a chain segment delegates to the coordinator, read from its
 * own `--list` answer rather than parsed out of its source. A coordinator that
 * cannot list what it runs is a problem, never an empty pass: a delegation
 * nobody can read is a check outside the chain with extra steps.
 */
function coordinatorChecks(segments, problems) {
  if (!segments.includes(COORDINATOR_SEGMENT)) return new Set();
  const script = join(root, "scripts", "run-ci-gates.mjs");
  if (!existsSync(script)) {
    problems.push(
      `ci:check delegates to "${COORDINATOR_SEGMENT}", but ${relative(root, script)} does not exist`,
    );
    return new Set();
  }
  const listed = spawnSync(process.execPath, [script, "--list"], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (listed.status !== 0) {
    problems.push(
      `${relative(root, script)} --list exited ${listed.status ?? listed.signal}, so the delegated checks are unread: ${(listed.stderr ?? "").trim() || "no output"}`,
    );
    return new Set();
  }
  const names = new Set();
  for (const line of (listed.stdout ?? "").split("\n")) {
    const name = line.trim();
    if (name === "") continue;
    if (!name.startsWith("check:")) {
      problems.push(`${relative(root, script)} --list named "${name}", which is not a check:* script`);
      continue;
    }
    names.add(name);
  }
  return names;
}

const missing = [];
const delegated = coordinatorChecks(chainSegments, problems);
for (const name of delegated) {
  if (!Object.hasOwn(manifest.scripts, name)) {
    problems.push(`${name}: delegated to ${COORDINATOR_SEGMENT} but no such script is declared in package.json`);
  }
}
for (const [name, body] of Object.entries(manifest.scripts)) {
  if (!name.startsWith("check:") || name === "check:ci-chain") continue;
  if (chainRuns(name) || delegated.has(name)) continue;
  const advisory = ADVISORY.get(name);
  if (advisory === undefined) {
    missing.push(
      `${name}: declared in package.json but never run by ci:check (a check outside the chain can never fail the gate); add it to ci:check or record it in ADVISORY with a reason`,
    );
    continue;
  }
  const parsed = scriptSegments(stripComments(body));
  const refusal = shellRefusal(parsed);
  if (refusal !== null) {
    missing.push(
      `${name}: exempted as advisory (${advisory}) but its body is not a command \`sh -c\` can run (${refusal}); the exemption cannot be verified against a body the shell refuses`,
    );
    continue;
  }
  const unflagged = segmentsWithoutFlag(parsed);
  if (unflagged.length > 0) {
    missing.push(
      `${name}: exempted as advisory (${advisory}) but ${unflagged
        .map((segment) => `"${segment}"`)
        .join(", ")} does not pass --no-exit-code; every command in the body must be unable to fail, since each segment's exit code can reach the chain`,
    );
  }
}
if (missing.length > 0) {
  console.error(`check-ci-chain: ${missing.length} check(s) outside the chain`);
  for (const problem of missing) console.error(`  - ${problem}`);
  process.exit(1);
}
if (problems.length > 0) {
  console.error(`check-ci-chain: ${problems.length} problem(s)`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

console.log(
  splitMode
    ? `check-ci-chain: clean (CI splits the same chain across ci:static, extra gates and sharded ci:test)`
    : `check-ci-chain: clean (CI runs the single chain "${CHAIN}")`,
);
