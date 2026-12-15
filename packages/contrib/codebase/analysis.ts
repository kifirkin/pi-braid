/**
 * Import parser, path resolution and repo analysis: the regex-based
 * structural pass that turns source files into an import/export graph.
 */

// PARSER_NOTE: This extension uses regex-based import detection, not acorn.
//
// acorn (our direct dep) cannot parse TypeScript files without the
// acorn-typescript plugin, which is not installed. Rather than introducing
// a new dep just for graph building, we use a careful multi-pattern regex
// that handles the cases that matter for dependency analysis:
//
//   - `import x, { a, b as c } from 'm'`
//   - `import * as ns from 'm'`
//   - `import 'm'`                                  (side-effect import)
//   - `import type { T } from 'm'`                  (TS type-only — treated as dep)
//   - `import('m')`                                 (dynamic)
//   - `export { a, b } from 'm'`                    (re-export named)
//   - `export * from 'm'`                           (re-export namespace)
//   - `export * as ns from 'm'`                     (TS-named re-export)
//   - `require('m')`                                (CJS / mixed)
//   - TS-style triple-slash references are NOT detected (rare).
//
// False positives are possible but rare (a string literal that happens to
// look like a path inside a docblock comment). We accept this trade-off —
// it's a "structural" pass, not a type-aware analyzer. For type-aware
// graph, run `madge --ts-config` separately.

import * as fs from "node:fs/promises";
import * as fsSync from "node:fs";
import * as path from "node:path";
import { SOURCE_EXTS, SOURCE_EXTS_RE } from "./constants.js";
import type {
  ExportBinding,
  FileAnalysis,
  ImportBinding,
  RepoAnalysis,
} from "./types.js";
import { collectFiles } from "./walk.js";

// Import parser (regex, but careful)

/** Parse imports/exports from a source file. Returns null on parse failure. */
function analyzeSource(
  relPath: string,
  absPath: string,
  src: string,
): FileAnalysis {
  const imports: ImportBinding[] = [];
  const exports: ExportBinding[] = [];

  // Static imports
  //   import x from 'm'
  //   import { a, b as c } from 'm'
  //   import * as ns from 'm'
  //   import 'm'
  //   import type { T } from 'm'
  const importRe =
    /\bimport\s+(?:type\s+)?(?:[\w*${},\s]+\s+from\s+)?["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(src)) !== null) {
    const source = m[1];
    const specifiers = extractImportSpecifiers(m[0]);
    addImport(
      imports,
      source,
      specifiers,
      false,
      relPath,
      path.dirname(absPath),
    );
  }

  // Dynamic imports
  //   import('m')
  //   const x = await import('m')
  const dynImportRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  while ((m = dynImportRe.exec(src)) !== null) {
    addImport(
      imports,
      m[1],
      ["*dynamic*"],
      true,
      relPath,
      path.dirname(absPath),
    );
  }

  // Re-exports
  //   export { a, b } from 'm'
  //   export * from 'm'
  //   export * as ns from 'm'
  const reexportRe =
    /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s+from\s+["']([^"']+)["']/g;
  while ((m = reexportRe.exec(src)) !== null) {
    addImport(imports, m[1], ["*"], false, relPath, path.dirname(absPath));
    exports.push({ name: null, kind: "reexport", source: m[1] });
  }

  // CJS require
  //   require('m')
  const requireRe = /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;
  while ((m = requireRe.exec(src)) !== null) {
    addImport(
      imports,
      m[1],
      ["*require*"],
      false,
      relPath,
      path.dirname(absPath),
    );
  }

  // local exports (no from clause) — separate from re-exports
  //   export const x = ...
  //   export function foo() {}
  //   export class Bar {}
  //   export default ...
  if (
    /\bexport\s+(?:const|let|var|function|class|interface|type|enum)\b/.test(
      src,
    )
  ) {
    const declRe = /\bexport\s+(?:const|let|var|function|class)\s+(\w+)/g;
    while ((m = declRe.exec(src)) !== null) {
      exports.push({ name: m[1], kind: "named" });
    }
  }
  if (/\bexport\s+default\b/.test(src)) {
    exports.push({ name: "default", kind: "default" });
  }
  if (/\bexport\s+\*\s+as\s+\w+/.test(src) && !reexportRe.test(src)) {
    // bare `export * as ns` (without `from`) — unusual; record as namespace
    exports.push({ name: "*", kind: "namespace" });
  }

  return { relPath, absPath, imports, exports };
}

function extractImportSpecifiers(raw: string): string[] {
  // raw looks like:  import { foo, bar as baz } from '...'
  // or:              import x from '...'
  // or:              import * as ns from '...'
  // or:              import '...'
  const out: string[] = [];
  const fromIdx = raw.indexOf(" from");
  const specBlock = fromIdx >= 0 ? raw.slice(0, fromIdx) : raw;
  const m = specBlock.match(/\bimport\s+(?:type\s+)?(.*)/);
  if (!m) return out;
  const body = m[1].trim();
  if (!body) return out;
  if (body.startsWith("*")) {
    const m2 = body.match(/\*\s+as\s+(\w+)/);
    if (m2) out.push(`* as ${m2[1]}`);
    return out;
  }
  // Default + named:  X, { a, b as c }
  const defaultM = body.match(/^(\w+)\s*,?\s*/);
  if (defaultM && !body.startsWith("{")) {
    out.push(`default: ${defaultM[1]}`);
  }
  const braceM = body.match(/\{([^}]*)\}/);
  if (braceM) {
    for (const spec of braceM[1].split(",")) {
      const t = spec.trim();
      if (!t) continue;
      const asM = t.match(/^(\w+)\s+as\s+(\w+)$/);
      out.push(asM ? `${asM[1]} as ${asM[2]}` : t);
    }
  }
  return out;
}

function addImport(
  imports: ImportBinding[],
  source: string,
  specifiers: string[],
  isDynamic: boolean,
  _relPath: string,
  absDir: string,
): void {
  const isExternal = !source.startsWith(".") && !source.startsWith("/");
  let resolvedRel: string | null = null;
  if (!isExternal) {
    // Relative import: try to resolve to a source file we know about.
    // Resolution happens later in resolveImports() once we've walked all files.
    // Here we just record the raw source — see resolveImports().
    resolvedRel = null;
  }
  imports.push({
    raw: source,
    specifiers,
    isDynamic,
    isExternal,
    resolvedRel,
  });
  // Stash absDir for later resolution
  (
    imports[imports.length - 1] as ImportBinding & { _absDir?: string }
  )._absDir = absDir;
}

// Resolution pass

/**
 * Try to resolve a relative import to an actual file in the analysis.
 * Uses sync fs.existsSync (intentional — small, fast I/O, called once per
 * import during the post-walk resolution pass).
 */
function resolveImportTarget(
  source: string,
  fromAbsDir: string,
  rootAbs: string,
): string | null {
  if (!source.startsWith(".") && !source.startsWith("/")) return null;

  let target: string;
  if (source.startsWith("/")) {
    target = path.join(rootAbs, source);
  } else {
    target = path.resolve(fromAbsDir, source);
  }

  // Try with these extensions and as a directory with index.*
  const candidates: string[] = [];
  // exact
  candidates.push(target);
  // +ext
  for (const ext of SOURCE_EXTS) candidates.push(target + ext);
  // /index.ext
  for (const ext of SOURCE_EXTS)
    candidates.push(path.join(target, `index${ext}`));

  for (const c of candidates) {
    try {
      fsSync.accessSync(c, fsSync.constants.R_OK);
      return path.relative(rootAbs, c).split(path.sep).join("/");
    } catch {
      // not this one
    }
  }
  return null;
}

function resolveAllImports(repo: RepoAnalysis): void {
  for (const file of repo.files.values()) {
    for (const imp of file.imports) {
      const fromAbsDir = path.dirname(file.absPath);
      const resolved = resolveImportTarget(imp.raw, fromAbsDir, repo.root);
      if (resolved) {
        imp.resolvedRel = resolved;
      }
      if (imp.isExternal) {
        repo.externalImports.add(imp.raw);
      }
    }
  }
}

// Repo analyzer

export async function analyzeRepo(root: string): Promise<RepoAnalysis> {
  const { files, truncated } = await collectFiles(root);
  const sourceFiles = files.filter((f) => SOURCE_EXTS_RE.test(f));

  const repo: RepoAnalysis = {
    root,
    files: new Map(),
    externalImports: new Set(),
    parseErrors: [],
    truncated,
  };

  await Promise.all(
    sourceFiles.map(async (abs) => {
      let src: string;
      try {
        src = await fs.readFile(abs, "utf-8");
      } catch (e) {
        repo.parseErrors.push({
          file: abs,
          error: `read: ${(e as Error).message}`,
        });
        return;
      }
      const rel = path.relative(root, abs).split(path.sep).join("/");
      const analysis = analyzeSource(rel, abs, src);
      if (analysis.parseError) {
        repo.parseErrors.push({ file: rel, error: analysis.parseError });
      }
      repo.files.set(rel, analysis);
    }),
  );

  resolveAllImports(repo);
  return repo;
}
