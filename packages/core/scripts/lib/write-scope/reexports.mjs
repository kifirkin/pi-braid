/**
 * reexports.mjs — local module re-exports for the write-scope scan: the
 * scanned production file set, relative specifier resolution and the
 * write-family names a scanned local module re-exports.
 */

import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fsBindings } from "./callee.mjs";
import { fileView } from "./masking.mjs";
import { root } from "./paths.mjs";

// ── Local module re-exports ─────────────────────────────────────────────────

/** Rel paths of the scanned production files (set in main). */
let scannedFiles = new Set();

/** Replace the scanned production file set the relative-specifier resolver reads. */
export function setScannedFiles(files) {
  scannedFiles = new Set(files);
}

/** `A as B` / `A` specifier lists, as [imported, local] pairs. */
function specifierPairs(list, separator) {
  const out = [];
  for (const spec of list.split(",")) {
    const parts = spec
      .trim()
      .split(separator)
      .map((s) => s.trim());
    if (parts[0]) out.push(parts);
  }
  return out;
}

/** TypeScript twins of the JS-family extensions a compiled specifier may
 *  carry. The repo imports its own sources with the emitted spelling
 *  (`from "../config/braid-paths.js"`), so `./x.js` must also name `./x.ts`. */
const TS_TWINS = {
  ".js": [".ts", ".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
  ".jsx": [".tsx"],
};

/** The scanned file a relative specifier names, or null. The exact specifier
 *  is tried first, then the TypeScript twin of its extension, then the
 *  extensionless candidates beside the importer, or its index. */
export function resolveLocalSpecifier(fromFile, spec) {
  if (!spec.startsWith(".")) return null;
  const base = resolve(root, dirname(fromFile), spec);
  const candidates = [base];
  const ext = Object.keys(TS_TWINS).find((e) => spec.endsWith(e));
  if (ext) {
    const stripped = base.slice(0, -ext.length);
    for (const twin of TS_TWINS[ext]) candidates.push(`${stripped}${twin}`);
  }
  candidates.push(
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.cts`,
    `${base}.mjs`,
    `${base}.js`,
    `${base}.jsx`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
    join(base, "index.mjs"),
    join(base, "index.js"),
    join(base, "index.jsx"),
  );
  for (const candidate of candidates) {
    const rel = relative(root, candidate);
    if (scannedFiles.has(rel)) return rel;
  }
  return null;
}

/** Named imports from a relative specifier, as { imported, local, spec }. */
export function localImports(text, isCode) {
  const out = [];
  const re = /\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
  let m;
  while ((m = re.exec(text))) {
    if (!isCode[m.index]) continue;
    for (const [imported, local] of specifierPairs(m[1], /\s+as\s+/)) {
      out.push({ imported, local, spec: m[2] });
    }
  }
  return out;
}

const reexportCache = new Map();

/**
 * Write-family names a scanned local module exports, keyed by the name an
 * importer sees: `export { writeFileSync as wf }` and
 * `export const wf = fs.writeFileSync` both map `wf` to `writeFileSync`, and
 * `export { wf } from "./other.mjs"` follows one more hop. `seen` bounds the
 * walk so a cycle terminates; results are cached per file, so a cyclic module
 * contributes what its walk reached.
 */
export function localWriteExports(relFile, seen = new Set()) {
  if (seen.has(relFile)) return new Map();
  const cached = reexportCache.get(relFile);
  if (cached && seen.size === 0) return cached;
  seen.add(relFile);
  const text = readFileSync(join(root, relFile), "utf8");
  const { code, isCode } = fileView(text);
  const table = fsBindings(code, isCode, code);
  const out = new Map();
  const each = (re, fn) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(code))) {
      if (isCode[m.index]) fn(m);
    }
  };
  each(/\bexport\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g, (m) => {
    const canonical = table.writes.get(m[1]);
    if (canonical) out.set(m[1], canonical);
  });
  each(/\bexport\s*\{([^}]*)\}\s*(?:from\s*["']([^"']+)["'])?/g, (m) => {
    let source = null;
    if (m[2] !== undefined) {
      const target = resolveLocalSpecifier(relFile, m[2]);
      if (target === null) return;
      source = localWriteExports(target, seen);
    }
    for (const [local, name] of specifierPairs(m[1], /\s+as\s+/)) {
      const canonical = source !== null ? source.get(local) : table.writes.get(local);
      if (canonical) out.set(name ?? local, canonical);
    }
  });
  if (seen.size === 1) reexportCache.set(relFile, out);
  return out;
}
