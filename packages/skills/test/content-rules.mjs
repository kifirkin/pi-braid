#!/usr/bin/env node
/**
 * content-rules.mjs — the pack may name only what a reader of the pack can reach.
 *
 * Two reference classes shipped in this package with nothing to notice either:
 * a private sibling repository named as a skill's successor, and tool names no
 * installed package declares (a description tool, an image comparison tool, a
 * browser file-upload tool). Both read as instructions; neither could be
 * followed. A skill that names an unreachable tool teaches the agent to invent
 * the missing call, which is worse than teaching nothing.
 *
 * The two tables below are the allowlists, one reason per row:
 *
 *   TOOLS    every tool name the shipped text may write, and the package that
 *            declares it. A call-shaped name or a backticked bare name with no
 *            row fails; the fix is a row naming the declaration site, or
 *            deleting the name.
 *   PROJECTS every project the shipped text may name, and where a reader finds
 *            it. A `pi-<slug>` name with no row fails, and a row marked
 *            private fails on sight: this package ships to readers who cannot
 *            open a private repository.
 *
 * Scope is the shipped text: every SKILL.md under `skills/`, plus the README
 * and AGENTS.md beside it. Fail closed: a run that reads no file fails, because a
 * green run over nothing vouches for nothing.
 *
 * Run: node test/content-rules.mjs (also invoked by test/skills-contract.mjs).
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const packRoot = join(here, "..");

/** Tool names the shipped text may write, with the declaration site. */
const TOOLS = new Map([
  [
    "browser_content",
    "pi-braid-contrib, browser extension (optional: a harness without it reads the page another way)",
  ],
  [
    "browser_eval",
    "pi-braid-contrib, browser extension (optional: same caveat as browser_content)",
  ],
  [
    "browser_navigate",
    "pi-braid-contrib, browser extension (optional: same caveat as browser_content)",
  ],
  [
    "document_parse",
    "pi-docparser extension, declared beside document_search and document_screenshot",
  ],
  ["document_screenshot", "pi-docparser extension, screenshot tool"],
  ["document_search", "pi-docparser extension, search tool"],
  ["design_audit", "pi-braid-contrib, design extension"],
]);

/**
 * The tool families the shipped text may declare in a skill's `governs:` key:
 * each admitted tool name's first underscore-delimited segment. A declaration
 * is checked against this table, so a skill cannot claim a family no reader of
 * this pack can ever see called.
 */
export const TOOL_FAMILIES = new Set(
  [...TOOLS.keys()].map((name) => name.split("_")[0]),
);

/** Non-tool snake_case names that legitimately appear, with the reason. */
const NAMES = new Map([
  [
    "in_reply_to",
    "a URL parameter on the platform's intent endpoint, not a tool",
  ],
]);

/**
 * Design skills carry exact recipes, not a recopied textbook. Each one has a
 * body line budget, must keep at least one fenced code/template block, and must
 * keep a runnable design_audit command reference. Budgets are body lines after
 * frontmatter, tight enough to stop regrowth and loose enough for the recipes.
 */
export const DESIGN_SKILL_RULES = new Map([
  ["visual-creator", { maxBodyLines: 260, command: "design_audit" }],
  ["design-system", { maxBodyLines: 200, command: "design_audit" }],
  ["visual-validator", { maxBodyLines: 215, command: "design_audit" }],
]);

/** Problems for one design skill body, or [] when it obeys its budget. Pure. */
export function designSkillProblems(name, text, where) {
  const rule = DESIGN_SKILL_RULES.get(name);
  if (!rule) return [];
  const front = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(text);
  const body = front ? text.slice(front[0].length) : text;
  const trimmed = body.replace(/\r?\n$/, "");
  const lines = trimmed === "" ? 0 : trimmed.split(/\r?\n/).length;
  const problems = [];
  if (lines > rule.maxBodyLines)
    problems.push(
      `${where}: design skill body is ${lines} lines; budget is ${rule.maxBodyLines} (move textbook material to a pointer or delete it)`,
    );
  if (!/^\s*(?:```|~~~)/m.test(body))
    problems.push(
      `${where}: design skill body needs at least one fenced code or template block`,
    );
  const commandCall = new RegExp(`\\b${rule.command}\\s*\\(`);
  if (!commandCall.test(body))
    problems.push(
      `${where}: design skill body needs a runnable ${rule.command}(...) command reference`,
    );
  return problems;
}

/** Projects the shipped text may name, with where a reader finds them. */
const PROJECTS = new Map([
  [
    "pi-braid",
    { visibility: "public", where: "this repository; also on npm as pi-braid" },
  ],
  [
    "pi-braid-skills",
    {
      visibility: "public",
      where: "this package; also on npm as pi-braid-skills",
    },
  ],
  [
    "pi-docparser",
    { visibility: "public", where: "the pi-docparser extension on npm" },
  ],
]);

/** `name(` with no space before the paren: a call, not a parenthetical. */
const CALL_SHAPE = /\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\(/g;
/** A backticked bare name: the pack's convention for marking a name as a name. */
const BACKTICK_NAME = /`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g;
/**
 * An arm table row may claim VALIDATED only with the date its facts were
 * derived. The convention exists so a capability matrix cannot be promoted by
 * editing prose: a row is evidence when it names when somebody read the facts
 * from a real install, and prose is not a date.
 */
const ARM_VALIDATED = /\bVALIDATED\b/;
const ARM_DATE = /\b\d{4}-\d{2}-\d{2}\b/;

/**
 * Rows that claim VALIDATED without a derivation date, with their line. Pure.
 * Word-bounded, so `UNVALIDATED` is not a claim.
 */
export function armStateProblems(text, where) {
  const problems = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (!line.trimStart().startsWith("|")) return;
    if (!ARM_VALIDATED.test(line)) return;
    if (ARM_DATE.test(line)) return;
    problems.push(
      `${where}:${index + 1}: a row claims VALIDATED with no derivation date - derive the facts from an install and write the date, or mark the row UNVALIDATED`,
    );
  });
  return problems;
}

/** A project reference: this ecosystem's repo naming convention. */
const PROJECT_SHAPE = /\bpi-[a-z0-9][a-z0-9-]*/g;

/** Every shipped markdown file, as paths relative to the pack root. */
function shippedFiles() {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".md")) files.push(full);
    }
  };
  walk(join(packRoot, "skills"));
  for (const top of ["README.md", "AGENTS.md"]) files.push(join(packRoot, top));
  return files;
}

/**
 * Read every shipped file and collect the references that resolve nowhere.
 * Pure. `scanned` is returned so the caller can fail closed on an empty run.
 */
export function scanPack() {
  const problems = [];
  const files = shippedFiles();
  for (const file of files) {
    const rel = relative(packRoot, file);
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      problems.push(
        `${rel}: unreadable — a shipped file that cannot be read is a hole in the scan`,
      );
      continue;
    }
    const lines = text.split(/\r?\n/);
    lines.forEach((line, index) => {
      const at = `${rel}:${index + 1}`;
      for (const match of line.matchAll(CALL_SHAPE)) {
        const name = match[1];
        if (!TOOLS.has(name) && !NAMES.has(name))
          problems.push(
            `${at}: '${name}(' names no tool this pack can rely on — add a TOOLS row with the package that declares it, or delete the call`,
          );
      }
      for (const match of line.matchAll(BACKTICK_NAME)) {
        const name = match[1];
        if (!TOOLS.has(name) && !NAMES.has(name))
          problems.push(
            `${at}: \`${name}\` names no tool this pack can rely on — add a TOOLS row with the declaring package, or a NAMES row with the reason it is not a tool`,
          );
      }
      for (const match of line.matchAll(PROJECT_SHAPE)) {
        const name = match[0];
        const project = PROJECTS.get(name);
        if (!project)
          problems.push(
            `${at}: '${name}' is a project this pack does not register — add a PROJECTS row naming where a reader finds it, or drop the name`,
          );
        else if (project.visibility !== "public")
          problems.push(
            `${at}: '${name}' is registered as a private project (${project.where}) — shipped text may only name a project a reader can open`,
          );
      }
    });
    problems.push(...armStateProblems(text, rel));
    const skillName = rel.split("/")[1];
    problems.push(...designSkillProblems(skillName, text, rel));
  }
  return { problems, scanned: files.length };
}

function main() {
  const { problems, scanned } = scanPack();
  if (scanned === 0) {
    console.error(
      "content-rules: read no shipped file — a scan over nothing proves nothing",
    );
    process.exit(1);
  }
  if (problems.length > 0) {
    console.error(
      `content-rules: ${problems.length} problem(s) over ${scanned} file(s)`,
    );
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  console.log(
    `content-rules: clean (${scanned} file(s) over ${TOOLS.size} tool row(s) and ${PROJECTS.size} project row(s))`,
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  main();
