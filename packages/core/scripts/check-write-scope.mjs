#!/usr/bin/env node
/**
 * check-write-scope.mjs — a production write must not resolve into the
 * session's project (the cwd) or into a path relative to it.
 *
 * Braid state belongs under the config root; the cwd is the user's project,
 * and a single write into it lands in every project a session touches. One
 * production cwd write and one `HOME || "."` fallback chain that degraded
 * into a cwd write were found by running braid, not by reading it; this check
 * makes the next one loud at commit time.
 *
 * The test is lexical, never execution: a write-family call whose target
 * expression (a) contains `process.cwd()`, `process.env.PWD`, `__dirname`,
 * `__filename` or `import.meta.url`, (b) has a bare relative string literal
 * as its base (including an array literal joined without `path.join`, and a
 * template whose leading interpolation is itself a relative literal —
 * `` `${'.'}/p11.json` `` bases at `./p11.json`), or (c) carries an
 * unresolved `|| "."` / `?? "."` fallback, is a finding.
 * Identifiers bound in the same file are expanded (bounded depth) so a path
 * laundered through one local `const` still reports.
 *
 * The callee is resolved, not spelled: each file's import and binding table
 * is read first — named imports (aliases included) from any spelling of the
 * module (`node:fs`, `fs`, `node:fs/promises`, `fs/promises`), namespace
 * imports, `require` calls, TypeScript's `import fs = require("node:fs")`,
 * local captures and assignments (`const wf = fs.writeFileSync`,
 * `const wf = fs["writeFileSync"]`, `let wf; wf = fs.writeFileSync`,
 * `const wf = fs.writeFileSync.bind(fs)`, the
 * second declarator of `const wf = …, md = fs.mkdirSync`, and
 * `const { writeFileSync: wf } = fs` or `= fs.promises`), bindings taken from
 * a dynamic import (`const { writeFile: wf } = await import("node:fs/promises")`),
 * and a write-family name re-exported from a scanned local module
 * (`import { wf } from "./shim.mjs"`, following `export { … as wf }` and
 * `export const wf = …` one hop at a time) — and a call is a write only when
 * its callee resolves to a `node:fs` import. A method that happens to share a
 * write-family name (`new Widget().mkdir(...)`) is therefore not reported,
 * and a rename cannot hide the call. A capture statement ends at `;`, `,`, a
 * newline or the file's end, and a comment between its tokens does not stop
 * the binding: `const wf = fs.writeFileSync // note` binds, and so does the
 * same capture with a block comment between the name and `=`, between the `=`
 * and the callee, or between a bracket key's `[` and its quoted name. The
 * scan reads the source with the interiors of string, template and regex
 * literals masked out and the comments of a statement deleted — a comment is
 * whitespace to the language, so deleting it is what makes a name it split
 * read whole: `fs.write` ⟪comment⟫ `FileSync` is the member chain
 * `fs.writeFileSync`, and a capture's own tokens join the same way — so a
 * write-family name named only in prose
 * or in a string is not a site; a `}` inside a comment, a string or a regex
 * cannot close a template interpolation, and the token before a `/` is read
 * whole, so `return /['"]/` is a regex while `o.in / 2` stays a division.
 *
 * Documented bounds. A target resolved through a helper function is out of
 * reach — `writeJSON(p, obj)` is the sanctioned caller-supplied-path generic
 * writer, and the same shape launders an offender past a lexical scan. A
 * callee the binding table cannot name is out of reach too, always in the
 * fail-open direction: a bracket key that is not a plain quoted literal
 * (`fs[key](...)`, `fs["write" + "FileSync"](...)`), an fs namespace obtained
 * inline from a call (`require("node:fs").writeFileSync`,
 * `(await import("node:fs")).writeFileSync`), a write invoked through
 * `Function.prototype` (`writeFileSync.call(…)`), a write-family name a local
 * module re-exports wholesale (`export * from "node:fs"` — the named forms are
 * followed), and an import specifier that resolves to no scanned production
 * file: a package specifier, a path alias, or a relative path that names no
 * scanned module however it is spelled. A relative specifier is resolved with
 * its TypeScript twin tried when it carries an emitted extension, so a source
 * import spelled `./x.js` names a scanned `x.ts`; the JSX extensions are
 * scanned too, so `./x.js`/`./x.jsx` reach a scanned `x.tsx`.
 * Shell-mediated writes are out of scope by construction:
 * `execSync(`mkdir -p "${dir}"`)` is a string and
 * `execSync("rm -f ./state.json")` is not a write-family call; the packages'
 * own containment tests are the net for those writers — the contrib child in
 * `packages/contrib/test/writer-containment.mjs` drives
 * `prepareScrapingProfile()`, whose `mkdir -p "${SCRAPING_DIR}"` and
 * lock-clearing `rm -f` live behind strings, under a pinned root. A target
 * whose base is
 * genuinely dynamic — a template that starts at an interpolation the gate
 * cannot read as a literal, such as `` `${os.tmpdir()}/x` `` or
 * `` `${file}.tmp` `` where `file` is a local binding — is left alone: reading
 * it would need evaluation, not lexing. A name declared more than once in one
 * file is read as its LAST declaration, so a call site bound to an earlier
 * one is judged against the later target (`const dir = process.cwd()` in one
 * function, `const dir = pinnedDir()` at the file's end, `mkdirSync(dir)` is
 * judged as the pinned one): the binding table is per file, not per scope. Regex literals are told from division
 * by the preceding token, whole words included, or by a `)` that closes a
 * statement head (`if (…) /re/`); an unusual expression shape can still put a
 * real literal on the wrong side of that heuristic — a regex whose first token
 * follows a `}` that closed a block is read as a division, and a division in
 * that one position as a regex. The runtime containment tests are the other
 * half of the evidence.
 *
 * Scope: production sources only. `packages/<pkg>/src` and
 * `packages/<pkg>/scripts` for every workspace, plus the whole trees of
 * `packages/contrib`, `packages/providers` and `packages/skills` (their
 * layouts are not src-shaped). Test trees are excluded by name: a test that
 * writes into a temporary cwd is exercising the hazard this gate reports,
 * inside its own fixture.
 *
 * Allowlist: one entry per sanctioned write *shape*, keyed by file, the
 * resolved write-family callee and the canonical form of the expanded first
 * argument (whitespace runs collapsed). The argument is matched whole, never
 * as a substring, so a different target is a finding even when it names the
 * same artifact; a duplicate of a sanctioned shape — same file, callee and
 * expanded argument — is sanctioned too. The key is pinned to the expanded
 * argument, so it is expansion-depth-sensitive: the same target spelled as
 * the already-expanded expression keys differently and is a finding. It
 * holds three entries in two files, all `source-dir` shapes — the generated
 * schema artifact (directory creation and write) and the workers registry's
 * parent directory. A write of a different shape anywhere else in those
 * files matches no entry and is a finding.
 *
 * Neutral by construction, so no entry is needed: a caller-supplied path
 * argument, `os.tmpdir()` scratch, an absolute path literal, and a target
 * that resolves through a helper function (the documented bound above).
 *
 * Usage: node packages/core/scripts/check-write-scope.mjs
 * Exit code: 0 = clean, 1 = a write can resolve into the project.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collectFiles } from "./lib/collect-files.mjs";
import { ALLOWLIST } from "./lib/write-scope/allowlist.mjs";
import {
  CALL_RE,
  OPEN_CALLS,
  READ_MODES,
  fsBindings,
  resolveCallee,
} from "./lib/write-scope/callee.mjs";
import { expand, fileBindings, readArgs } from "./lib/write-scope/expr.mjs";
import { fileView } from "./lib/write-scope/masking.mjs";
import { root } from "./lib/write-scope/paths.mjs";
import {
  localImports,
  localWriteExports,
  resolveLocalSpecifier,
  setScannedFiles,
} from "./lib/write-scope/reexports.mjs";
import { shapeOf, unquote } from "./lib/write-scope/shape.mjs";

const selfPath = resolve(fileURLToPath(import.meta.url));

const CODE_FILE = /\.(?:[cm]?[jt]sx?)$/;
/** A test tree: any `test/` path segment, or a file named `test-...`/`*.test.*`. */
const TEST_PATH = /(^|\/)(?:test|tests|__tests__)\//;
const TEST_FILE = /(^|\/)test[-.]|\.(?:test|spec)\.[cm]?[jt]sx?$/;

// ── Scanning ────────────────────────────────────────────────────────────────

function isDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Every production root this check owns, derived, never hand-listed. */
function scanRoots() {
  const roots = new Set();
  const packagesDir = join(root, "packages");
  let entries;
  try {
    entries = readdirSync(packagesDir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    for (const sub of ["src", "scripts"]) {
      const dir = join(packagesDir, entry.name, sub);
      if (isDir(dir)) roots.add(dir);
    }
  }
  // Packages whose production code is not under src/ (flat module dirs).
  for (const whole of ["contrib", "providers", "skills"]) {
    const dir = join(packagesDir, whole);
    if (isDir(dir)) roots.add(dir);
  }
  return [...roots].sort();
}

function productionFiles() {
  const files = new Set();
  for (const dir of scanRoots()) {
    for (const file of collectFiles(dir, (p) => CODE_FILE.test(p))) {
      const rel = relative(root, file);
      if (TEST_PATH.test(rel) || TEST_FILE.test(rel)) continue;
      if (resolve(file) === selfPath) continue;
      files.add(rel);
    }
  }
  return [...files].sort();
}

/** The canonical form of a target expression: whitespace runs collapsed, so a
 *  reindented call keeps the same key. */
function canonicalExpr(expr) {
  return expr.replace(/\s+/g, " ").trim();
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) if (text[i] === "\n") line++;
  return line;
}

// ── Main ────────────────────────────────────────────────────────────────────

const findings = [];
const allowlisted = [];
let sites = 0;
const files = productionFiles();
setScannedFiles(files);

for (const file of files) {
  const text = readFileSync(join(root, file), "utf8");
  const { code, masked, isCode, map } = fileView(text);
  const bindings = fileBindings(text);
  const table = fsBindings(code, isCode, code);
  // A write-family name re-exported from a scanned local module resolves too.
  for (const { imported, local, spec } of localImports(code, isCode)) {
    const target = resolveLocalSpecifier(file, spec);
    if (target === null) continue;
    const canonical = localWriteExports(target).get(imported);
    if (canonical) table.writes.set(local ?? imported, canonical);
  }
  CALL_RE.lastIndex = 0;
  let match;
  while ((match = CALL_RE.exec(masked))) {
    const chain = match[1];
    const chainStart = match.index;
    const name = resolveCallee(chain, chainStart, code, table);
    if (name === null) continue;
    const open = chainStart + chain.length;
    const args = readArgs(code, open);
    const raw = (args[0] ?? "").trim();
    // `open(path, "r")` and `open(path)` are reads (the Node default mode).
    if (OPEN_CALLS.has(name)) {
      const mode = unquote(args[1] ?? "");
      if (mode === null || READ_MODES.has(mode)) continue;
    }
    if (!raw) continue;
    sites++;
    const expanded = expand(raw, bindings);
    const shape = shapeOf(raw, expanded);
    if (!shape) continue;
    const line = lineOf(text, map[chainStart]);
    const entry = ALLOWLIST.find(
      (a) => a.file === file && a.callee === name && a.firstArg === canonicalExpr(expanded),
    );
    if (entry) {
      allowlisted.push({ file, line, token: shape.token, reason: entry.reason });
      continue;
    }
    findings.push({ file, line, expr: raw, shape });
  }
}

if (findings.length > 0) {
  console.error(
    `check-write-scope: ${findings.length} write(s) can resolve into the project`,
  );
  for (const f of findings) {
    console.error(`  ${f.file}:${f.line}: ${f.expr}`);
    console.error(`    ${f.shape.id}: ${f.shape.token}`);
  }
  console.error(
    `${files.length} production files scanned, ${sites} write sites, ${allowlisted.length} allowlisted`,
  );
  process.exit(1);
}

console.log(
  `check-write-scope: clean (${files.length} production files scanned, ${sites} write sites, ${allowlisted.length} allowlisted)`,
);
