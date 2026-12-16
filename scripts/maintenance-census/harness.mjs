/**
 * maintenance-census harness evidence: which harness files import each
 * module's production files (`readHarnessImports`), which files count as
 * harness (`harnessFileList`), and which docs and scripts name a module's
 * behaviour (`readInstrumentEvidence`).
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  HARNESS_DIRS,
  PACKAGES,
  SELF,
  UNIT_SOURCES,
  hasSegment,
  isDeclaration,
  isTestFile,
  rel,
  stripExtension,
  walkFiles,
} from "./shared.mjs";
// ─── harness imports: which modules a test would redden for ─────────────────

function stringLiterals(text) {
  const literals = [];
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (char === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/"))
        i += 1;
      i += 1;
      continue;
    }
    if (char !== '"' && char !== "'" && char !== "`") continue;
    const quote = char;
    let value = "";
    let j = i + 1;
    for (; j < text.length; j += 1) {
      if (text[j] === "\\") {
        value += text[j + 1] ?? "";
        j += 1;
        continue;
      }
      if (text[j] === quote) break;
      value += text[j];
    }
    literals.push(value);
    i = j;
  }
  return literals;
}

/**
 * A module is guarded when a harness file names one of its production files,
 * either as a whole path or as a run of consecutive path segments (the shape a
 * `join(ROOT, "dist", "lib", "x.js")` produces). Both arms map `dist/` onto
 * `src/` and a `.js` suffix onto `.ts`, because that is how this tree's tests
 * reach the built output.
 *
 * The key set is the whole point. A repo-relative path is a key; a suffix that
 * starts at a package boundary (`contrib/git/argv`, or `lib/state/slot` for a
 * `src/` package, whose tests spell the built tree `dist/lib/...`) is a key only
 * when it holds at least three segments and the run carries at least three. A
 * two-segment key such as `git/index` was tried and matched ordinary prose
 * literals in 56 unrelated harness files; short keys are where this column
 * would turn a mention into a guard.
 */
export function readHarnessImports(root, modules, harnessFiles) {
  const guards = new Map();
  const index = new Map();
  const add = (path, key, minRun) => {
    if (!path || path.split("/").length < minRun) return;
    if (!index.has(path)) index.set(path, { key, minRun });
  };
  for (const module of modules.values()) {
    for (const file of module.files) {
      const full = stripExtension(file.rel);
      add(full, module.key, 2);
      add(full.replace(/^packages\/[^/]+\/src\//, ""), module.key, 3);
      add(full.replace(/^packages\//, ""), module.key, 3);
      add(full.replace(/\/(?:index|mod)$/, ""), module.key, 2);
      add(
        full
          .replace(/^packages\/[^/]+\/src\//, "")
          .replace(/\/(?:index|mod)$/, ""),
        module.key,
        3,
      );
      add(
        full.replace(/^packages\//, "").replace(/\/(?:index|mod)$/, ""),
        module.key,
        3,
      );
    }
  }
  const lookup = (path, runLength) => {
    const entry = index.get(path);
    return entry && runLength >= entry.minRun ? entry.key : null;
  };
  const matchRun = (segments) => {
    const normalised = segments
      .map((segment) =>
        stripExtension(String(segment).replace(/^dist$/, "src")).replace(
          /^\.{1,2}$/,
          "",
        ),
      )
      .filter(Boolean);
    for (let start = 0; start < normalised.length; start += 1) {
      for (let end = normalised.length; end - start >= 2; end -= 1) {
        const slice = normalised.slice(start, end);
        const hit = lookup(slice.join("/"), slice.length);
        if (hit) return hit;
        if (slice.length > 2) {
          const tail = slice.slice(1).join("/");
          const tailHit = lookup(tail, slice.length - 1);
          if (tailHit) return tailHit;
        }
      }
    }
    return null;
  };
  for (const harness of harnessFiles) {
    const literals = stringLiterals(readFileSync(join(root, harness), "utf8"));
    const hit = new Set();
    for (const literal of literals) {
      if (!literal.includes("/") && !/\.(?:ts|js|mjs)$/.test(literal)) continue;
      const normalised = stripExtension(literal.replace(/^\.\//, ""));
      for (const candidate of [
        normalised,
        normalised.replace(/^\.\.\//, ""),
        normalised.replace(/^dist\//, "src/"),
        normalised.slice(
          normalised.indexOf("packages/") >= 0
            ? normalised.indexOf("packages/")
            : 0,
        ),
      ]) {
        const key = lookup(candidate, candidate.split("/").length);
        if (key) hit.add(key);
      }
    }
    for (let i = 0; i + 1 < literals.length; i += 1) {
      for (
        let length = 2;
        length <= 6 && i + length <= literals.length;
        length += 1
      ) {
        const key = matchRun(literals.slice(i, i + length));
        if (key) hit.add(key);
      }
    }
    for (const key of hit) {
      if (!guards.has(key)) guards.set(key, new Set());
      guards.get(key).add(harness);
    }
  }
  return guards;
}

export function harnessFileList(root) {
  const files = new Set();
  for (const source of UNIT_SOURCES) {
    const abs = join(root, source);
    if (!existsSync(abs)) continue;
    for (const file of walkFiles(abs)) {
      const repoRel = rel(root, file);
      const name = basename(file);
      if (name === SELF) continue;
      if (hasSegment(repoRel, "test") || isTestFile(name)) files.add(repoRel);
    }
  }
  for (const pkg of PACKAGES) {
    for (const dirName of HARNESS_DIRS) {
      const abs = join(root, "packages", pkg, dirName);
      if (!existsSync(abs)) continue;
      for (const file of walkFiles(abs)) {
        const name = basename(file);
        if (
          name === SELF ||
          !/\.(?:ts|mjs|cjs|js)$/.test(file) ||
          isDeclaration(name)
        )
          continue;
        files.add(rel(root, file));
      }
    }
  }
  for (const dirName of HARNESS_DIRS) {
    const abs = join(root, dirName);
    if (!existsSync(abs)) continue;
    for (const file of walkFiles(abs)) {
      const name = basename(file);
      if (
        name === SELF ||
        !/\.(?:ts|mjs|cjs|js)$/.test(file) ||
        isDeclaration(name)
      )
        continue;
      files.add(rel(root, file));
    }
  }
  return [...files].sort();
}

// ─── instruments: does anything in the tree name this module's behaviour ────

/**
 * Which files name a module's behaviour, by category. The needles are the
 * module's tool names and the last two segments of its directory, each as a
 * backticked code span, because that is how this tree's docs spell a tool or a
 * path. A bare word was tried and matched prose: `filter` alone named the
 * filter module in 56 documents that were talking about filtering something.
 * Naming is a necessary condition for an instrument, not a sufficient one; the
 * verdict table in the report is where a naming is read as a measurement or
 * not.
 */
export function readInstrumentEvidence(root, modules, toolNames) {
  const collectMarkdown = (dir, into) => {
    if (!existsSync(dir)) return;
    for (const file of walkFiles(dir))
      if (file.endsWith(".md")) into.push(rel(root, file));
  };
  const docFiles = [];
  collectMarkdown(join(root, "docs"), docFiles);
  for (const pkg of PACKAGES)
    collectMarkdown(join(root, "packages", pkg, "docs"), docFiles);
  const scriptFiles = [];
  for (const base of [
    "packages/core/scripts",
    "packages/contrib/scripts",
    "packages/providers/scripts",
    "packages/telegram/scripts",
    "scripts",
  ]) {
    const abs = join(root, base);
    if (!existsSync(abs)) continue;
    for (const file of walkFiles(abs)) {
      if (/\.(?:mjs|cjs|js)$/.test(file) && basename(file) !== SELF)
        scriptFiles.push(rel(root, file));
    }
  }
  const needles = new Map();
  for (const module of modules.values()) {
    const list = new Set();
    for (const tool of toolNames.get(module.key) ?? [])
      list.add(`\`${tool.name}\``);
    const segments = module.dir.split("/");
    if (segments.length >= 3) list.add(`\`${segments.slice(-2).join("/")}\``);
    needles.set(module.key, [...list]);
  }
  const find = (path, into) => {
    const text = readFileSync(join(root, path), "utf8");
    for (const [key, list] of needles) {
      if (list.some((needle) => text.includes(needle))) {
        if (!into.has(key)) into.set(key, new Set());
        into.get(key).add(path);
      }
    }
  };
  const docs = new Map();
  const scripts = new Map();
  for (const path of docFiles) find(path, docs);
  for (const path of scriptFiles) find(path, scripts);
  return { docs, scripts };
}
