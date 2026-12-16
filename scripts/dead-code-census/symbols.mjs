/**
 * dead-code-census symbol analysis: production and harness import maps,
 * exported symbol spans, own-file reference counts and the classification
 * of exported symbols into public-but-uncalled, dead export keyword,
 * never-referenced and test-hook findings.
 */
import { readFileSync } from "node:fs";
import { resolve as presolve } from "node:path";
import ts from "typescript";
import { candidatesFor } from "./harness-graph.mjs";
import { recordInto } from "./state.mjs";

// ─── symbol analysis over the production program ────────────────────────────

export function analyzeSymbols({
  root,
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
}) {
  const prodImports = state.prodImports; // file -> Set(name | "*")
  const harnessImports = state.harnessImports;

  for (const f of PROD) {
    const sf = sfCache.get(presolve(f));
    if (!sf) continue;
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st) && st.importClause) {
        const target = resolveSpec(st.moduleSpecifier.text, f);
        if (!target) continue;
        const clause = st.importClause;
        if (clause.name) recordInto(prodImports, target, "default");
        const nb = clause.namedBindings;
        if (nb && ts.isNamespaceImport(nb))
          recordInto(prodImports, target, "*");
        else if (nb)
          for (const s of nb.elements)
            recordInto(prodImports, target, (s.propertyName ?? s.name).text);
      } else if (ts.isExportDeclaration(st) && st.moduleSpecifier) {
        const target = resolveSpec(st.moduleSpecifier.text, f);
        if (!target) continue;
        if (!st.exportClause) recordInto(prodImports, target, "*");
        else if (ts.isNamespaceExport(st.exportClause))
          recordInto(prodImports, target, "*");
        else
          for (const s of st.exportClause.elements)
            recordInto(prodImports, target, (s.propertyName ?? s.name).text);
      }
    }
  }
  for (const f of [...TESTS, ...SCRIPTS]) {
    const text = readFileSync(f, "utf8");
    const sf = ts.createSourceFile(
      f,
      text,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.JS,
    );
    const landFor = (spec) =>
      spec.startsWith(".") || !WS_PATH_MAP[spec]
        ? candidatesFor(root, wsDirs, f, spec)
        : WS_PATH_MAP[spec];
    for (const st of sf.statements) {
      if (!ts.isImportDeclaration(st) || !st.importClause) continue;
      const clause = st.importClause;
      for (const t of landFor(st.moduleSpecifier.text) ?? []) {
        if (clause.name) recordInto(harnessImports, t, "default");
        const nb = clause.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) recordInto(harnessImports, t, "*");
        else if (nb)
          for (const e of nb.elements)
            recordInto(harnessImports, t, (e.propertyName ?? e.name).text);
      }
    }
    // `const { a, b } = await import(join(DIST, ...))` — the house style for
    // loading built output. Record the destructured names as imports.
    const visit = (node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isObjectBindingPattern(node.name) &&
        node.initializer
      ) {
        let call = node.initializer;
        if (ts.isAwaitExpression(call)) call = call.expression;
        if (
          ts.isCallExpression(call) &&
          call.expression.kind === ts.SyntaxKind.ImportKeyword &&
          call.arguments[0] &&
          ts.isStringLiteral(call.arguments[0])
        ) {
          const landed = candidatesFor(root, wsDirs, f, call.arguments[0].text);
          for (const t of landed) {
            for (const el of node.name.elements)
              recordInto(
                harnessImports,
                t,
                (el.propertyName ?? el.name).getText(sf),
              );
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  /** exported symbols of a file, with their declaration span */
  function exportsOf(file) {
    const sf = sfCache.get(presolve(file));
    if (!sf) return [];
    const modSymbol = checker.getSymbolAtLocation(sf);
    if (!modSymbol) return [];
    const out = [];
    for (const s of checker.getExportsOfModule(modSymbol)) {
      const decls = s.getDeclarations() ?? [];
      let start = 0;
      let end = 0;
      for (const d of decls) {
        start = d.getStart(sf);
        end = d.getEnd();
        break;
      }
      const name = s.getName();
      out.push({
        name,
        file,
        line: sf.getLineAndCharacterOfPosition(start).line + 1,
        loc: Math.max(
          1,
          sf.getLineAndCharacterOfPosition(end).line -
            sf.getLineAndCharacterOfPosition(start).line +
            1,
        ),
      });
    }
    return out;
  }

  const ENTRY_SET = new Set(prodRoots.map((p) => presolve(p)));
  const API_SET = new Set(API_ENTRIES.map((p) => presolve(p)));

  // own-file reference counts, one checker pass per file that has candidates
  function ownFileRefs(file, wantedNames) {
    const sf = sfCache.get(presolve(file));
    if (!sf) return new Map();
    const counts = new Map();
    const targetNames = new Set(wantedNames);
    const visit = (node) => {
      if (ts.isIdentifier(node) && targetNames.has(node.text)) {
        const sym = checker.getSymbolAtLocation(node);
        if (sym)
          counts.set(sym.getName(), (counts.get(sym.getName()) ?? 0) + 1);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return counts;
  }

  const { deadExports, deadSymbols, publicUncalled, testHooks } = state;

  for (const f of PROD) {
    if (!reachableProd.has(presolve(f))) continue;
    const exps = exportsOf(f);
    if (!exps.length) continue;
    const byProd = prodImports.get(presolve(f)) ?? new Set();
    const byHarness = harnessImports.get(presolve(f)) ?? new Set();
    const isApi = API_SET.has(presolve(f));
    const isEntry = ENTRY_SET.has(presolve(f));
    const candidates = exps.filter(
      (e) => !(byProd.has("*") || byProd.has(e.name)),
    );
    if (!candidates.length) continue;
    const counts = ownFileRefs(
      f,
      candidates.map((e) => e.name),
    );
    for (const e of candidates) {
      const row = { ...e, ownRefs: (counts.get(e.name) ?? 0) - 1 };
      if (isApi) {
        publicUncalled.push(row);
        continue;
      }
      // An extension entry's default export is the handle the harness takes by
      // name; the loader is the caller, not an import statement.
      if (isEntry && (e.name === "default" || e.name === "*default*")) continue;
      if (byHarness.has("*") || byHarness.has(e.name)) {
        testHooks.push(row);
        continue;
      }
      if (row.ownRefs > 0) deadExports.push(row);
      else deadSymbols.push(row);
    }
  }
}
