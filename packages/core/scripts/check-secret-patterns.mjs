#!/usr/bin/env node
/**
 * check-secret-patterns.mjs: refuse a credential-shaped string before it ships.
 *
 * The secret half of the private-data scanner, restored as its own gate. That
 * scanner was retired whole, and with it the only content check that knew what
 * an API key looks like. The path half is a different rule with a different
 * vocabulary and lives in check-private-paths.mjs, which reads paths and
 * identities; this gate reads credentials only, and the two stay separate so a
 * change to one vocabulary cannot loosen the other.
 *
 * Population: every path the index carries (`git ls-files`), read as text from
 * the working tree. An entry whose first 8000 characters contain a NUL byte is
 * skipped as binary and counted: a key inside a compressed blob is not what
 * this scan can see, and a skip that is not counted would read as coverage.
 * An entry the index lists but the working tree cannot produce is unreadable
 * input, not a skip: the run exits 2 because it could not certify the
 * population it was asked about.
 *
 * Patterns, the five shapes the retired scanner carried:
 *   openai-key          `sk-` then 20+ token characters
 *   github-token        `gh[pousr]_` then 20+ alphanumerics
 *   slack-token         `xox[baprs]-` then 10+ token characters
 *   aws-access-key-id   `AKIA` then 16 uppercase alphanumerics
 *   google-api-key      `AIza` then 30+ key characters
 * Each is a boundary-anchored shape, not a prefix check: a bare `sk-` in prose
 * is not a finding, and the character class is what tells a key from a
 * hyphenated word.
 *
 * Allowlist rule. A false positive is this gate's failure mode: one that
 * reddens on documentation noise gets routed around, and one that allowlists
 * broadly cannot fail. An allowance is `{ file, pattern, lines?, reason }`:
 * one file, one declared pattern, optionally one line range, and a reason that
 * has to read as a rule. Never a path glob, never a pattern-wide exemption,
 * never a "trust this directory" entry. Every applied allowance is printed
 * with its reason; an allowance that suppresses nothing, names a file outside
 * the population or names an undeclared pattern fails the run, because a stale
 * entry claims a rule the gate is not keeping. The repository's own list is
 * empty on purpose; fixtures exercise the mechanism through `--allowances
 * <module>` so the shipped tree never has to carry a planted key.
 *
 * Redaction: a finding names the path, the line and the pattern, never the
 * match. Echoing the string would republish the credential into a CI log, and
 * the fix needs the location, not a copy.
 *
 * Usage: node packages/core/scripts/check-secret-patterns.mjs
 *          [--cwd <dir>] [--allowances <file>]
 * Exit code: 0 = clean; 1 = a finding or a broken allowance; 2 = the input
 *            could not be read (not a git tree, git failed, a tracked file
 *            unreadable, a bad argument).
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { trackedFileSets } from "./lib/tracked-files.mjs";

const USAGE = "usage: check-secret-patterns.mjs [--cwd <dir>] [--allowances <file>]";

const KEY_PATTERNS = [
  { name: "openai-key", regex: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: "github-token", regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: "slack-token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "aws-access-key-id", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "google-api-key", regex: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
];

/**
 * File-scoped allowances: `{ file, pattern, lines?, reason }`. Empty on
 * purpose. The right entry covers a fixture whose subject is this gate's
 * refusal, because there the literal has to exist; a real credential in a real
 * file is the leak the gate exists for, and allowlisting it is the defect, not
 * the fix. The test suite passes fixture modules through `--allowances`, so
 * the mechanism ships exercised without the tree carrying a planted key.
 */
const ALLOWANCES = [];

const BINARY_PROBE_CHARS = 8000;

function usageError(message) {
  console.error(`check-secret-patterns: ${message}`);
  console.error(`  ${USAGE}`);
  process.exit(2);
}

function refuse(message) {
  console.error(`check-secret-patterns: cannot certify: ${message}`);
  process.exit(2);
}

function git(dir, args) {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

// ── Arguments ──────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
let cwd = process.cwd();
let allowancesFlag = "";
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === "--cwd" || arg === "--allowances") {
    const value = argv[++i];
    if (value === undefined) usageError(`${arg} needs a value`);
    if (arg === "--cwd") cwd = resolve(value);
    else allowancesFlag = resolve(value);
  } else if (arg === "--help" || arg === "-h") {
    console.log(USAGE);
    process.exit(0);
  } else {
    usageError(`unknown argument ${JSON.stringify(arg)}`);
  }
}

// ── The population ─────────────────────────────────────────────────────────

let root;
try {
  root = resolve(git(cwd, ["rev-parse", "--show-toplevel"]).trim());
} catch {
  refuse(`${cwd} is not a git working tree, so there is no tracked population to certify`);
}

let tracked;
try {
  ({ tracked } = trackedFileSets(root));
} catch (error) {
  refuse(`${root}: git could not enumerate the tree (${error.message})`);
}

/** The branch the run certifies, or the short sha when HEAD is detached. */
let revision = "unknown";
try {
  const branch = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  revision = branch === "HEAD" ? git(root, ["rev-parse", "--short", "HEAD"]).trim() : branch;
} catch {
  // An empty repository has no revision to name; the census says so rather
  // than inventing one.
}

// ── Allowances ─────────────────────────────────────────────────────────────

let allowances = ALLOWANCES;
if (allowancesFlag !== "") {
  let loaded;
  try {
    loaded = await import(pathToFileURL(allowancesFlag).href);
  } catch (error) {
    refuse(`--allowances ${allowancesFlag} could not be imported: ${error.message}`);
  }
  if (!Array.isArray(loaded.ALLOWANCES)) {
    refuse(`--allowances ${allowancesFlag} does not export an ALLOWANCES array`);
  }
  allowances = loaded.ALLOWANCES;
}

const patternNames = new Set(KEY_PATTERNS.map((entry) => entry.name));
const population = new Set(tracked);
const problems = [];
const allowanceUses = new Map();

allowances.forEach((entry, index) => {
  const where = `allowance ${index + 1}`;
  const file = typeof entry?.file === "string" ? entry.file : "";
  const pattern = typeof entry?.pattern === "string" ? entry.pattern : "";
  if (file === "") problems.push(`${where} names no file`);
  else if (!population.has(file)) {
    problems.push(
      `${where} names ${file}, which the index does not carry; an allowance over a file that is gone certifies nothing`,
    );
  }
  if (pattern === "") problems.push(`${where} names no pattern`);
  else if (!patternNames.has(pattern)) {
    problems.push(`${where} names pattern ${pattern}, which this gate does not declare`);
  }
  if (entry?.lines !== undefined) {
    const lines = entry.lines;
    const shaped =
      Array.isArray(lines) &&
      lines.length === 2 &&
      lines.every((n) => Number.isInteger(n) && n >= 1) &&
      lines[0] <= lines[1];
    if (!shaped) {
      problems.push(`${where} carries lines that are not a [from, to] pair of line numbers`);
    }
  }
  if (typeof entry?.reason !== "string" || entry.reason.trim() === "") {
    problems.push(`${where} carries no one-line reason`);
  }
});

/** The allowance covering one hit, or undefined. File and pattern pin it; when
 *  the entry declares `lines`, the hit has to fall inside that range too. */
function allowanceFor(file, patternName, line) {
  return allowances.find(
    (entry) =>
      entry?.file === file &&
      entry?.pattern === patternName &&
      (entry.lines === undefined || (line >= entry.lines[0] && line <= entry.lines[1])),
  );
}

// ── The scan ───────────────────────────────────────────────────────────────

const hits = [];
const unreadable = [];
let binaries = 0;
let scanned = 0;

for (const path of tracked) {
  let text;
  try {
    text = readFileSync(join(root, path), "utf8");
  } catch (error) {
    unreadable.push({ path, reason: error.code ?? error.message });
    continue;
  }
  if (text.slice(0, BINARY_PROBE_CHARS).includes("\u0000")) {
    binaries += 1;
    continue;
  }
  scanned += 1;
  const rows = text.split("\n");
  for (let i = 0; i < rows.length; i++) {
    for (const pattern of KEY_PATTERNS) {
      // Every pattern is stateless (no `g` or `y` flag), so `test` judges each
      // line independently.
      if (!pattern.regex.test(rows[i])) continue;
      const line = i + 1;
      const allowance = allowanceFor(path, pattern.name, line);
      if (allowance !== undefined) {
        allowanceUses.set(allowance, (allowanceUses.get(allowance) ?? 0) + 1);
      } else {
        hits.push({ path, line, pattern: pattern.name });
      }
    }
  }
}

for (const entry of allowances) {
  if (allowanceUses.has(entry)) continue;
  problems.push(
    `allowance: ${entry.file} [${entry.pattern}] suppresses nothing: no match reaches it under its line range, so its reason ("${entry.reason}") describes a rule the gate is not keeping`,
  );
}

// ── The census, and the verdict ─────────────────────────────────────────────

const census = `tree: scanned ${tracked.length} files at ${revision} (${scanned} read, ${binaries} binary skipped, ${unreadable.length} unreadable), ${hits.length} hit(s)`;

const applied = [...allowanceUses.entries()].map(([entry, count]) => {
  const range =
    entry.lines === undefined
      ? "whole file"
      : entry.lines[0] === entry.lines[1]
        ? `line ${entry.lines[0]}`
        : `lines ${entry.lines[0]}-${entry.lines[1]}`;
  return `allowance applied: ${entry.file} [${entry.pattern}] ${range} x${count} (${entry.reason})`;
});

const report = [
  ...problems,
  ...hits.map((hit) => `${hit.path}:${hit.line}: ${hit.pattern} <redacted>`),
  ...applied,
  census,
];

if (unreadable.length > 0) {
  console.error(`check-secret-patterns: ${unreadable.length} unreadable input(s)`);
  for (const entry of unreadable) console.error(`  ${entry.path}: ${entry.reason}`);
  for (const line of report) console.error(`  ${line}`);
  process.exit(2);
}

if (hits.length > 0 || problems.length > 0) {
  console.error(`check-secret-patterns: ${hits.length + problems.length} finding(s)`);
  for (const line of report) console.error(`  ${line}`);
  process.exit(1);
}

console.log("check-secret-patterns: clean");
for (const line of report) console.log(`  ${line}`);
