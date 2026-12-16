/**
 * maintenance-census tree layer: unit discovery, production-versus-harness
 * classification and LOC totals (`readTree`), git churn per commit
 * (`readChurn`), and the manifest-derived availability label
 * (`readManifest`, `availabilityFor`).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import {
  HARNESS_DIRS,
  PACKAGES,
  SKIP_DIRS,
  UNIT_SOURCES,
  countLines,
  hasSegment,
  isCodeFile,
  isDeclaration,
  isTestFile,
  rel,
  walkFiles,
} from "./shared.mjs";
// ─── the tree: units, production files, harness files ───────────────────────

/**
 * The unit directories, per the rule in the header. A unit stops the descent:
 * its subdirectories are part of it rather than units of their own.
 */
function discoverUnits(root) {
  const units = [];
  const visit = (absDir, source, depth) => {
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    const names = new Set(
      entries.filter((entry) => entry.isFile()).map((entry) => entry.name),
    );
    const dirs = entries
      .filter(
        (entry) =>
          entry.isDirectory() &&
          !SKIP_DIRS.has(entry.name) &&
          !HARNESS_DIRS.includes(entry.name),
      )
      .sort((a, b) => (a.name < b.name ? -1 : 1));
    const relToSource = relative(join(root, source), absDir)
      .split(sep)
      .join("/");
    const isUnit =
      names.has("index.ts") ||
      /^lib\/[^/]+$/.test(relToSource) ||
      (source === "packages/contrib" && depth === 1);
    if (isUnit && depth > 0) {
      units.push({
        abs: absDir,
        rel: rel(root, absDir),
        name: relToSource,
        source,
      });
      return;
    }
    for (const dir of dirs) visit(join(absDir, dir.name), source, depth + 1);
  };
  for (const source of UNIT_SOURCES) {
    const abs = join(root, source);
    if (!existsSync(abs)) continue;
    visit(abs, source, 0);
  }
  return units.sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

/** The package a repo-relative path belongs to. */
function packageOf(path) {
  const match = /^packages\/([^/]+)\//.exec(path);
  if (match) return match[1];
  return path.startsWith("scripts/") ? "(root scripts)" : "(repo)";
}

export function readTree(root) {
  const units = discoverUnits(root);
  const byAbs = new Map(units.map((unit) => [unit.abs, unit]));
  const modules = new Map();
  const packages = new Map();
  const ensure = (pkg) => {
    if (!packages.has(pkg))
      packages.set(pkg, {
        prodLoc: 0,
        prodFiles: 0,
        harnessLoc: 0,
        harnessFiles: 0,
      });
    return packages.get(pkg);
  };
  const countHarness = (pkg, file) => {
    const row = ensure(pkg);
    row.harnessFiles += 1;
    row.harnessLoc += countLines(readFileSync(file, "utf8"));
  };
  const unitFor = (abs) => {
    let cursor = abs;
    while (cursor.startsWith(root) && cursor !== root) {
      const unit = byAbs.get(cursor);
      if (unit) return unit;
      cursor = dirname(cursor);
    }
    return null;
  };

  for (const source of UNIT_SOURCES) {
    const abs = join(root, source);
    if (!existsSync(abs)) continue;
    for (const file of walkFiles(abs)) {
      const repoRel = rel(root, file);
      const name = basename(file);
      const pkg = packageOf(repoRel);
      const code = isCodeFile(name);
      if (
        hasSegment(repoRel, "test") ||
        isTestFile(name) ||
        !name.endsWith(".ts") ||
        isDeclaration(name)
      ) {
        // A declaration or a markdown file beside the source is neither the
        // subject nor its harness, so it lands in neither column. Counting
        // prose as harness inflated this package's harness LOC by 58 files.
        if (code) countHarness(pkg, file);
        continue;
      }
      const unit = unitFor(file);
      const key = unit ? `${pkg}:${unit.name}` : `${pkg}:(root)`;
      if (!modules.has(key)) {
        modules.set(key, {
          key,
          package: pkg,
          name: unit ? unit.name : "(root)",
          dir: unit ? unit.rel : source,
          files: [],
          loc: 0,
        });
      }
      const text = readFileSync(file, "utf8");
      const lines = countLines(text);
      modules.get(key).files.push({ rel: repoRel, loc: lines });
      modules.get(key).loc += lines;
      const row = ensure(pkg);
      row.prodFiles += 1;
      row.prodLoc += lines;
    }
  }

  // Harness trees outside a unit source: the packages whose whole tree is not
  // walked above, plus the repo root's own scripts.
  for (const pkg of PACKAGES) {
    const packageRoot = `packages/${pkg}`;
    if (UNIT_SOURCES.includes(packageRoot)) continue;
    for (const dirName of HARNESS_DIRS) {
      const abs = join(root, packageRoot, dirName);
      if (!existsSync(abs)) continue;
      for (const file of walkFiles(abs)) {
        if (!/\.(?:ts|mjs|cjs|js)$/.test(file) || isDeclaration(basename(file)))
          continue;
        countHarness(pkg, file);
      }
    }
  }
  for (const dirName of HARNESS_DIRS) {
    const abs = join(root, dirName);
    if (!existsSync(abs)) continue;
    for (const file of walkFiles(abs)) {
      if (!/\.(?:ts|mjs|cjs|js)$/.test(file) || isDeclaration(basename(file)))
        continue;
      countHarness("(root scripts)", file);
    }
  }
  for (const [key, module] of modules)
    if (module.files.length === 0) modules.delete(key);
  return { modules, packages, units };
}

// ─── churn ──────────────────────────────────────────────────────────────────

/**
 * Commits in the window, per commit. A module's churn is the number of commits
 * that touched at least one of its production files, so a commit touching five
 * files of one module counts once for that module.
 */
export function readChurn(root, since) {
  const raw = execFileSync(
    "git",
    [
      "-C",
      root,
      "log",
      `--since=${since}`,
      "--name-only",
      "--pretty=format:%x01%H",
    ],
    {
      encoding: "utf8",
      maxBuffer: 1 << 30,
    },
  );
  const commits = [];
  let current = null;
  for (const line of raw.split("\n")) {
    if (line.startsWith("\u0001")) {
      current = { sha: line.slice(1).trim(), files: [] };
      commits.push(current);
      continue;
    }
    const path = line.trim();
    if (path && current) current.files.push(path);
  }
  return commits;
}

// ─── availability: which extensions load by default ─────────────────────────

export function readManifest(root) {
  const manifestPath = join(root, "packages/core/src/extensions/manifest.ts");
  const availability = new Map();
  if (!existsSync(manifestPath)) return availability;
  const text = readFileSync(manifestPath, "utf8");
  const imports = new Map();
  for (const match of text.matchAll(
    /import\s+([A-Za-z_$][\w$]*)\s+from\s+["']([^"']+)["']/g,
  )) {
    imports.set(match[1], match[2]);
  }
  for (const match of text.matchAll(
    /import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g,
  )) {
    for (const piece of match[1].split(",")) {
      const alias = piece
        .trim()
        .split(/\s+as\s+/)
        .pop()
        .trim();
      if (alias) imports.set(alias, match[2]);
    }
  }
  for (const entry of text.matchAll(
    /\{\s*\n\s*id:\s*["']([^"']+)["']([\s\S]{0,600}?)\n\s*\},/g,
  )) {
    const body = entry[2];
    const fn = /\bfn:\s*([A-Za-z_$][\w$]*)/.exec(body);
    const specifier = fn ? imports.get(fn[1]) : null;
    if (!specifier) continue;
    availability.set(specifier.replace(/^\.\//, "").replace(/\.js$/, ""), {
      id: entry[1],
      alwaysOn: /\balwaysOn:\s*true/.test(body),
      optIn: /\bdisabledByDefault:\s*true/.test(body),
    });
  }
  return availability;
}

export function availabilityFor(root, module, availability) {
  if (module.name === "(root)") return "n/a";
  const sourceRoot = UNIT_SOURCES.find((source) =>
    module.dir.startsWith(source),
  );
  if (!sourceRoot) return "n/a";
  if (sourceRoot.endsWith("/src") && module.dir.includes(`${sourceRoot}/lib/`))
    return "library";
  const fromSource = relative(join(root, sourceRoot), join(root, module.dir))
    .split(sep)
    .join("/");
  const detail = availability.get(fromSource);
  if (detail)
    return detail.alwaysOn ? "always-on" : detail.optIn ? "opt-in" : "default";
  return "default";
}
