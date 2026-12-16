/**
 * dead-code-census report: repository revision and audit-doc selection,
 * the JSON payload, the `--why` entry-path explanation and the report-shaped
 * tables.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve as presolve } from "node:path";
import { WORKSPACES, lineCount, rel } from "./shared.mjs";

// ─── output ─────────────────────────────────────────────────────────────────

export function gitRevision(root) {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
  } catch {
    return "unknown";
  }
}

// The audit this census is generated for: the newest dated one in docs/. Naming a
// dated file here would put a change-history date in a string literal, which the
// placement rule refuses (and the audit doc's own name is the only place the date
// belongs); the directory decides instead.
export function selectAuditDoc(root) {
  try {
    const found = readdirSync(join(root, "docs"))
      .filter((f) => f.startsWith("DEAD-CODE-AUDIT-") && f.endsWith(".md"))
      .sort()
      .pop();
    return found ? `docs/${found}` : "docs/DEAD-CODE-AUDIT.md";
  } catch {
    return "docs/DEAD-CODE-AUDIT.md";
  }
}

export function buildPayload({
  root,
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
}) {
  const { publicUncalled, deadExports, deadSymbols, testHooks } = state;
  const { unresolvedDynamic, recovery } = state;

  const payload = {
    revision: rev,
    generatedFor: AUDIT_DOC,
    entries: {
      prod: prodRoots.map((p) => rel(root, p)),
      test: testRoots.length,
    },
    totals: {
      files: measured.length,
      loc: measured.reduce((a, f) => a + f.loc, 0),
      prodFiles: PROD.length,
      testFiles: TESTS.length,
      scriptFiles: SCRIPTS.length,
      harnessFiles: harness.length,
      harnessLoc: harness.reduce((a, f) => a + f.loc, 0),
    },
    buckets: {
      unreachable: {
        files: buckets.unreachable.length,
        loc: buckets.unreachable.reduce((a, f) => a + f.loc, 0),
      },
      testOnly: {
        files: buckets.testOnly.length,
        loc: buckets.testOnly.reduce((a, f) => a + f.loc, 0),
      },
      transitive: {
        files: buckets.transitive.length,
        loc: buckets.transitive.reduce((a, f) => a + f.loc, 0),
      },
    },
    publicUncalled: { symbols: publicUncalled.length, loc: pubLoc },
    testHooks: {
      symbols: testHooks.length,
      loc: testHooks.reduce((a, e) => a + e.loc, 0),
    },
    exportHygiene: {
      deadExportKeyword: deadExports.length,
      deadSymbols: deadSymbols.length,
    },
    dynamicUnresolved: unresolvedDynamic.length,
    recovery,
    perWorkspace: {},
    detail: buckets,
    symbols: { publicUncalled, deadExports, deadSymbols, testHooks },
    unresolvedDynamic,
  };

  for (const [w, t] of wsTotal) {
    const b = wsBucket.get(w) ?? {
      unreachable: 0,
      testOnly: 0,
      transitive: 0,
    };
    const dead = b.unreachable + b.testOnly + b.transitive;
    payload.perWorkspace[w] = {
      ...t,
      ...b,
      dead,
      deadPct: t.loc ? +((dead / t.loc) * 100).toFixed(2) : 0,
      symbols: wsSymbols.get(w) ?? {},
    };
  }

  return payload;
}

export function reportWhy({
  WHY,
  root,
  all,
  reachableProd,
  reachableAll,
  importers,
}) {
  const target = presolve(WHY.startsWith("/") ? WHY : join(root, WHY));
  const chain = [];
  let cur = target;
  const parent = all.parent;
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    chain.unshift(rel(root, cur));
    cur = parent.get(cur);
  }
  const inProd = reachableProd.has(target);
  const inAll = reachableAll.has(target);
  console.log(`\n${rel(root, target)}`);
  console.log(`  loc: ${existsSync(target) ? lineCount(target) : "n/a"}`);
  console.log(`  prod-reachable: ${inProd}   test/script-reachable: ${inAll}`);
  console.log(
    `  importers: ${[...(importers.get(target) ?? [])].map((p) => rel(root, p)).join(", ") || "(none)"}`,
  );
  console.log(`  path from entry: ${inAll ? chain.join(" -> ") : "(none)"}`);
  process.exit(0);
}

export function reportTable({
  root,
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
}) {
  const { publicUncalled, deadExports, deadSymbols, testHooks } = state;
  const { unresolvedDynamic, recovery } = state;

  const pad = (s, n) => String(s).padEnd(n);
  const lpad = (s, n) => String(s).padStart(n);
  const pct = (a, b) => (b ? ((a / b) * 100).toFixed(1) : "0.0");

  const out = [];
  out.push(
    `braid dead-code census   rev ${rev}   entries: ${prodRoots.length} prod, ${testRoots.length} test/script`,
  );
  out.push("");
  out.push(
    `${pad("workspace", 20)}${lpad("files", 7)}${lpad("LOC", 9)}${lpad("UNREACH", 9)}${lpad("TEST-ONLY", 11)}${lpad("TRANS-DEAD", 12)}${lpad("dead", 8)}${lpad("dead%", 7)}`,
  );
  for (const [w, t] of wsTotal) {
    const p = payload.perWorkspace[w];
    out.push(
      pad(w, 20) +
        lpad(t.files, 7) +
        lpad(t.loc, 9) +
        lpad(p.unreachable, 9) +
        lpad(p.testOnly, 11) +
        lpad(p.transitive, 12) +
        lpad(p.dead, 8) +
        lpad(p.deadPct + "%", 7),
    );
  }
  const T = payload.totals;
  const B = payload.buckets;
  out.push(
    pad("TOTAL", 20) +
      lpad(T.files, 7) +
      lpad(T.loc, 9) +
      lpad(B.unreachable.loc, 9) +
      lpad(B.testOnly.loc, 11) +
      lpad(B.transitive.loc, 12) +
      lpad(B.unreachable.loc + B.testOnly.loc + B.transitive.loc, 8) +
      lpad(
        pct(B.unreachable.loc + B.testOnly.loc + B.transitive.loc, T.loc) + "%",
        7,
      ),
  );
  out.push("");
  out.push(
    `PUBLIC-BUT-UNCALLED (not dead, maintenance surface): ${publicUncalled.length} symbols, ${pubLoc} LOC`,
  );
  out.push(
    `test-hook exports (imported by a harness only, alive for tests): ${testHooks.length} symbols`,
  );
  out.push(
    `dead \`export\` keyword inside live files: ${deadExports.length} symbols`,
  );
  out.push(
    `symbols referenced nowhere at all inside live files: ${deadSymbols.length}`,
  );
  out.push(
    `test/script harness files (measured, not bucketed): ${harness.length} files, ${harness.reduce((a, f) => a + f.loc, 0)} LOC`,
  );
  out.push(`harness edges recovered: ${JSON.stringify(recovery)}`);
  out.push(
    `dynamic edges the .mjs pass could not resolve: ${unresolvedDynamic.length}`,
  );
  out.push("");
  out.push("symbol findings by workspace");
  for (const w of [...WORKSPACES, "scripts/"]) {
    const s = wsSymbols.get(w);
    if (!s) continue;
    out.push(
      `  ${pad(w, 20)} public-uncalled ${lpad(s.publicUncalled, 4)} (${s.publicUncalledLoc} LOC)   test-hooks ${lpad(s.testHooks, 4)}   dead-export-keyword ${lpad(s.deadExportKeyword, 4)}   never-referenced ${lpad(s.deadSymbols, 3)}`,
    );
  }
  out.push("");

  const section = (title, rows, render) => {
    out.push(
      `${title} (${rows.length} files, ${rows.reduce((a, f) => a + f.loc, 0)} LOC)`,
    );
    if (!rows.length) out.push("  (none)");
    for (const f of rows.sort((a, b) => b.loc - a.loc))
      out.push("  " + render(f));
    out.push("");
  };

  section(
    "UNREACHABLE - no importer anywhere",
    buckets.unreachable,
    (f) => `${lpad(f.loc, 5)}  ${f.rel}`,
  );
  section(
    "TEST-ONLY - reachable only from test/script harnesses",
    buckets.testOnly,
    (f) => `${lpad(f.loc, 5)}  ${f.rel}   <- ${f.via.join(", ")}`,
  );
  section(
    "TRANSITIVELY DEAD - only dead parents import it",
    buckets.transitive,
    (f) => `${lpad(f.loc, 5)}  ${f.rel}   <- ${f.deadImporters.join(", ")}`,
  );

  out.push(
    `PUBLIC-BUT-UNCALLED line items (${publicUncalled.length} symbols, ${pubLoc} LOC)`,
  );
  if (!publicUncalled.length) out.push("  (none)");
  for (const e of publicUncalled.sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line,
  )) {
    out.push(`  ${lpad(e.loc, 4)}  ${rel(root, e.file)}:${e.line}  ${e.name}`);
  }
  out.push("");
  out.push(
    `dead \`export\` keyword, symbol used only inside its own file (${deadExports.length})`,
  );
  for (const e of deadExports.sort((a, b) => b.loc - a.loc).slice(0, 40)) {
    out.push(
      `  ${rel(root, e.file)}:${e.line}  ${e.name}  (own-file refs: ${e.ownRefs})`,
    );
  }
  if (deadExports.length > 40)
    out.push(`  ... ${deadExports.length - 40} more`);
  out.push("");
  out.push(`symbols referenced nowhere at all (${deadSymbols.length})`);
  for (const e of deadSymbols.sort((a, b) => b.loc - a.loc))
    out.push(`  ${lpad(e.loc, 4)}  ${rel(root, e.file)}:${e.line}  ${e.name}`);
  out.push("");
  if (unresolvedDynamic.length) {
    out.push(`dynamic edges not resolved (${unresolvedDynamic.length})`);
    for (const d of unresolvedDynamic)
      out.push(`  ${d.from}  ::  ${d.snippet}`);
    out.push("");
  }

  console.log(out.join("\n"));
}
