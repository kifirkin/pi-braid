/**
 * dead-code-census production graph: TypeScript resolver options and
 * host, the module-specifier resolver, and the directed edge graph over
 * production `.ts` files built by TypeScript's own resolver.
 */
import { readFileSync } from "node:fs";
import { resolve as presolve } from "node:path";
import ts from "typescript";
import { addEdge } from "./state.mjs";

// ─── resolver options ───────────────────────────────────────────────────────

export function createResolver(root, wsPathMap) {
  const compilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    noEmit: true,
    skipLibCheck: true,
    strict: true,
    baseUrl: root,
    paths: wsPathMap,
    types: ["node"],
    allowJs: false,
  };

  const host = ts.createCompilerHost(compilerOptions, true);

  function resolveSpec(spec, fromFile) {
    if (spec.startsWith("node:")) return null;
    const r = ts.resolveModuleName(
      spec,
      fromFile,
      compilerOptions,
      host,
    ).resolvedModule;
    if (!r) return null;
    const f = presolve(r.resolvedFileName);
    return f.includes("/node_modules/") ? null : f;
  }

  return { compilerOptions, resolveSpec };
}

// ─── production graph (TypeScript resolver) ─────────────────────────────────

export function buildProdGraph({ PROD, compilerOptions, resolveSpec, state }) {
  const program = ts.createProgram({
    rootNames: PROD,
    options: compilerOptions,
  });
  const checker = program.getTypeChecker();
  const sfCache = new Map();
  for (const sf of program.getSourceFiles())
    sfCache.set(presolve(sf.fileName), sf);

  function specifiersOf(sf) {
    const out = [];
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) {
        const m = st.moduleSpecifier;
        if (m && ts.isStringLiteral(m)) out.push(m.text);
      }
    }
    const visit = (node) => {
      if (ts.isCallExpression(node) && node.arguments.length) {
        const callee = node.expression;
        const isImport = callee.kind === ts.SyntaxKind.ImportKeyword;
        const isRequire = ts.isIdentifier(callee) && callee.text === "require";
        if ((isImport || isRequire) && ts.isStringLiteral(node.arguments[0]))
          out.push(node.arguments[0].text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return out;
  }

  for (const f of PROD) {
    const sf =
      sfCache.get(presolve(f)) ??
      ts.createSourceFile(
        f,
        readFileSync(f, "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );
    for (const spec of specifiersOf(sf)) {
      const to = resolveSpec(spec, f);
      if (to) addEdge(state, f, to);
    }
  }

  return { checker, sfCache };
}
