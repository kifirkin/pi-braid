/**
 * dead-code-census test/script graph: the syntactic `.mjs` pass and the
 * path recovery that maps `dist/` path runs back onto workspace sources,
 * including the import-edge collection for every harness file.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve as presolve, sep } from "node:path";
import ts from "typescript";
import { rel } from "./shared.mjs";
import { addEdge } from "./state.mjs";

// ─── test/script graph (.mjs: syntactic, plus dist-path recovery) ───────────

/** try to land a path literal inside a workspace source tree */
export function candidatesFor(root, wsDirs, fromFile, literal) {
  const out = [];
  let cleaned = literal.replace(/^\.\//, "");
  // `../../dist/x.js` and `dist/x.js` both name the build tree; the subject is
  // the source that produced it.
  cleaned = cleaned.replace(/^(\.\.\/)+/, "");
  if (/^(dist|src)\//.test(cleaned))
    cleaned = cleaned.replace(/^(dist|src)\//, "");

  const direct = presolve(dirname(fromFile), literal);
  for (const ext of ["", ".ts", ".js", ".mjs", ".tsx"]) {
    if (existsSync(direct + ext)) out.push(presolve(direct + ext));
  }
  if (/\.js$/.test(direct) && existsSync(direct.replace(/\.js$/, ".ts")))
    out.push(direct.replace(/\.js$/, ".ts"));
  for (const idx of ["index.ts", "index.js", "index.mjs"]) {
    if (existsSync(join(direct, idx))) out.push(join(direct, idx));
  }

  for (const dir of wsDirs) {
    if (!fromFile.startsWith(dir + sep)) continue;
    const asTs = cleaned.replace(/\.js$/, ".ts");
    for (const cand of [
      join(dir, "src", asTs),
      join(dir, asTs),
      join(dir, "src", cleaned),
      join(dir, cleaned),
    ]) {
      if (existsSync(cand) && !cand.includes("/node_modules/")) out.push(cand);
    }
  }
  // repo-relative literal (a check script naming a path it audits)
  const fromRoot = join(root, cleaned);
  if (existsSync(fromRoot) && !fromRoot.includes("/node_modules/"))
    out.push(fromRoot);
  // `..` from a workspace root is the packages/ directory: cross-workspace
  // imports in harnesses are written that way (join(ROOT, "..", "contrib", ...)).
  const fromPackages = join(root, "packages", cleaned);
  if (existsSync(fromPackages) && !fromPackages.includes("/node_modules/"))
    out.push(fromPackages);
  return [...new Set(out.filter((p) => !p.includes("/node_modules/")))];
}

function stringRunLiterals(call) {
  // `join(DIST, "lib", "x.js")` -> "lib/x.js". A single literal beside a
  // computed segment is still a built path: `join(pkgRoot, "x.ts")`.
  const runs = [];
  let cur = [];
  let hasNonLiteral = false;
  for (const a of call.arguments) {
    if (ts.isStringLiteral(a)) cur.push(a.text);
    else {
      hasNonLiteral = true;
      if (cur.length) runs.push(cur);
      cur = [];
    }
  }
  if (cur.length) runs.push(cur);
  const joined = call.arguments
    .filter((a) => ts.isStringLiteral(a))
    .map((a) => a.text);
  if (joined.length > 1) runs.push(joined);
  return runs.filter(
    (r) =>
      r.length > 1 ||
      r[0].includes("/") ||
      (hasNonLiteral && r[0].includes(".")),
  );
}

export function scanHarnessGraph({
  root,
  wsDirs,
  TESTS,
  SCRIPTS,
  WS_PATH_MAP,
  state,
}) {
  const { recovery, unresolvedDynamic } = state;
  for (const f of [...TESTS, ...SCRIPTS]) {
    const text = readFileSync(f, "utf8");
    const kind = f.endsWith(".mjs") ? ts.ScriptKind.JS : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true, kind);
    const literals = [];
    const barePathLiterals = [];
    const visit = (node) => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const m = node.moduleSpecifier;
        if (m && ts.isStringLiteral(m))
          literals.push({ spec: m.text, kind: "import" });
      }
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const name = ts.isIdentifier(callee)
          ? callee.text
          : ts.isPropertyAccessExpression(callee)
            ? callee.name.text
            : "";
        const isImport = callee.kind === ts.SyntaxKind.ImportKeyword;
        const first = node.arguments[0];
        if (
          (isImport || name === "require") &&
          first &&
          ts.isStringLiteral(first)
        ) {
          literals.push({ spec: first.text, kind: "dynamicLiteral" });
        } else if (name === "join" || name === "resolve") {
          for (const run of stringRunLiterals(node))
            literals.push({ spec: run.join("/"), kind: "distPathRun" });
        }
      }
      if (
        ts.isStringLiteral(node) &&
        /\.(ts|js)$/.test(node.text) &&
        !node.text.startsWith(".")
      ) {
        barePathLiterals.push(node.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    for (const { spec, kind: how } of literals) {
      const mapped = WS_PATH_MAP[spec];
      if (mapped) {
        for (const m of mapped) addEdge(state, f, m);
        recovery[how]++;
        continue;
      }
      const landed = candidatesFor(root, wsDirs, f, spec);
      if (landed.length) {
        for (const l of landed) addEdge(state, f, l);
        recovery[how]++;
      } else if (how !== "import" && /\.(ts|js|mjs|cjs)$/.test(spec)) {
        // Only module-shaped paths are a blind spot. A temp-dir name from
        // join(tmpdir(), "x-") is not a module nobody can see, it is not a module.
        unresolvedDynamic.push({ from: rel(root, f), snippet: spec, how });
      }
    }

    // Last recovery class: a path literal that names an existing file. No
    // basename guessing: a bare basename is not a module reference, it is a
    // string some table happens to carry.
    for (const lit of new Set(barePathLiterals)) {
      if (!lit.includes("/")) continue;
      const landed = candidatesFor(root, wsDirs, f, lit);
      if (landed.length) {
        for (const l of landed) addEdge(state, f, l);
        recovery.pathLiteral++;
      }
    }
  }
}
