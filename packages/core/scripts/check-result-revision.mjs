/**
 * check-result-revision.mjs: source attestation for the result gate: tree
 * digests and source_revision resolution against the searchable repositories.
 */
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// ── Tree attestation ────────────────────────────────────────────────────────
// A close that ran in a tree with no repository has no revision to name. The
// field accepts `tree:<64 hex>` instead: the digest of what the tree holds,
// recomputed here, so the block attests content the gate can see rather than a
// sha the worker asserted. The algorithm lives in its own module so the fixture
// and this gate hash the same bytes instead of two copies of a format.
const TREE_DIGEST_MODULE = join(import.meta.dirname, "tree-digest.mjs");
const TREE_REVISION_RE = /^tree:([0-9a-f]{64})$/i;

/** A path a transcript prints, shortened the way the repository labels are. */
const shortenHome = (p) => resolve(p).replace(homedir(), "~");

/**
 * The tree's digest, or the reason it could not be read.
 *
 * Loaded lazily and reported rather than thrown: this file runs on its own from a
 * copy outside any checkout, a shape the close-gate fixture exercises, and a
 * static import of a sibling would kill that copy at load. The revision path
 * never asks this question, so it never pays for the answer.
 *
 * @param {string} root
 * @returns {Promise<{ digest?: string, files?: number, error?: string }>}
 */
async function readTree(root) {
  if (!existsSync(TREE_DIGEST_MODULE)) {
    return { error: `the digest module is not beside this script (${shortenHome(TREE_DIGEST_MODULE)})` };
  }
  try {
    const { digestLines, treeEntries } = await import(pathToFileURL(TREE_DIGEST_MODULE).href);
    const entries = treeEntries(root);
    return { digest: digestLines(entries), files: entries.length };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export async function evaluateSourceRevision({ schema, check, TREE_ROOT, EXTRA_REPOS, STRICT_STALENESS }) {
// Source revision (stale-ground mechanism): the block names the revision its
// evidence was read or built at, so the figures in the artifact can be traced to
// the tree that produced them. Missing or malformed is a structural failure; a
// well-formed sha that no known repo can resolve is a warning, because a seat run
// from an unrelated CWD must still accept a valid result.
const SOURCE_REVISION_RE = /^[0-9a-f]{7,40}$/i;
// The repositories a revision may live in, in the order they are tried, each with
// the label a WARN prints. The set is data: a checkout cannot know where a machine
// keeps its other checkouts, and a repository's own default that names one machine's
// private tree is a clone that resolves nothing.
//
//   --repo <path>            the caller's own answer, tried first
//   BRAID_GATE_REPOS         colon-separated; the machine's list, supplied by the
//                            forwarder that keeps an old command working
//   $PWD                     the close usually runs where the work ran
//   this file's own checkout  so a gate invoked from inside a checkout resolves that
//                            checkout without being told
const SOURCE_REPOS = (() => {
  const repos = [];
  const seen = new Set();
  const add = (label, dir) => {
    const full = resolve(dir);
    if (seen.has(full)) return;
    seen.add(full);
    repos.push([label, full]);
  };
  for (const dir of EXTRA_REPOS) add(shortenHome(dir), dir);
  for (const dir of (process.env.BRAID_GATE_REPOS ?? "").split(":")) {
    if (dir.trim() !== "") add(shortenHome(dir.trim()), dir.trim());
  }
  add("$PWD", process.cwd());
  const own = spawnSync("git", ["-C", import.meta.dirname, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
  });
  if (own.status === 0 && own.stdout.trim() !== "") add("this checkout", own.stdout.trim());
  return repos;
})();
// Set when source_revision resolves: the census check below must read the repo
// that owns the stamped revision, and `--repo pi-braid` is a label, not a path.
let censusRepoDir = null;
const rawRevision = schema.source_revision;
const sourceRevision = typeof rawRevision === "string" ? rawRevision.trim() : "";
// A tree with no repository has no revision to name, so the content is the
// attestation: the block carries the digest the tree had when the evidence was
// read, and the gate recomputes it. A byte written afterwards moves the digest,
// which is the same staleness read this field exists for, taken on the tree
// itself rather than on a commit that no longer matches it.
const treeAttestation = TREE_REVISION_RE.exec(sourceRevision);
if (treeAttestation !== null) {
  const attested = treeAttestation[1].toLowerCase();
  const read = await readTree(TREE_ROOT);
  const actual = read.digest ?? null;
  const same = actual !== null && actual === attested;
  const where = shortenHome(TREE_ROOT);
  check(
    "source-revision",
    same,
    read.error !== undefined
      ? `cannot attest the tree at ${where}: ${read.error}`
      : same
        ? `tree:${actual} matches ${read.files} file(s) at ${where}`
        : `the tree at ${where} no longer hashes to the value in the block: the block attests tree:${attested}, ` +
          `the tree is tree:${actual} (${read.files} file(s)) - the evidence predates the last change, ` +
          "so re-read it and take the digest again with --print-tree-digest",
  );
} else if (!SOURCE_REVISION_RE.test(sourceRevision)) {
  const detail =
    sourceRevision === ""
      ? "missing or empty - expected a 7-40 hex sha or tree:<64 hex> (--print-tree-digest prints the tree's digest)"
      : `no accepted form: ${String(rawRevision).slice(0, 40)} - expected a 7-40 hex sha that resolves in a repository the gate can see, ` +
        `or tree:<64 hex> equal to the digest of ${shortenHome(TREE_ROOT)} (--print-tree-digest prints it)`;
  check("source-revision", false, detail);
} else {
  const tried = [];
  const seenDirs = new Set();
  let resolvedIn = null;
  let resolvedDir = null;
  censusRepoDir = null;
  for (const [label, dir] of SOURCE_REPOS) {
    if (seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    tried.push(label);
    const r = spawnSync("git", ["-C", dir, "cat-file", "-e", `${sourceRevision}^{commit}`], { encoding: "utf8" });
    if (r.status === 0) {
      resolvedIn = label;
      resolvedDir = dir;
      censusRepoDir = dir;
      break;
    }
  }
  // Resolution is the rule, not the shape. A revision no repository holds
  // cannot attest the tree its evidence was read at: the block's figures are
  // then traceable to nothing, and accepting it on 7-to-40 hex characters is an
  // acceptance of the only thing a forger has to get right. The remedy is named
  // because the common cause is a real revision in a repository the gate was not
  // told about, not a fabricated one.
  check(
    "source-revision",
    resolvedIn !== null,
    resolvedIn !== null
      ? `resolved in ${resolvedIn}`
      : `unresolved: no repository the gate searched holds ${sourceRevision} (tried ${tried.join(", ")}), ` +
        "and a revision that does not exist cannot attest the tree its evidence was read at — " +
        "pass --repo <path> for the repository it lives in",
  );

  // A revision that RESOLVES can still be one the tree has moved past, and an
  // artifact whose ground moved is then consumed as if nothing had changed.
  // Report-only by default: the drift is named in the close transcript so the
  // seat sees what moved without every existing close turning red. Pass
  // --strict-staleness (for impl/verify closes) to make drift a failure.
  const stalenessGate = join(import.meta.dirname, "check-artifact-staleness.mjs");
  if (resolvedDir && !existsSync(stalenessGate)) {
    // The pair is one unit in this repository; a lone copy of this file has no
    // freshness read at all, and a skipped read that says nothing reads as a pass.
    console.log(
      `WARN source-revision-freshness: the sibling gate is not beside this script (${stalenessGate}), so the freshness read did not run`,
    );
  }
  if (resolvedDir && existsSync(stalenessGate)) {
    const args = [stalenessGate, "--repo", resolvedDir, "--revision", sourceRevision];
    if (STRICT_STALENESS) args.push("--strict");
    const s = spawnSync(process.execPath, args, { encoding: "utf8" });
    const lines = `${s.stdout ?? ""}${s.stderr ?? ""}`.trim().split("\n").filter(Boolean);
    const verdict = (lines.at(-1) ?? "(no output)").slice(0, 180);
    const moved = lines.find((l) => l.includes("file(s) since"))?.trim() ?? "";
    if (s.status === 0) {
      check("source-revision-freshness", true, moved.replace(/^\s*/, "") || verdict);
    } else if (s.status === 1 && !STRICT_STALENESS) {
      // Exit 1 with --strict off means the revision is not an ancestor of HEAD.
      // At close time that is the NORMAL shape: a block names its own commit,
      // which is not in HEAD until it is merged. Report-only mode therefore
      // passes with the fact stated, and --strict-staleness is the seat's
      // instrument for consuming an artifact as evidence after its revision
      // was expected to land.
      check("source-revision-freshness", true, `unmerged or foreign revision (report-only): ${verdict}`.slice(0, 200));
    } else {
      const failed = lines.filter((l) => l.startsWith("FAIL"));
      check("source-revision-freshness", false, `${failed.at(-1) ?? verdict}`.slice(0, 200));
    }
  }
}

return { censusRepoDir, sourceRepos: SOURCE_REPOS };
}

export { readTree, shortenHome };
