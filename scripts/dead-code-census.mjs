#!/usr/bin/env node
/**
 * Dead-code census for the braid package family.
 *
 * Every number in the dead-code audit under docs/ comes from this script.
 *
 *   node scripts/dead-code-census.mjs           # report-shaped tables
 *   node scripts/dead-code-census.mjs --json    # machine-readable
 *   node scripts/dead-code-census.mjs --why PATH  # entry-path explanation for one file
 *
 * Why it is not knip: knip's "unused files" mixes three different things, and
 * its "unused exports" is dominated by the `export` keyword sitting on symbols
 * a file already uses itself. Bucket 4 of the brief (PUBLIC-BUT-UNCALLED) is
 * invisible to knip entirely because it is not a reachability question.
 *
 * The instrument is TypeScript's own resolver: one program over every
 * production .ts file in the five workspaces, edges resolved with
 * ts.resolveModuleName, plus a syntactic pass over .mjs test/script harnesses.
 *
 * Entry points are read from package.json (`pi.extensions`, `main`, `exports`,
 * `bin`) and from test/script directories. Nothing else is an entry: that is
 * the whole point, because "reachable from a test" is the bucket the brief
 * asks to keep separate.
 *
 * Test harnesses in this repo load the BUILT tree (`join(DIST, "lib", ...)`),
 * not source, so a plain import graph cannot see their edges. The .mjs pass
 * recovers those by concatenating runs of literal path segments out of
 * join()/resolve() calls and mapping dist/ back onto src/. Edges it cannot
 * recover are counted and listed rather than silently dropped.
 */

import { resolve as presolve } from "node:path";
import { collectBuckets } from "./dead-code-census/buckets.mjs";
import { scanHarnessGraph } from "./dead-code-census/harness-graph.mjs";
import {
  collectCommandRoots,
  collectEntriesInfo,
  collectFileInventory,
} from "./dead-code-census/inventory.mjs";
import {
  buildProdGraph,
  createResolver,
} from "./dead-code-census/prod-graph.mjs";
import { analyzeReachability } from "./dead-code-census/reachability.mjs";
import {
  buildPayload,
  gitRevision,
  reportTable,
  reportWhy,
  selectAuditDoc,
} from "./dead-code-census/report.mjs";
import { createState } from "./dead-code-census/state.mjs";
import { analyzeSymbols } from "./dead-code-census/symbols.mjs";

const ROOT = presolve(import.meta.dirname, "..");
const ARGV = process.argv.slice(2);
const JSON_OUT = ARGV.includes("--json");
const WHY = ARGV.includes("--why") ? ARGV[ARGV.indexOf("--why") + 1] : null;

// ─── entries ────────────────────────────────────────────────────────────────

const { wsDirs, PROD_ENTRIES, API_ENTRIES, WS_PATH_MAP } =
  collectEntriesInfo(ROOT);

// ─── resolver options ───────────────────────────────────────────────────────

const { compilerOptions, resolveSpec } = createResolver(ROOT, WS_PATH_MAP);

// ─── file inventory ─────────────────────────────────────────────────────────

const { PROD, TESTS, SCRIPTS } = collectFileInventory(ROOT, wsDirs);

// ─── production graph (TypeScript resolver) ─────────────────────────────────

const state = createState();
const { checker, sfCache } = buildProdGraph({
  PROD,
  compilerOptions,
  resolveSpec,
  state,
});

// ─── test/script graph (.mjs: syntactic, plus dist-path recovery) ───────────

scanHarnessGraph({ root: ROOT, wsDirs, TESTS, SCRIPTS, WS_PATH_MAP, state });

// ─── reachability ───────────────────────────────────────────────────────────

const allCommandRoots = collectCommandRoots(ROOT);
const {
  prodRoots,
  commandRoots,
  testRoots,
  all,
  reachableProd,
  reachableAll,
  importers,
} = analyzeReachability({
  root: ROOT,
  PROD_ENTRIES,
  TESTS,
  SCRIPTS,
  allCommandRoots,
  state,
});

// ─── symbol analysis over the production program ────────────────────────────

analyzeSymbols({
  root: ROOT,
  wsDirs,
  PROD,
  TESTS,
  SCRIPTS,
  WS_PATH_MAP,
  sfCache,
  checker,
  resolveSpec,
  reachableProd,
  API_ENTRIES,
  prodRoots,
  state,
});

// ─── buckets ────────────────────────────────────────────────────────────────

const { measured, harness, buckets, wsTotal, wsBucket, wsSymbols, pubLoc } =
  collectBuckets({
    root: ROOT,
    PROD,
    TESTS,
    SCRIPTS,
    reachableProd,
    reachableAll,
    importers,
    commandRoots,
    state,
  });

// ─── output ─────────────────────────────────────────────────────────────────

const rev = gitRevision(ROOT);
const AUDIT_DOC = selectAuditDoc(ROOT);
const payload = buildPayload({
  root: ROOT,
  rev,
  AUDIT_DOC,
  prodRoots,
  testRoots,
  measured,
  PROD,
  TESTS,
  SCRIPTS,
  harness,
  buckets,
  state,
  wsTotal,
  wsBucket,
  wsSymbols,
  pubLoc,
});

if (WHY) {
  reportWhy({ WHY, root: ROOT, all, reachableProd, reachableAll, importers });
}

if (JSON_OUT) {
  console.log(JSON.stringify(payload, null, 2));
  process.exit(0);
}

reportTable({
  root: ROOT,
  rev,
  prodRoots,
  testRoots,
  payload,
  wsTotal,
  wsSymbols,
  buckets,
  state,
  harness,
  pubLoc,
});
