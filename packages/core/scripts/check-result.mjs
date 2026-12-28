#!/usr/bin/env node
// check-result.mjs — validate a worker's final-message result block.
//
//   node packages/core/scripts/check-result.mjs <session.jsonl> [--repo <path>]...
//           [--strict-staleness] [--fail-on-instrument] [--tree <path>]
//   node packages/core/scripts/check-result.mjs --print-tree-digest [--tree <path>]
//
// Reads the worker's pi session JSONL, extracts the LAST fenced ```json block
// from the FINAL assistant message that carries one, validates the schema fields
// (including `source_revision`, the revision the evidence was read at, resolved
// against the repositories named below), and stats the declared output_file.
// Exit 0 = every check passes; 2 = no result block, or a tree that could not be
// read; 1 = a check failed; 64 = usage.
//
// Contract note: the pane is liveness only; the session record is the attestation;
// the output_file is the artifact. This validates the attestation against the
// filesystem, and it does not trust prose. It never executes a command quoted by
// its subject: a gate that runs its subject's strings has handed the subject a
// shell, which is the capability a reviewer must not hand over.
//
// Claim entries must be objects with non-empty claim text and a named verifier
// (`verified_by`).
//
// Four reads refuse instead of warning, each keyed to what the block claims
// about itself:
//   - `source_revision` must resolve in a repository the gate can see. A
//     revision that exists nowhere cannot attest the tree its evidence was read
//     at, and 7-to-40 hex characters are the whole of what a fabricated one has
//     to get right. `--repo <path>` (repeatable) adds a repository; without it
//     the search set is `BRAID_GATE_REPOS`, `$PWD` and this file's own checkout.
//     A tree with no repository has no revision to name, so the same field also
//     accepts `tree:<64 hex>`: the digest of what the tree holds, recomputed
//     here and compared, so the block attests content the gate can see. A value
//     that is neither form is refused with both forms named, because the seat
//     that wrote `no-vcs` could not learn from this gate what to write instead.
//   - a `completed` block's figure must name the instrument that produced it, in
//     `verified_by` or in a `command` field. Under `partial`, `blocked` or
//     `error` the same claim is a warning: an incomplete result is allowed to
//     say what it does not know.
//   - a `completed` block may not carry a `gate_evidence` row whose subject is a
//     population with an absent or unreadable `stamp`, because the merge path
//     compares that record against the census the revision it names holds. The
//     grammar is `scanned <n> <unit> at <revision>`: `n` a non-negative integer,
//     `unit` one lowercase word, `revision` a 7-to-40-char hex sha or a ref name.
//     `packages/core/src/lib/orchestrator/workers.ts` parses the same shape at
//     the merge path.
//   - a claim whose `verified_by` or `command` names a runnable file (`.mjs`,
//     `.ts`, `.sh`, `.py`) must have a `gate_evidence` row naming the same file,
//     and a `completed` block's row must exit 0. Two spellings of one path are
//     the same file. A claim that reads a file, runs git, or quotes an output
//     naming no file is not asked; a claim whose verdict is `unverified` is not
//     asked; a file the block also lists in `artifacts` is still asked. Under
//     `partial`, `blocked` or `error` the row must exist and its exit is free.
//
// Everything else keeps its tier: a warning is a read that has not earned a
// refusal yet.
//
// The orchestrator tree that used to hold this file keeps a forwarder to it, so a
// brief naming that path still works. This copy is the one a reviewer reads and
// the one the `test:close-gate` script and the core suite run.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { evaluateBlockShape } from "./check-result-block.mjs";
import { reportClaimCapability, reportInstrumentDisclosure } from "./check-result-claims.mjs";
import { reportClaimRowParity } from "./check-result-parity.mjs";
import { evaluatePopulationStamps, reportRedEvidence } from "./check-result-stamps.mjs";
import { evaluateSourceRevision, readTree, shortenHome } from "./check-result-revision.mjs";

const SPECS = ["research", "impl", "verify", "audit", "project"];
const STATUSES = ["completed", "partial", "blocked", "error"];
const REQUIRED = ["worker", "spec", "status", "output_file", "artifacts", "gate_evidence", "claims"];

class ExitSignal extends Error {
  constructor(code) {
    super(`exit ${code}`);
    this.code = code;
  }
}

function fail(msg) {
  console.error(`FAIL: ${msg}`);
  throw new ExitSignal(1);
}

// The registry and its pairing read are exported for the dry-run driver, which
// must recompute the corpus numbers through this same code path. The evaluator
// is exported too: the gate's own harness drives dozens of fixture blocks, and
// running them through this function is what keeps each case from paying a new
// node process while every verdict still comes from the same code path.
const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try { return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();

export async function runResultCheck(argv, { capture = false } = {}) {
  const out = [];
  const err = [];
  const originalLog = console.log;
  const originalError = console.error;
  if (capture) {
    console.log = (...args) => out.push(args.map(String).join(" "));
    console.error = (...args) => err.push(args.map(String).join(" "));
  }
  let code;
  try {
    code = await evaluateResult(argv);
  } catch (error) {
    if (!(error instanceof ExitSignal)) throw error;
    code = error.code;
  } finally {
    if (capture) {
      console.log = originalLog;
      console.error = originalError;
    }
  }
  if (!capture) return { code };
  return {
    code,
    stdout: out.length > 0 ? `${out.join("\n")}\n` : "",
    stderr: err.length > 0 ? `${err.join("\n")}\n` : "",
  };
}

async function evaluateResult(argv) {
let INSTRUMENT_ENFORCED = false;
// The tree flags are read before the session path because the question they
// answer comes first: a worker needs the digest in order to write one into a
// block, so --print-tree-digest takes no session. Without --tree the tree in
// question is the one the gate was run in, which is where a close that ran with
// the work usually is.
const treeFlag = argv.indexOf("--tree");
const treeValue = treeFlag === -1 ? null : (argv[treeFlag + 1] ?? null);
if (treeFlag !== -1 && (treeValue === null || treeValue.startsWith("--"))) {
  console.error("usage: --tree needs a path");
  throw new ExitSignal(64);
}
const TREE_ROOT = resolve(treeValue ?? process.cwd());
if (argv.includes("--print-tree-digest")) {
  const read = await readTree(TREE_ROOT);
  if (read.error !== undefined) {
    console.error(`FAIL: cannot hash the tree at ${shortenHome(TREE_ROOT)}: ${read.error}`);
    throw new ExitSignal(2);
  }
  console.log(`tree:${read.digest}`);
  return 0;
}
const sessionPath = argv[0];
if (!sessionPath) {
  console.error("usage: node check-result.mjs <worker-session.jsonl> [--repo <path>]... [--tree <path>] [--print-tree-digest]");
  throw new ExitSignal(64);
}
// Extra repos to resolve source_revision against, for a close whose work ran
// outside this machine's own checkouts. Without this a block from another project
// is accepted on shape alone (a WARN), which is the wrong verdict for a block
// whose revision is perfectly checkable - the caller just has to name the repo.
const EXTRA_REPOS = [];
let STRICT_STALENESS = false;
for (let i = 1; i < argv.length; i++) {
  if (argv[i] === "--repo" && argv[i + 1]) EXTRA_REPOS.push(argv[++i]);
  else if (argv[i] === "--strict-staleness") STRICT_STALENESS = true;
  else if (argv[i] === "--fail-on-instrument") INSTRUMENT_ENFORCED = true;
  else if (argv[i] === "--tree" && argv[i + 1]) ++i;
  else if (argv[i] !== "--repo") {
    console.error(`usage: unknown argument ${argv[i]}`);
    throw new ExitSignal(64);
  }
}

function assistantTexts(path) {
  let raw;
  try { raw = readFileSync(path, "utf8"); }
  catch (e) { fail(`cannot read session file: ${path} (${e.message})`); }
  const texts = [];
  let assistantEntries = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let entry; try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.type !== "message" || entry?.message?.role !== "assistant") continue;
    assistantEntries++;
    const content = entry.message.content;
    let text = "";
    if (typeof content === "string") text = content;
    else if (Array.isArray(content)) {
      text = content.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n");
    }
    if (text) texts.push(text);
  }
  assistantTexts.entries = assistantEntries;
  return texts;
}

function extractLastSchema(texts) {
  for (let i = texts.length - 1; i >= 0; i--) {
    const blocks = [...texts[i].matchAll(/```json\s*([\s\S]*?)```/g)];
    for (let j = blocks.length - 1; j >= 0; j--) {
      let parsed; try { parsed = JSON.parse(blocks[j][1]); } catch { continue; }
      if (parsed && typeof parsed === "object" && ("output_file" in parsed || "gate_evidence" in parsed)) {
        return { schema: parsed, messageIndex: i };
      }
    }
  }
  return null;
}

const texts = assistantTexts(sessionPath);
if (texts.length === 0) {
  // Distinguish "the worker has not finished" from "the worker finished without a
  // result block". The old wording said "no assistant messages found" for both, which
  // is false whenever the session carries assistant entries whose content is only
  // thinking and tool calls — a mid-flight worker, or one that never writes prose.
  // That wording cost real time twice: it reads as a broken validator and sends the
  // reader hunting a bug in this script instead of waiting for the worker.
  // Both branches also name the session. Transcripts are read in a stack, one
  // per worker, and a refusal that prints only the reason leaves the reader
  // rebuilding the command line to learn which session produced it.
  const n = assistantTexts.entries ?? 0;
  fail(
    n === 0
      ? `${sessionPath}: no assistant messages in session (the session may be empty or truncated)`
      : `${sessionPath}: no assistant TEXT yet: ${n} assistant message(s), none carrying a text part ` +
        "— the worker is still mid-flight (thinking and tool calls only), or it finished without prose. " +
        "Re-run when it settles.",
  );
}

const found = extractLastSchema(texts);
if (!found) {
  console.error(`FAIL: ${sessionPath}: no result-schema JSON block found in any assistant message`);
  throw new ExitSignal(2);
}
const { schema } = found;
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok, detail }); };

const { sampleableGate, claimEntries, unsourcedVerifier } = evaluateBlockShape({ schema, REQUIRED, SPECS, STATUSES, check });
const { censusRepoDir, sourceRepos: SOURCE_REPOS } = await evaluateSourceRevision({ schema, check, TREE_ROOT, EXTRA_REPOS, STRICT_STALENESS });

// Claim predictions (`predicts`): an optional per-claim string naming the
// instrument and the observation it makes if the claim holds. The heuristic is
// deliberately lenient — >= 20 characters and one of the markers below (mostly
// words, so matched case-insensitively) — because it gates a WARN, not a
// failure. Presence is instrumented now so coverage is visible; a block written
// before the field existed (or with a weak prediction) stays valid and only
// prints a warning.
const PREDICTS_MARKERS = ["->", "=", "shows", "returns", "exits", "count", "bytes", "lines"];
function predictsOk(p) {
  if (typeof p !== "string" || p.trim().length < 20) return false;
  const lower = p.toLowerCase();
  return PREDICTS_MARKERS.some((m) => (m === "->" || m === "=" ? p.includes(m) : lower.includes(m)));
}
let predictsCovered = 0;
let predictsInvalid = 0;
for (const c of claimEntries) {
  if (!c || typeof c !== "object" || !("predicts" in c)) continue;
  if (predictsOk(c.predicts)) predictsCovered++;
  else predictsInvalid++;
}
const predictsMissing = claimEntries.length - predictsCovered - predictsInvalid;

let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail ? `  (${r.detail})` : ""}`);
  if (!r.ok) failed++;
}
// Gate-evidence sampleability: the sampler re-runs entries shaped
// {cmd, exit_code|exit}; string-shaped entries pass this validator but cannot
// be sampled at all. Instrumented as a WARN so the gap is visible without
// turning previously-valid blocks into failures.
const gateEntries = Array.isArray(schema.gate_evidence) ? schema.gate_evidence : [];
const sampleable = gateEntries.filter(sampleableGate).length;
if (gateEntries.length > 0 && sampleable === 0)
  console.log(`WARN gate-evidence: 0/${gateEntries.length} entries carry {cmd, exit_code} — gate-sampler cannot sample this block`);
else if (sampleable < gateEntries.length)
  console.log(`gate-evidence-sampleable: ${sampleable}/${gateEntries.length}`);

// A sampleable row is credited on two fields the same worker wrote, and what
// would re-run it is this program's sibling. This file runs from copies too, so
// the sibling is tested rather than assumed: when it is absent the rows were
// never executed by anything but their author, and a warning is the only place
// the reader learns that. The parity leg credits the same claim one line later,
// which is why the absence is named instead of being left to the reader.
const samplerGate = join(import.meta.dirname, "gate-sampler.mjs");
if (sampleable > 0 && !existsSync(samplerGate)) {
  console.log(
    `WARN gate-evidence: the sampler is not beside this script (${samplerGate}), so no row's exit was re-run`,
  );
}
failed += evaluatePopulationStamps({ gateEntries, schema, censusRepoDir });
reportRedEvidence({ gateEntries });
failed += reportClaimRowParity({ claimEntries, gateEntries, schema, SOURCE_REPOS });

if (predictsMissing > 0) console.log(`WARN predicts: ${predictsMissing} claim(s) without a prediction`);
if (unsourcedVerifier.length > 0) console.log(`WARN claims-verified-by-names: ${unsourcedVerifier.length} claim(s) whose verified_by names no artifact or command (advisory: the decidable case fails, this residue is the seat's re-derivation job)`);
if (predictsInvalid > 0) console.log(`WARN predicts: ${predictsInvalid} claim(s) carry a prediction failing the heuristic (>=20 chars, one of ${PREDICTS_MARKERS.join(" ")})`);
if (predictsMissing + predictsInvalid > 0) console.log(`predicts-covered: ${predictsCovered}/${claimEntries.length}`);

reportClaimCapability(claimEntries);
failed += reportInstrumentDisclosure(claimEntries, { schema, INSTRUMENT_ENFORCED });

console.log(`\n${failed === 0 ? "RESULT: PASS" : `RESULT: ${failed} check(s) failed`} — worker=${schema.worker} spec=${schema.spec} status=${schema.status}`);
console.log(`output_file: ${schema.output_file}`);
return failed === 0 ? 0 : 1;
}

if (invokedDirectly) {
  process.exit((await runResultCheck(process.argv.slice(2))).code);
}

export { VERIFIER_CLASSES, CLAIM_CLASSES, COUNT_VERBS, DECOMPOSITION_WORDS, CENSUS_SUGGESTION, evaluateClaimCapability, evaluateInstrumentDisclosure, MEASURED_FIGURE_RE } from "./check-result-claims.mjs";
export { evaluateClaimRowParity } from "./check-result-parity.mjs";
