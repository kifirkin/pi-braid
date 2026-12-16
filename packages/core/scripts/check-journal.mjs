#!/usr/bin/env node
/**
 * check-journal — the structural and currency instrument for the journal.
 *
 * The seat writes the journal about its own honesty, so a self-report about
 * the journal counts for nothing. This program reads two files no single
 * writer controls: the journal itself (structure, linkage, evidence) and the
 * self-review outcomes log (currency). It is a separate program with its own
 * parser on purpose: a check that imported the writer's validator would
 * inherit whatever the writer silently accepts.
 *
 * Instrument A: structure and evidence. Every finding is one exit-2 shape:
 *   LINE      a line does not parse as JSON
 *   FIELDS    a field is missing, of the wrong type, or not a field of that
 *             kind (a decision without reason, a constraint without
 *             expires_at, a status on an outcome)
 *   TIME      `at` or `expires_at` is not a parseable timestamp
 *   DUP       a seq appears twice
 *   ORDER     seq is not strictly increasing (a regression)
 *   DANGLING  `supersedes` names a seq that is in neither the live file nor a
 *             rotated sibling, or names itself or a later entry
 *   FORK      two entries supersede one entry, leaving two live successors
 *   ABSENT    an evidence path is inside this root and missing, and the entry
 *             is not marked unverified
 *   EVIDENCE  evidence is empty and the entry is not marked unverified
 *   ARCHIVE   a rotated file's last seq is not below the live file's first
 *
 * The journal is a population, not a file. Rotation moves a prefix of the live
 * journal into `journal-<year>.jsonl` beside it (the name is stated once, in
 * the path helper both this program and the writer import), so a reference is
 * resolved across the live file and every rotated sibling. Four readings are
 * informational and never fail a run on their own, because none of them
 * proves an entry false:
 *   ROTATED     a `supersedes` target lives in a rotated sibling
 *   ELSEWHERE   an evidence reference resolves, but in a root other than the
 *               working one; the line names that root, and it never counts as
 *               resolved-at-the-working-root
 *   UNRESOLVED  an evidence reference cannot be resolved from any root: it is
 *               absolute and outside them all, it climbs above them, or its
 *               first component does not exist. The roots are not the base the
 *               entry was written against, so no tree can say the file is gone;
 *               they can only say the reference cannot be read from here
 *   MOVED       the newest entry records a successor journal file, and currency
 *               is read from there
 * A run that exits 0 with UNRESOLVED lines has not shown the entries true; it
 * has shown only that no supplied root can adjudicate them. `ABSENT` is the
 * class that would, and it keeps failing the run.
 *
 * Every run ends with one instrument line counting findings by class, so two
 * runs compare directly and a checker that got quieter instead of more honest
 * is visible as a shifted count rather than as an absence of output.
 *
 * A stamp already past is not a finding. The writer refuses one at write time,
 * so a past `expires_at` on disk is a line that aged where it sits: the checker
 * reads a file, not the moment the line was written, and a constraint's window
 * closing is exactly what the field records.
 *
 * Instrument B: currency. The newest outcome line's timestamp must not be
 * later than the newest journal entry's: a task closed with no journal entry
 * for it is the failure the journal exists to prevent. It reports STALE. The
 * outcomes log is one file for the machine while a journal is one file per
 * project, so the comparison is made against every project's journal, not only
 * this run's: an outcome any journal covers is not this project's failure, and
 * the run names the journal that holds it. When no journal covers it, the
 * outcome is attributed to the newest journal below it, so exactly one run
 * reports STALE and every other names where it was attributed. A journal that
 * moved to a successor is one more journal the rule reads: an entry records
 * the successor by naming a journal file in its evidence, and currency is then
 * read from it too. A successor that is missing or unreadable excuses nothing,
 * which is the direction that keeps the finding.
 *
 * Usage:
 *   node scripts/check-journal.mjs [--cwd <dir>] [--project <slug>] [--root <dir>]... [--digest]
 *
 * The journal is the project's, not the checkout's: with no --project the slot
 * comes from the directory the run is rooted at, and a linked worktree resolves
 * to the checkout it was branched from, because `git worktree` puts the tree
 * somewhere else and keeps one repository. Evidence references are resolved
 * against a list of roots -- the trees a seat may have written them in -- with
 * the directory the run was given always among them; see the root list below.
 *
 * Exit: 0 clean (informational readings may still print; --digest prints the
 *       open program instead), 2 at least one finding from the list above, 1 an
 *       operational error.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { readCurrency } from "./lib/check-journal/currency.mjs";
import { checkEvidence } from "./lib/check-journal/evidence.mjs";
import { git, projectDirectory } from "./lib/check-journal/project.mjs";
import { emitReport } from "./lib/check-journal/report.mjs";
import { checkFields, checkSeqOrder, checkSupersedes } from "./lib/check-journal/structure.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const DIST = join(ROOT, "dist");

function die(code, message) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

async function loadDist(relative) {
  const file = join(DIST, relative);
  if (!existsSync(file)) {
    die(
      1,
      `check-journal: ${file} is absent; the package is not built. Run \`npm run build\` first.`,
    );
  }
  return import(pathToFileURL(file).href);
}

const { braidDir, journalDir, journalFilePath, journalRotatedFiles, ROTATED_JOURNAL_NAME } =
  await loadDist(join("lib", "config", "braid-paths.js"));
const { projectSlugFromCwd } = await loadDist(
  join("extensions", "memory", "scratchpad", "persistence.js"),
);

// ── Arguments ─────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
let cwd = process.cwd();
let project = "";
let digest = false;
const rootArgs = [];
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--cwd") cwd = resolve(args[++i] ?? "");
  else if (arg === "--project") project = args[++i] ?? "";
  else if (arg === "--root") rootArgs.push(args[++i] ?? "");
  else if (arg === "--digest") digest = true;
  else if (arg === "--help" || arg === "-h") {
    process.stdout.write(
      "usage: check-journal [--cwd <dir>] [--project <slug>] [--root <dir>]... [--digest]\n" +
        "exit 0 clean, 2 findings " +
        "(LINE|FIELDS|TIME|DUP|ORDER|DANGLING|FORK|ABSENT|EVIDENCE|ARCHIVE|STALE)\n" +
        "informational, never an exit code: ROTATED, ELSEWHERE, UNRESOLVED, MOVED, COVERED, ATTRIBUTED\n",
    );
    process.exit(0);
  } else die(2, `check-journal: unknown argument ${JSON.stringify(arg)}`);
}

// ── The roots evidence is read against ────────────────────────────────────
//
// An evidence reference is relative, and the seat that wrote it was working in
// some tree; the journal outlives that tree. One root cannot answer for all of
// them, so the set is data rather than a literal:
//
//   --root <dir>          the caller's own answer, tried first
//   BRAID_JOURNAL_ROOTS   colon-separated; the machine's list, the layer outside
//                         the repository
//   $PWD                  the run's working root, always present
//   this file's package and checkout    so a run from inside a checkout reads it
//   the checkouts beside that checkout   found by layout, never by name: the
//                         companion trees a project's work is recorded in are
//                         checkouts next to it, and naming one would put a
//                         machine's project into a shipped script
//   the agent's installed skills        a seat working on a skill writes
//                         evidence relative to the skill's own tree
//
// A root that does not exist is still a root: the walk over it reports the
// first component it cannot read, exactly as a stale path should.
const roots = [];
const seenRoots = new Set();
function addRoot(dir) {
  if (typeof dir !== "string" || !dir.trim()) return;
  const full = resolve(dir.trim());
  if (seenRoots.has(full)) return;
  seenRoots.add(full);
  roots.push(full);
}
for (const dir of rootArgs) addRoot(dir);
for (const dir of (process.env.BRAID_JOURNAL_ROOTS ?? "").split(delimiter)) addRoot(dir);
addRoot(cwd);
addRoot(ROOT);
const ownCheckout = git(import.meta.dirname, ["rev-parse", "--show-toplevel"]);
if (ownCheckout !== null) {
  addRoot(ownCheckout);
  try {
    for (const name of readdirSync(dirname(ownCheckout))) {
      const beside = join(dirname(ownCheckout), name);
      if (existsSync(join(beside, ".git"))) addRoot(beside);
    }
  } catch {
    /* no neighbourhood to read */
  }
}
const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
try {
  for (const name of readdirSync(join(agentDir, "skills"))) {
    const skill = join(agentDir, "skills", name);
    if (existsSync(join(skill, "SKILL.md"))) addRoot(skill);
  }
} catch {
  /* no skills tree to read */
}

const slug = project || projectSlugFromCwd(projectDirectory(cwd));
const journalFile = journalFilePath(slug);
const outcomesFile = join(braidDir(), "self-review", "outcomes.jsonl");

/** Findings that fail the run: the entry claims something this tree can
 *  falsify, and the tree falsifies it. */
const problems = [];
/** Readings that do not fail it: each one says this root cannot adjudicate the
 *  reference, or names where a reference does resolve. */
const warnings = [];
function finding(shape, detail) {
  problems.push(detail ? `${shape} ${detail}` : shape);
}
function warning(shape, detail) {
  warnings.push(detail ? `${shape} ${detail}` : shape);
}

// ── Read ──────────────────────────────────────────────────────────────────

const present = existsSync(journalFile);
const rawLines = present ? readFileSync(journalFile, "utf8").split("\n") : [];
const entries = [];
rawLines.forEach((raw, index) => {
  if (!raw.trim()) return;
  try {
    const entry = JSON.parse(raw);
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      finding("LINE", `${index + 1}: not a JSON object`);
      return;
    }
    entries.push({ line: index + 1, entry });
  } catch (err) {
    finding("LINE", `${index + 1}: not JSON (${err.message})`);
  }
});

// ── The journal is a population, not one file ────────────────────────────
//
// Rotation moves a prefix of the live file into `journal-<year>.jsonl` beside
// it, so a seq reference is a claim about the journal rather than about a file.
// Which files belong is the path helper's answer, imported here rather than
// spelled again: the writer reads the same list to keep its chain monotonic,
// and two spellings would let the two disagree about where the journal is.
//
// A rotated file is read for its seqs and nothing else. Its structure was gated
// when it was the live file; adjudicating its shape again here would fail a
// record for a rule it never had a chance to meet when it was written.
const rotated = journalRotatedFiles(journalFile).map((file) => {
  const seqs = new Set();
  let last = 0;
  try {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const seq = JSON.parse(line)?.seq;
        if (Number.isInteger(seq)) {
          seqs.add(seq);
          last = Math.max(last, seq);
        }
      } catch {
        /* a rotated line's shape is not this run's finding */
      }
    }
  } catch {
    /* an unreadable sibling holds no seq it can resolve */
  }
  return { file, name: basename(file), seqs, last };
});

/** seq -> the rotated file holding it. First in name order wins, so two readers
 *  name one file for one seq. */
const rotatedHolders = new Map();
for (const archive of rotated) {
  for (const seq of archive.seqs) if (!rotatedHolders.has(seq)) rotatedHolders.set(seq, archive.name);
}

// ── Instrument A: structure ───────────────────────────────────────────────

for (const item of entries) checkFields(item, finding);

const seqs = checkSeqOrder(entries, finding);
checkSupersedes(entries, seqs, rotatedHolders, finding, warning);

checkEvidence(entries, { roots, cwd, finding, warning });

// The archive boundary: rotation may only move a prefix, so every rotated seq
// must sit below every live one. A live entry numbered inside an archive is a
// second seq chain, and supersedes would silently resolve across the two.
if (present && entries.length > 0) {
  const liveFirst = entries[0].entry.seq;
  for (const archive of rotated) {
    if (archive.last >= liveFirst) {
      finding("ARCHIVE:", `${archive.name} ends at seq ${archive.last}, live file starts at ${liveFirst}`);
    }
  }
}

// ── Instrument B: currency ────────────────────────────────────────────────

const { newestOutcome, searched } = readCurrency({
  entries,
  journalFile,
  outcomesFile,
  journalRoot: journalDir(),
  liveName: basename(journalFile),
  rotatedName: ROTATED_JOURNAL_NAME,
  rotatedFiles: journalRotatedFiles,
  finding,
  warning,
});

// ── Report ────────────────────────────────────────────────────────────────

emitReport({ entries, problems, warnings, digest, journalFile, newestOutcome, searched });
