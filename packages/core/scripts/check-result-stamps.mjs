/**
 * check-result-stamps.mjs: gate-evidence legs for the result gate: the
 * population-stamp contract, census comparison and red-evidence pairing.
 */
import { spawnSync } from "node:child_process";
import { commandExcerpt } from "./check-result-parity.mjs";

// ── Population-scan recognition and the stamp contract ──────────────────────
// A gate whose subject is a file or row population is recognized from its
// command's verb shape alone — a walk, list or count verb in the command — and
// must carry the stamp `scanned <n> <unit> at <revision>` on its evidence row.
// The verb table is the whole of what this read learns about a command: no
// project vocabulary, no script names, no class words. A miss is accepted (a
// wrapper whose walk is inside a script reads as unrecognized); a hit without
// the record warns at ship, because the merge path is the only instrument that
// can test the number against git, and it reads only this record.
const POPULATION_VERBS = new Set(["ls", "ls-tree", "ls-files", "find", "fd", "wc", "rg", "grep"]);
// The unit is one token of lowercase letters and digits, hyphen/underscore-
// joined and starting with a letter (`files`, `rows`, `test-files`). This
// regex is a second copy of the repo-side parser's pattern; the two must agree
// on what a readable stamp is, or the validator calls a correct stamp
// unparseable and the merge path compares the same row without complaint.
const POPULATION_STAMP_RE =
  /^scanned (\d+) ([a-z][a-z0-9]*(?:[_-][a-z0-9]+)*) at ([0-9a-fA-F]{7,40}|[A-Za-z0-9][A-Za-z0-9._/-]*)$/;
const ALL_HEX_TOKEN_RE = /^[0-9a-fA-F]+$/;

/** The population verbs a command's tokens carry (empty: not recognized). */
function populationVerbsIn(cmd) {
  if (typeof cmd !== "string" || cmd.trim() === "") return [];
  return cmd
    .split(/[\s|;&()<>]+/)
    .filter((token) => POPULATION_VERBS.has(token));
}

/**
 * The stamp shape, shared with the repo-side parser: `n` a non-negative
 * integer, `unit` one lowercase token (letters and digits, `-`/`_`-joined),
 * `revision` a 7-to-40-char hex sha or a ref name (a shorter all-hex token is a
 * prefix, not a revision git resolves).
 */
function parsePopulationStamp(value) {
  if (typeof value !== "string") return null;
  const match = POPULATION_STAMP_RE.exec(value);
  if (!match) return null;
  const revision = match[3];
  if (ALL_HEX_TOKEN_RE.test(revision) && (revision.length < 7 || revision.length > 40)) return null;
  return { n: Number(match[1]), unit: match[2], revision };
}

export function evaluatePopulationStamps({ gateEntries, schema, censusRepoDir }) {
let failed = 0;
// Population-stamp read over every row. A row whose command carries a walk,
// list or count verb is a population scan, and any row whose stamp is present
// but not the contract's shape carries no readable record either. Both are the
// same defect at the merge path, which compares a stamped row's number against
// the census the revision it names holds: a row it cannot read is a population
// it cannot test, and the block then asserts a count nothing can check.
//
// The refusal keys on the block's own claim: a `completed` block says the work
// finished, so an unreadable population record is a finished result with an
// untestable figure. Under `partial`, `blocked` or `error` the same row is only
// a warning — an incomplete result is allowed to say what it does not know. The
// counter line prints in both cases: it is the measurement surface, and it must
// not vanish when the family turns red.
let recognizedRows = 0;
let recognizedStamped = 0;
const unreadableStamps = [];
const stampWarnings = [];
for (let i = 0; i < gateEntries.length; i++) {
  const row = gateEntries[i];
  const record = row && typeof row === "object" && !Array.isArray(row) ? row : null;
  const hasStamp = record !== null && record.stamp !== undefined;
  const parsed = hasStamp ? parsePopulationStamp(record.stamp) : null;
  if (hasStamp && parsed === null) {
    unreadableStamps.push(i);
    stampWarnings.push(
      `WARN gate-evidence stamp: row ${i} (cmd: ${commandExcerpt(record.cmd)}) carries an unparseable stamp: ` +
        `${JSON.stringify(record.stamp)} — expected "scanned <n> <unit> at <revision>"`,
    );
    continue;
  }
  const verbs = populationVerbsIn(record?.cmd);
  if (verbs.length === 0) continue;
  recognizedRows++;
  if (parsed) {
    recognizedStamped++;
    continue;
  }
  unreadableStamps.push(i);
  stampWarnings.push(
    `WARN gate-evidence stamp: row ${i} (cmd: ${commandExcerpt(record.cmd)}) is a population scan ` +
      `(${verbs.join(", ")}) with no stamp — record "scanned <n> <unit> at <revision>" ` +
      "so verify-and-merge can compare it against the census that revision names",
  );
}
// The census comparison. A stamp is only useful if its number is the census of
// the revision it names, and the failure this reads is a worker stamping the
// population it touched: 12 changed files recorded where 1056 entries are
// tracked. verify-and-merge refuses that, but it refuses at the end, after the
// merge attempt and a re-issue; catching it here costs one line and saves the
// round trip. The repo's own tracked-file count is the instrument, read through
// git so it agrees with what the merge path will compute.
if (censusRepoDir) {
  // The flag arrives as text (`--repo pi-braid`), not a path, and resolving it
  // as one points at a directory that does not exist. The repo that actually
  // resolved the stamped revision is the one whose census matters, which is why
  // this reads what the source-revision pass found rather than the raw flag.
  // Skipping that step is why the first version of this check was silent on the
  // very case that motivated it.
  const repoDir = censusRepoDir;
  // The census belongs to the revision the stamp names, not to the working tree:
  // a branch that adds five files has 1061 entries where main has 1056, and both
  // numbers are right for their own revision. Reading the tree instead of the
  // object is the mistake that made the first version of this check warn on a
  // correct stamp, so the count comes from `ls-tree` at the stamped revision.
  const censusAt = (revision) => {
    const run = spawnSync("git", ["-C", repoDir, "ls-tree", "-r", "--name-only", revision], { encoding: "utf8" });
    return run.status === 0 ? run.stdout.split("\n").filter(Boolean).length : 0;
  };
  for (let i = 0; i < gateEntries.length; i++) {
    const row = gateEntries[i];
    const record = row && typeof row === "object" && !Array.isArray(row) ? row : null;
    if (!record || record.stamp === undefined) continue;
    const parsed = parsePopulationStamp(record.stamp);
    if (!parsed || typeof parsed.n !== "number") continue;
    const tracked = censusAt(parsed.revision);
    if (tracked === 0) continue;
    if (parsed.n === tracked) continue;
    stampWarnings.push(
      `WARN gate-evidence census: row ${i} (cmd: ${commandExcerpt(record.cmd)}) stamps ${parsed.n} ` +
        `but ${repoDir} tracks ${tracked} entries at ${parsed.revision} — a stamp records the census of the revision it names, ` +
        "not the number of files the change touched; verify-and-merge refuses the mismatch",
    );
  }
}
for (const line of stampWarnings) console.log(line);
if (recognizedRows > 0)
  console.log(
    `gate-evidence-stamps: ${recognizedStamped}/${recognizedRows} recognized scan row(s) carry a parseable stamp`,
  );
if (unreadableStamps.length > 0 && schema.status === "completed") {
  failed++;
  console.log(
    `FAIL gate-evidence-stamps: ${unreadableStamps.length} row(s) of this completed block carry no readable population record ` +
      `(row ${unreadableStamps.join(", ")}), and a finished result may not leave a population it scanned untestable — ` +
      'the record is "scanned <n> <unit> at <revision>": n a non-negative integer, unit ONE lowercase word ' +
      "(hyphens or underscores join a unit; a space or a path inside it is unreadable), revision a 7-40 char hex sha " +
      "or a ref name, and the whole string is the stamp",
  );
}

return failed;
}

export function reportRedEvidence({ gateEntries }) {
// Red-evidence pairing. A RED row asserts that a test failed for the intended
// reason, and a tree that was never compiled cannot support that assertion: a
// package that builds to dist reverts in source and still passes until the
// compiler runs, so a revert reported with no build row beside it is the shape
// this reads. Warn tier first, on the same convention as the stamp contract:
// the counter line is the measurement surface, and the flip to a refusal waits
// until the seat has read the share. Only object rows are read, for the same
// reason the stamp read skips the rest.
const RED_ROW_RE = /\bred\b|revert|mutant|planted|mutation/i;
const BUILD_ROW_RE = /\btsc\b|npm run (?:build|typecheck|ci:check)|npx tsc|make \w+|cargo build|go build/i;
const rowCommands = gateEntries
  .map((row) => (row && typeof row === "object" && typeof row.cmd === "string" ? row.cmd : null))
  .filter((cmd) => cmd !== null);
const redRows = rowCommands.filter((cmd) => RED_ROW_RE.test(cmd));
const buildRows = rowCommands.filter((cmd) => BUILD_ROW_RE.test(cmd));
if (redRows.length > 0) {
  if (buildRows.length === 0) {
    console.log(
      `WARN gate-evidence red-build: ${redRows.length} red row(s) with no build or typecheck row — ` +
        "a mutant that never compiled passes for the wrong reason; record the build the RED ran against",
    );
  }
  console.log(
    `gate-evidence-red-build: ${buildRows.length > 0 ? redRows.length : 0}/${redRows.length} red row(s) paired with a build row`,
  );
}

}
