/**
 * dead-code-census buckets: per-file production buckets (unreachable,
 * test-only, transitively dead, live), per-workspace LOC totals and dead
 * shares, and the per-workspace symbol counts.
 */
import { resolve as presolve } from "node:path";
import {
  WORKSPACES,
  isScriptPath,
  isTestPath,
  lineCount,
  rel,
  unique,
} from "./shared.mjs";

// ─── buckets ────────────────────────────────────────────────────────────────

export function collectBuckets({
  root,
  PROD,
  TESTS,
  SCRIPTS,
  reachableProd,
  reachableAll,
  importers,
  commandRoots,
  state,
}) {
  const { publicUncalled, deadExports, deadSymbols, testHooks } = state;

  // Production code only. Test and script harnesses are the instrument, not the
  // subject: counting them as TEST-ONLY files would report 200k LOC of tests as
  // a finding and bury the production number that matters.
  const measured = unique(PROD).map((f) => ({
    abs: presolve(f),
    rel: rel(root, f),
    loc: lineCount(f),
  }));
  const harness = unique([...TESTS, ...SCRIPTS]).map((f) => ({
    abs: presolve(f),
    rel: rel(root, f),
    loc: lineCount(f),
  }));

  const commandSet = new Set(commandRoots.map((p) => presolve(p)));

  const buckets = { unreachable: [], testOnly: [], transitive: [], live: [] };

  for (const f of measured) {
    if (reachableProd.has(f.abs)) {
      buckets.live.push(f);
      continue;
    }
    if (reachableAll.has(f.abs)) {
      const via = [...(importers.get(f.abs) ?? [])]
        .map((p) => rel(root, p))
        .filter(
          (p) => isTestPath(p) || isScriptPath(p) || p.startsWith("scripts/"),
        );
      if (commandSet.has(f.abs))
        via.unshift("(declared command in a package.json script)");
      buckets.testOnly.push({ ...f, via });
      continue;
    }
    const imps = [...(importers.get(f.abs) ?? [])].map((p) => p);
    const deadImps = imps.filter(
      (p) => !reachableAll.has(p) && !reachableProd.has(p),
    );
    if (imps.length === 0) buckets.unreachable.push({ ...f, importers: [] });
    else
      buckets.transitive.push({
        ...f,
        importers: imps.map((p) => rel(root, p)),
        deadImporters: deadImps.map((p) => rel(root, p)),
      });
  }

  const wsOf = (p) =>
    WORKSPACES.find((w) => p === w || p.startsWith(w + "/")) ?? "scripts/";
  const wsTotal = new Map();
  for (const w of WORKSPACES) wsTotal.set(w, { files: 0, loc: 0 });
  wsTotal.set("scripts/", { files: 0, loc: 0 });
  for (const f of measured) {
    const w = wsOf(f.rel);
    const t = wsTotal.get(w);
    t.files++;
    t.loc += f.loc;
  }
  const wsBucket = new Map();
  const bump = (w, bucket, f) => {
    if (!wsBucket.has(w))
      wsBucket.set(w, { unreachable: 0, testOnly: 0, transitive: 0 });
    wsBucket.get(w)[bucket] += f.loc;
  };
  for (const f of buckets.unreachable) bump(wsOf(f.rel), "unreachable", f);
  for (const f of buckets.testOnly) bump(wsOf(f.rel), "testOnly", f);
  for (const f of buckets.transitive) bump(wsOf(f.rel), "transitive", f);

  const wsSymbols = new Map();
  const symBump = (w, k) => {
    if (!wsSymbols.has(w))
      wsSymbols.set(w, {
        publicUncalled: 0,
        publicUncalledLoc: 0,
        deadExportKeyword: 0,
        deadSymbols: 0,
        testHooks: 0,
      });
    wsSymbols.get(w)[k]++;
  };
  for (const e of publicUncalled) {
    symBump(wsOf(rel(root, e.file)), "publicUncalled");
    wsSymbols.get(wsOf(rel(root, e.file))).publicUncalledLoc += e.loc;
  }
  for (const e of deadExports)
    symBump(wsOf(rel(root, e.file)), "deadExportKeyword");
  for (const e of deadSymbols) symBump(wsOf(rel(root, e.file)), "deadSymbols");
  for (const e of testHooks) symBump(wsOf(rel(root, e.file)), "testHooks");

  const pubLoc = publicUncalled.reduce((a, e) => a + e.loc, 0);

  return { measured, harness, buckets, wsTotal, wsBucket, wsSymbols, pubLoc };
}
