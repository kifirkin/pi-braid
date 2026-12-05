#!/usr/bin/env node
/**
 * maintenance-census.mjs - join what a module costs to keep to what it does.
 *
 * Two audits already answer half each. `scripts/dead-code-census.mjs` measures
 * what is unreachable, statically. `packages/core/scripts/tool-usage-census.mjs`
 * measures what was called, from the session corpus. Neither joins them, and
 * neither is about modules: an extension of ten thousand lines and one of two
 * hundred can each own a single tool. This reader prints one row per module,
 * with the cost on one side (production LOC, files, commits in the churn
 * window, harness files that import it) and the evidence of use on the other
 * (calls to the tools that module registers, in a stated window).
 *
 * ## The model, stated so it can be argued with
 *
 * 1. **A module is a directory, and which directories count is fixed here.**
 *    Under `packages/core/src` and `packages/telegram/src` a directory is a
 *    unit when it holds an `index.ts` (the extension entry) or when it is a
 *    direct child of `lib/` (a library unit). Under `packages/contrib` a direct
 *    child of the package root is a unit, because that package has no `src/`.
 *    A unit's subdirectories belong to it: `extensions/enforcement/handlers/*`
 *    is part of `enforcement`, which is what the manifest loads as one
 *    extension. `test/`, `scripts/` and `docs/` are never units. Production
 *    files outside every unit are counted into one `<package> (root)` row.
 *    `packages/providers` has no directory units at all (16 flat files), so it
 *    is measured as one row. A nested unit is not discovered: the deepest
 *    enclosing unit owns the file.
 *
 * 2. **Production is `.ts` minus tests minus declarations.** `.d.ts` is
 *    excluded so the totals match `dead-code-census.mjs`, which is what the
 *    deltas are measured against. Files under `test/`, `*.test.ts`, `dist/`,
 *    `node_modules/` and `fixtures/` are harness, not production. A file named
 *    `test.ts` is production: this tree has one, and the static census counts
 *    it as production reached only by a harness.
 *
 * 3. **A module's use is the calls to the tools it registers.** The mapping is
 *    read from the tree, not from prose: every `pi.registerTool(...)` site is
 *    resolved to a tool name, following a factory call or a local binding for
 *    up to four hops. A site that cannot be resolved is printed, never dropped.
 *    A module that registers no tool is a library; its use is *inferred* from
 *    the modules that import it, and the row says `(i)` so the two kinds of
 *    evidence are never read as one.
 *
 * 4. **Call counts are not counted here.** They are read from
 *    `tool-usage-census.mjs --json`. That reader owns the join between a call
 *    and its result, the deduplication rule and the window; a second counter
 *    would be a second answer. What this reader owns is the module side.
 *
 * 5. **A tool name in message text is not a call, and a path in prose is not an
 *    invocation.** The one corpus read this script does itself (script
 *    invocations, below) looks at `arguments` of `toolCall` parts only, never
 *    at message content, so a session that discusses `scripts/foo.mjs` in
 *    prose contributes nothing.
 *
 * 6. **A harness import is a guard, not a use.** A module imported only by a
 *    test is reported as guarded and its use is still zero. The two columns are
 *    separate on purpose: reading one as the other is the trap this join
 *    exists to avoid.
 *
 * ## Inputs, each named on the command line
 *
 *   --use <file>          tool-usage-census --json, the recent window (required)
 *   --use-wide <file>     the same reader over a wider window (optional)
 *   --dead-code <file>    dead-code-census --json (optional: symbol sections)
 *   --corpus <dir>        session corpus, read directly for script invocations
 *   --skills-usage <file> the durable skill counters (optional)
 *   --settings <file>     pi's settings.json, read for the braid.* keys it sets
 *   --braid-config <file> braid's own config.json, same question
 *   --schema <file>       the generated braid schema, the declared key paths
 *   --churn-since <iso>   start of the churn window (default: 90 days back)
 *   --threshold <n>       production LOC a module needs to reach the table (500)
 *   --near-zero-share <x> use share below which a module is near-zero (0.001)
 *   --hot-commits <n>     commits in the churn window that make a module hot (3)
 *   --top <n>             rows per ranked section (20)
 *   --json <file>         write the joined rows as JSON
 *   --quiet               JSON only
 *
 * The output carries no timestamp and no absolute path: two runs over the same
 * inputs print the same bytes, which is how the determinism claim is checked.
 *
 * Exit codes: 0 report printed, 2 usage error, unreadable input or no git.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..");

const USAGE = `usage: maintenance-census.mjs --use <tool-usage.json> [options]

  --use <file>           tool-usage-census --json, recent window (required)
  --use-wide <file>      the same reader over a wider window
  --dead-code <file>     dead-code-census --json
  --corpus <dir>         session corpus, read for script invocations
  --skills-usage <file>  skills-usage.json (durable skill counters)
  --settings <file>      pi settings.json (braid.* keys the operator sets)
  --braid-config <file>  braid config.json (same question)
  --schema <file>        packages/core/schema/braid.schema.json
  --root <dir>           tree to measure (default: this script's repo)
  --no-churn             skip the git read (a fixture tree has no history)
  --corpus-until <iso>   ignore session files modified after this instant
  --churn-since <iso>    churn window start (default: 90 days before now)
  --threshold <n>        production LOC for a module row (default 500)
  --near-zero-share <x>  use share treated as near zero (default 0.001)
  --hot-commits <n>      commits in the window that make a module hot (default 3)
  --top <n>              rows per ranked section (default 20)
  --json <file>          write the joined rows as JSON
  --quiet                JSON only
  -h, --help             print this text`;

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".git",
  "coverage",
  "fixtures",
  "__fixtures__",
]);
const UNIT_SOURCES = [
  "packages/core/src",
  "packages/telegram/src",
  "packages/contrib",
  "packages/providers",
];
/** Directories whose files are harness: they run the subject, they are not it. */
const HARNESS_DIRS = ["test", "scripts"];
const PACKAGES = ["core", "contrib", "providers", "telegram", "skills"];
const SELF = "maintenance-census.mjs";

const rel = (root, abs) => relative(root, abs).split(sep).join("/");

// ─── arguments ──────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const options = {
    use: null,
    useWide: null,
    deadCode: null,
    corpus: null,
    skillsUsage: null,
    settings: null,
    braidConfig: null,
    schema: null,
    root: null,
    noChurn: false,
    corpusUntil: null,
    churnSince: new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10),
    threshold: 500,
    nearZeroShare: 0.001,
    hotCommits: 3,
    top: 20,
    json: null,
    quiet: false,
    help: false,
  };
  const numeric = (flag, value, predicate, expect) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || !predicate(parsed))
      throw new Error(`${flag} expects ${expect}`);
    return parsed;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      i += 1;
      return value;
    };
    switch (arg) {
      case "--use":
        options.use = next();
        break;
      case "--use-wide":
        options.useWide = next();
        break;
      case "--dead-code":
        options.deadCode = next();
        break;
      case "--corpus":
        options.corpus = next();
        break;
      case "--skills-usage":
        options.skillsUsage = next();
        break;
      case "--settings":
        options.settings = next();
        break;
      case "--braid-config":
        options.braidConfig = next();
        break;
      case "--schema":
        options.schema = next();
        break;
      case "--root":
        options.root = next();
        break;
      case "--no-churn":
        options.noChurn = true;
        break;
      case "--corpus-until":
        options.corpusUntil = Date.parse(next());
        if (Number.isNaN(options.corpusUntil))
          throw new Error("--corpus-until is not a date");
        break;
      case "--churn-since":
        options.churnSince = next();
        if (Number.isNaN(Date.parse(options.churnSince)))
          throw new Error("--churn-since is not a date");
        break;
      case "--threshold":
        options.threshold = numeric(
          arg,
          next(),
          (n) => n >= 0,
          "a non-negative number",
        );
        break;
      case "--near-zero-share":
        options.nearZeroShare = numeric(
          arg,
          next(),
          (n) => n > 0 && n < 1,
          "a share between 0 and 1",
        );
        break;
      case "--hot-commits":
        options.hotCommits = numeric(
          arg,
          next(),
          (n) => n >= 0,
          "a non-negative number",
        );
        break;
      case "--top":
        options.top = numeric(arg, next(), (n) => n >= 1, "a positive number");
        break;
      case "--json":
        options.json = next();
        break;
      case "--quiet":
        options.quiet = true;
        break;
      case "-h":
      case "--help":
        options.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

// ─── small helpers ──────────────────────────────────────────────────────────

function countLines(text) {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1)
    if (text.charCodeAt(i) === 10) lines += 1;
  if (text.charCodeAt(text.length - 1) === 10) lines -= 1;
  return lines;
}

function* walkFiles(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walkFiles(full);
    else if (entry.isFile()) yield full;
  }
}

const isDeclaration = (name) => name.endsWith(".d.ts");
const isTestFile = (name) => /\.test\.(?:ts|mts|cts|js|mjs)$/.test(name);
const isCodeFile = (name) =>
  /\.(?:ts|mts|cts|js|mjs|cjs)$/.test(name) && !isDeclaration(name);
const hasSegment = (path, segment) => path.split("/").includes(segment);

function pad(text, width, align = "left") {
  const value = String(text);
  if (value.length >= width) return value;
  const gap = " ".repeat(width - value.length);
  return align === "right" ? gap + value : value + gap;
}

function pct(part, whole, digits = 2) {
  if (!whole) return `${(0).toFixed(digits)}%`;
  return `${((part / whole) * 100).toFixed(digits)}%`;
}

function table(headers, rows, aligns = []) {
  const widths = headers.map((header, index) =>
    Math.max(
      header.length,
      ...rows.map((row) => String(row[index] ?? "").length),
    ),
  );
  const line = (cells) =>
    cells
      .map((cell, index) => pad(cell, widths[index], aligns[index] ?? "left"))
      .join("  ");
  return [
    line(headers),
    widths.map((width) => "-".repeat(width)).join("  "),
    ...rows.map(line),
  ];
}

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

function readTree(root) {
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
function readChurn(root, since) {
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

// ─── tool ownership: resolve every registerTool site to a tool name ─────────

const stripExtension = (path) => path.replace(/\.(?:js|mjs|cjs|ts|tsx)$/, "");
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function resolveSpecifier(fromFile, specifier) {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base,
    `${stripExtension(base)}.ts`,
    `${stripExtension(base)}.tsx`,
    join(base, "index.ts"),
    join(stripExtension(base), "index.ts"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** The parenthesised argument of a call whose `(` is at `open`. */
function callArgument(text, open) {
  let depth = 0;
  let inString = null;
  for (let i = open; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (char === "\\") i += 1;
      else if (char === inString) inString = null;
      continue;
    }
    // A comment inside the argument can hold an apostrophe ("don't") or a
    // stray paren, and reading either as code loses the closing paren: six
    // tool registrations were dropped that way before this branch existed.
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
    if (char === '"' || char === "'" || char === "`") {
      inString = char;
      continue;
    }
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return null;
}

const NAME_LITERAL = /\bname:\s*(["'`])([A-Za-z][A-Za-z0-9_]*)\1/;
const NAME_REFERENCE = /\bname:\s*([A-Za-z_$][\w$]*)\s*[,}\n]/;

/** The tool name declared in a window of text, preferring one before `parameters:` */
function nameInWindow(window) {
  if (!window) return null;
  const parametersAt = window.indexOf("parameters:");
  const head = parametersAt > 0 ? window.slice(0, parametersAt) : window;
  const near = NAME_LITERAL.exec(head);
  if (near) return near[2];
  const anywhere = NAME_LITERAL.exec(window);
  return anywhere ? anywhere[2] : null;
}

/**
 * The tool name a declaration window carries: a string literal, or a constant
 * the literal is bound to (`name: ORCHESTRATE_TOOL`). The second arm is the
 * one that resolves the orchestrator's tool; the first arm alone reported that
 * module as registering nothing.
 */
function toolNameFromWindow(window, fromFile, visited) {
  const literal = nameInWindow(window);
  if (literal) return literal;
  const parametersAt = window.indexOf("parameters:");
  const head = parametersAt > 0 ? window.slice(0, parametersAt) : window;
  const reference = NAME_REFERENCE.exec(head);
  if (!reference || IGNORED_IDENTIFIERS.has(reference[1])) return null;
  return stringConstant(reference[1], fromFile, visited);
}

function declarationIndex(text, identifier) {
  const escaped = escapeRegExp(identifier);
  const patterns = [
    new RegExp(`\\b(?:export\\s+)?(?:async\\s+)?function\\s+${escaped}\\s*\\(`),
    new RegExp(
      `\\b(?:export\\s+)?(?:const|let|var)\\s+${escaped}\\s*(?::[^=]+)?=`,
    ),
    new RegExp(`\\b(?:export\\s+)?(?:const|let|var)\\s+${escaped}\\b[^=]*=`),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) return match.index;
  }
  return -1;
}

/** The module specifier an identifier was imported from, if it was imported. */
function importSpecifierFor(text, identifier) {
  for (const match of text.matchAll(
    /import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g,
  )) {
    const names = match[1]
      .split(",")
      .map((piece) => piece.trim().split(/\s+as\s+/))
      .filter((parts) => parts.length >= 1 && parts[0]);
    for (const parts of names) {
      const local =
        parts.length > 1 ? parts[parts.length - 1].trim() : parts[0].trim();
      if (local === identifier) return match[2];
    }
  }
  const defaultImport = new RegExp(
    `import\\s+${escapeRegExp(identifier)}\\s+from\\s*["']([^"']+)["']`,
  ).exec(text);
  return defaultImport ? defaultImport[1] : null;
}

const IDENTIFIER = /[A-Za-z_$][\w$]*/g;
const IGNORED_IDENTIFIERS = new Set([
  "pi",
  "registerTool",
  "as",
  "typeof",
  "Parameters",
  "ToolDefinition",
  "await",
  "return",
  "const",
  "new",
  "true",
  "false",
  "null",
  "undefined",
]);

/** The string value of a `const X = "..."` declaration, following one import. */
function stringConstant(identifier, fromFile, visited = new Set()) {
  const text = readFileSync(fromFile, "utf8");
  const at = declarationIndex(text, identifier);
  if (at >= 0) {
    const local = /=\s*(["'`])([A-Za-z][A-Za-z0-9_-]*)\1/.exec(
      text.slice(at, at + 400),
    );
    if (local) return local[2];
  }
  const spec = importSpecifierFor(text, identifier);
  const file = spec ? resolveSpecifier(fromFile, spec) : null;
  if (file && !visited.has(`${file}:${identifier}`)) {
    visited.add(`${file}:${identifier}`);
    return stringConstant(identifier, file, visited);
  }
  return null;
}

/**
 * Resolve an expression to a tool name. `depth` bounds the hops and `visited`
 * stops a cycle. The returned object names the identifier that produced the
 * name, so a resolved row can be re-derived by hand. Only the head of the
 * expression is searched for a literal, because a tool definition declares its
 * `name` first and searching further would find a parameter named `name`.
 */
function resolveToolName(expression, fromFile, depth = 0, visited = new Set()) {
  if (depth > 4) return { name: null, via: null };
  const head = expression.slice(0, 800);
  const literal = NAME_LITERAL.exec(head);
  if (literal) return { name: literal[2], via: "literal" };
  const constant = /\bname:\s*([A-Za-z_$][\w$]*)\s*[,}\n]/.exec(head);
  if (constant && !IGNORED_IDENTIFIERS.has(constant[1])) {
    const value = stringConstant(constant[1], fromFile, visited);
    if (value) return { name: value, via: constant[1] };
  }
  const text = readFileSync(fromFile, "utf8");
  for (const match of expression.matchAll(IDENTIFIER)) {
    const identifier = match[0];
    if (IGNORED_IDENTIFIERS.has(identifier)) continue;
    const at = declarationIndex(text, identifier);
    if (at >= 0) {
      const window = text.slice(at, at + 6000);
      const name = toolNameFromWindow(window, fromFile, visited);
      if (name) return { name, via: identifier };
      const initializer = /=\s*([A-Za-z_$][\w$]*)\s*\(/.exec(window);
      if (initializer && !visited.has(`${fromFile}:${initializer[1]}`)) {
        visited.add(`${fromFile}:${initializer[1]}`);
        const target = declarationIndex(text, initializer[1]);
        if (target >= 0) {
          const innerName = toolNameFromWindow(
            text.slice(target, target + 6000),
            fromFile,
            visited,
          );
          if (innerName) return { name: innerName, via: initializer[1] };
        }
        const spec = importSpecifierFor(text, initializer[1]);
        const file = spec ? resolveSpecifier(fromFile, spec) : null;
        if (file) {
          const nested = resolveToolName(
            `${initializer[1]}()`,
            file,
            depth + 1,
            visited,
          );
          if (nested.name) return nested;
        }
      }
      continue;
    }
    const spec = importSpecifierFor(text, identifier);
    const file = spec ? resolveSpecifier(fromFile, spec) : null;
    if (!file) continue;
    const declared = readFileSync(file, "utf8");
    const importedAt = declarationIndex(declared, identifier);
    if (importedAt < 0) continue;
    const window = declared.slice(importedAt, importedAt + 6000);
    const name = toolNameFromWindow(window, file, visited);
    if (name) return { name, via: identifier };
    const initializer = /=\s*([A-Za-z_$][\w$]*)\s*\(/.exec(window);
    if (initializer) {
      const nested = resolveToolName(
        `${initializer[1]}()`,
        file,
        depth + 1,
        visited,
      );
      if (nested.name) return nested;
    }
  }
  return { name: null, via: null };
}

function dedupeByName(rows) {
  const seen = new Map();
  for (const row of rows) if (!seen.has(row.name)) seen.set(row.name, row);
  return [...seen.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

function lineNumberOf(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1)
    if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

/**
 * Every tool name the tree registers, mapped to the module that registers it.
 * Comment lines are skipped: a comment that names `registerTool(` describes the
 * mechanism, it does not register anything.
 */
function readToolOwnership(modules, root) {
  const owned = new Map();
  const unresolved = [];
  for (const module of modules.values()) {
    const names = [];
    for (const file of module.files) {
      const abs = join(root, file.rel);
      const text = readFileSync(abs, "utf8");
      let offset = 0;
      for (const line of text.split("\n")) {
        const trimmed = line.trimStart();
        if (
          !trimmed.startsWith("//") &&
          !trimmed.startsWith("*") &&
          line.includes("registerTool(")
        ) {
          for (const hit of line.matchAll(/registerTool\(/g)) {
            const open = offset + hit.index + "registerTool".length;
            const argument = callArgument(text, open);
            const site = `${file.rel}:${lineNumberOf(text, open)}`;
            if (argument === null) {
              unresolved.push({
                module: module.key,
                site,
                argument: "(unbalanced parentheses: no closing paren found)",
              });
              continue;
            }
            const resolved = resolveToolName(argument, abs);
            if (resolved.name)
              names.push({ name: resolved.name, site, via: resolved.via });
            else
              unresolved.push({
                module: module.key,
                site,
                argument: argument.trim().slice(0, 120),
              });
          }
        }
        offset += line.length + 1;
      }
    }
    if (names.length) owned.set(module.key, dedupeByName(names));
  }
  return { owned, unresolved };
}

// ─── availability: which extensions load by default ─────────────────────────

function readManifest(root) {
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

function availabilityFor(root, module, availability) {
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
function readHarnessImports(root, modules, harnessFiles) {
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

function harnessFileList(root) {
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
function readInstrumentEvidence(root, modules, toolNames) {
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

// ─── the corpus: script invocations, from toolCall arguments only ───────────

/**
 * How often a script's file name appears in a command that ran. Only the
 * `arguments` of a `toolCall` part are read: a session that mentions the path
 * in prose, or a result that prints it, is not an invocation. This is the one
 * count this reader owns, and it exists because the tool census answers a
 * per-tool question and cannot answer a per-path one.
 */
function readScriptInvocations(corpusDir, scriptPaths, untilMs) {
  const counts = new Map(scriptPaths.map((path) => [path, 0]));
  const sessionsWith = new Map(scriptPaths.map((path) => [path, new Set()]));
  const byBase = new Map(scriptPaths.map((path) => [basename(path), path]));
  let files = 0;
  let calls = 0;
  const visit = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "archive" && dir === corpusDir) continue;
        visit(full);
        continue;
      }
      if (!entry.name.endsWith(".jsonl")) continue;
      // A live corpus grows while it is read. `--corpus-until` bounds the read
      // by file mtime so a second run over the same instant counts the same
      // files, which is the only way this arm can be re-derived.
      if (untilMs !== null && statSync(full).mtimeMs > untilMs) continue;
      files += 1;
      let text;
      try {
        text = readFileSync(full, "utf8");
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        if (!line.includes("toolCall")) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        const content = parsed?.message?.content;
        if (!Array.isArray(content)) continue;
        for (const part of content) {
          if (part?.type !== "toolCall") continue;
          calls += 1;
          const argumentText = JSON.stringify(part.arguments ?? {});
          for (const [base, path] of byBase) {
            if (!argumentText.includes(base)) continue;
            const at = argumentText.indexOf(base);
            const before = argumentText.slice(Math.max(0, at - 160), at);
            if (!/scripts\//.test(before)) continue;
            counts.set(path, counts.get(path) + 1);
            sessionsWith.get(path).add(full);
          }
        }
      }
    }
  };
  visit(corpusDir);
  return { files, calls, counts, sessionsWith };
}

// ─── scripts: wired or not ──────────────────────────────────────────────────

function readScriptCensus(root) {
  const scripts = [];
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
      if (
        !/\.(?:mjs|cjs|js)$/.test(file) ||
        isDeclaration(basename(file)) ||
        basename(file) === SELF
      )
        continue;
      scripts.push(rel(root, file));
    }
  }
  const wiring = [];
  for (const base of [".", ...PACKAGES.map((pkg) => `packages/${pkg}`)]) {
    const path = join(root, base, "package.json");
    if (existsSync(path))
      wiring.push({ path: rel(root, path), text: readFileSync(path, "utf8") });
  }
  const workflowDir = join(root, ".github/workflows");
  if (existsSync(workflowDir)) {
    for (const file of walkFiles(workflowDir))
      wiring.push({ path: rel(root, file), text: readFileSync(file, "utf8") });
  }
  for (const source of UNIT_SOURCES) {
    const abs = join(root, source);
    if (!existsSync(abs)) continue;
    for (const file of walkFiles(abs)) {
      if (
        !/\.ts$/.test(file) ||
        isDeclaration(basename(file)) ||
        isTestFile(basename(file))
      )
        continue;
      wiring.push({ path: rel(root, file), text: readFileSync(file, "utf8") });
    }
  }
  return scripts.sort().map((path) => {
    const name = basename(path);
    const wiredBy = wiring
      .filter((entry) => entry.text.includes(name))
      .map((entry) => entry.path);
    return { path, name, wiredBy };
  });
}

// ─── skills ─────────────────────────────────────────────────────────────────

function parseFrontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match) return {};
  const fields = {};
  let key = null;
  for (const line of match[1].split("\n")) {
    const pair = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (pair) {
      key = pair[1];
      fields[key] = pair[2].trim();
      continue;
    }
    if (key && /^\s+\S/.test(line))
      fields[key] = `${fields[key]} ${line.trim()}`.trim();
  }
  return fields;
}

function readSkills(root, usage) {
  const rows = [];
  for (const [pack, base] of [
    ["core", "packages/core/skills"],
    ["pack", "packages/skills/skills"],
  ]) {
    const abs = join(root, base);
    if (!existsSync(abs)) continue;
    for (const entry of readdirSync(abs, { withFileTypes: true }).sort(
      (a, b) => (a.name < b.name ? -1 : 1),
    )) {
      if (!entry.isDirectory()) continue;
      const skillPath = join(abs, entry.name, "SKILL.md");
      if (!existsSync(skillPath)) continue;
      const text = readFileSync(skillPath, "utf8");
      const fields = parseFrontmatter(text);
      const name = fields.name || entry.name;
      const description = (fields.description ?? "").replace(
        /^["']|["']$/g,
        "",
      );
      const counters = usage[name] ?? null;
      rows.push({
        pack,
        name,
        path: rel(root, skillPath),
        bodyLines: countLines(text),
        catalogChars: name.length + description.length,
        status: fields.status ?? null,
        verdict: fields.verdict ?? null,
        counters,
      });
    }
  }
  return rows.sort((a, b) =>
    a.pack === b.pack ? (a.name < b.name ? -1 : 1) : a.pack === "core" ? -1 : 1,
  );
}

// ─── settings keys ──────────────────────────────────────────────────────────

function flattenLeaves(value) {
  const leaves = new Map();
  const walk = (node, path) => {
    if (node === null || typeof node !== "object" || Array.isArray(node)) {
      leaves.set(path, node);
      return;
    }
    for (const [key, child] of Object.entries(node))
      walk(child, path ? `${path}.${key}` : key);
  };
  walk(value, "");
  return leaves;
}

/**
 * The schema's declared key paths, and the question that matters for a live
 * settings file: is this key covered? Three shapes cover a key, and treating
 * only the first as coverage reports drift that is not there:
 *
 *   - `properties` names the segment;
 *   - an ancestor declares `patternProperties`, which is how `braid.contrib`
 *     admits one key per extension;
 *   - an ancestor is an object whose `properties` is empty, which is how
 *     `braid.modules` admits one key per extension id.
 *
 * Anything else is a key the schema does not describe, which is a fact about
 * the schema and the reader, not a defect in either.
 */
function readSchemaCoverage(schema) {
  const paths = new Set();
  let leaves = 0;
  const collect = (node, prefix) => {
    if (!node || typeof node !== "object" || !node.properties) return;
    for (const [key, child] of Object.entries(node.properties)) {
      const path = prefix ? `${prefix}.${key}` : key;
      paths.add(path);
      const hasChildren =
        child &&
        typeof child === "object" &&
        (child.properties || child.items?.properties);
      if (hasChildren) collect(child, path);
      else leaves += 1;
      if (child?.items) collect(child.items, path);
    }
  };
  collect(schema, "");
  const covers = (key) => {
    let node = schema;
    for (const segment of key.split(".")) {
      const child = node?.properties?.[segment];
      if (!child) {
        if (node?.patternProperties) return true;
        if (
          node?.type === "object" &&
          Object.keys(node.properties ?? {}).length === 0
        )
          return true;
        return false;
      }
      node = child;
    }
    return true;
  };
  return { paths, leaves, covers };
}

function readSettingsKeys(settingsPath, configPath, schemaPath) {
  let schema = null;
  if (schemaPath && existsSync(schemaPath)) {
    try {
      schema = readSchemaCoverage(JSON.parse(readFileSync(schemaPath, "utf8")));
    } catch {
      /* a schema that does not parse leaves the declared set empty, and the row says so */
    }
  }
  const declared = schema ? schema.paths : new Set();
  const covers = schema ? schema.covers : () => false;
  const setKeys = new Map();
  const read = (path, label) => {
    if (!path || !existsSync(path)) return;
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return;
    }
    for (const [key, value] of flattenLeaves(parsed)) {
      if (!key.startsWith("braid.")) continue;
      setKeys.set(key, { value, file: label });
    }
  };
  read(settingsPath, "settings.json");
  const fromSettings = new Set(setKeys.keys());
  read(configPath, "braid/config.json");
  const fromConfig = new Set(
    [...setKeys.keys()].filter((key) => !fromSettings.has(key)),
  );
  return {
    declared,
    leaves: schema ? schema.leaves : 0,
    covers,
    setKeys,
    fromConfig,
  };
}

// ─── symbols ────────────────────────────────────────────────────────────────

function readSymbols(deadCodeJson, top, root) {
  const exportsByName = new Map();
  for (const symbol of deadCodeJson?.symbols?.deadExports ?? []) {
    const list = exportsByName.get(symbol.name) ?? [];
    list.push(symbol.file);
    exportsByName.set(symbol.name, list);
  }
  return [...(deadCodeJson?.symbols?.deadExports ?? [])]
    .sort((a, b) => b.loc - a.loc)
    .slice(0, top)
    .map((symbol) => ({
      name: symbol.name,
      loc: symbol.loc,
      ownRefs: symbol.ownRefs,
      file: rel(root, symbol.file) || symbol.file,
      duplicateOf: (exportsByName.get(symbol.name) ?? [])
        .filter((file) => file !== symbol.file)
        .map((file) => rel(root, file)),
    }));
}

// ─── the join ───────────────────────────────────────────────────────────────

function buildModuleRows({
  root,
  tree,
  churn,
  owned,
  unresolved,
  availability,
  guards,
  instruments,
  use,
  useWide,
}) {
  const callCounts = new Map(
    (use?.tools ?? []).map((tool) => [tool.name, tool.calls]),
  );
  const wideCounts = new Map(
    (useWide?.tools ?? []).map((tool) => [tool.name, tool.calls]),
  );
  const sessionCounts = new Map(
    (use?.tools ?? []).map((tool) => [tool.name, tool.sessions]),
  );
  const totalCalls = (use?.tools ?? []).reduce(
    (sum, tool) => sum + tool.calls,
    0,
  );
  const windowCalls = use?.join?.uniqueCalls ?? 0;

  const filesToModule = new Map();
  for (const module of tree.modules.values())
    for (const file of module.files) filesToModule.set(file.rel, module.key);

  const churnByModule = new Map();
  for (const module of tree.modules.values()) {
    const set = new Set(module.files.map((file) => file.rel));
    let commits = 0;
    for (const commit of churn)
      if (commit.files.some((file) => set.has(file))) commits += 1;
    churnByModule.set(module.key, commits);
  }

  // The import graph, pointing the way the use flows: an edge from a module to
  // the module it imports, then read backwards so a library's use is inherited
  // from whatever reaches it. Reading the edges forwards reports the bootstrap
  // file as the busiest module in the tree, which is how this rule was caught.
  const importedByOf = new Map();
  for (const module of tree.modules.values()) {
    for (const file of module.files) {
      const abs = join(root, file.rel);
      const text = readFileSync(abs, "utf8");
      for (const match of text.matchAll(/from\s+["']([^"']+)["']/g)) {
        const target = resolveSpecifier(abs, match[1]);
        if (!target) continue;
        const key = filesToModule.get(rel(root, target));
        if (!key || key === module.key) continue;
        if (!importedByOf.has(key)) importedByOf.set(key, new Set());
        importedByOf.get(key).add(module.key);
      }
    }
  }

  const rows = [];
  for (const module of tree.modules.values()) {
    const tools = owned.get(module.key) ?? [];
    const direct = tools.reduce(
      (sum, tool) => sum + (callCounts.get(tool.name) ?? 0),
      0,
    );
    const wide = tools.reduce(
      (sum, tool) => sum + (wideCounts.get(tool.name) ?? 0),
      0,
    );
    const sessions = tools.reduce(
      (sum, tool) => sum + (sessionCounts.get(tool.name) ?? 0),
      0,
    );
    const inferredFrom = new Set();
    // A tool-less module has no call of its own. What it does have is a set of
    // tools whose code path runs through it, and that set is the structural
    // fact. Summing the calls of those tools was tried and rejected: almost
    // every library reaches the module that registers `bash`, so sixteen
    // libraries each reported 75% of the corpus. That number cannot be true for
    // all of them at once, so what is printed is the count of tools that reach
    // the module, not a share of calls it cannot earn.
    const reaching = new Set(tools.map((tool) => tool.name));
    {
      const queue = [...(importedByOf.get(module.key) ?? [])];
      const seen = new Set(queue);
      while (queue.length) {
        const key = queue.shift();
        for (const tool of owned.get(key) ?? []) {
          reaching.add(tool.name);
          inferredFrom.add(key);
        }
        for (const next of importedByOf.get(key) ?? []) {
          if (!seen.has(next)) {
            seen.add(next);
            queue.push(next);
          }
        }
      }
    }
    const calls = direct;
    rows.push({
      ...module,
      commits: churnByModule.get(module.key) ?? 0,
      tools,
      calls,
      directCalls: direct,
      reach: reaching.size,
      reachingFrom: [...inferredFrom].sort(),
      importers: importedByOf.get(module.key)?.size ?? 0,
      sessions,
      useShare: totalCalls ? calls / totalCalls : 0,
      wideCalls: wide,
      availability: availabilityFor(root, module, availability),
      guards: [...(guards.get(module.key) ?? [])].sort(),
      docs: [...(instruments.docs.get(module.key) ?? [])].sort(),
      scripts: [...(instruments.scripts.get(module.key) ?? [])].sort(),
    });
  }
  rows.sort((a, b) =>
    a.package === b.package
      ? a.name < b.name
        ? -1
        : 1
      : a.package < b.package
        ? -1
        : 1,
  );
  return { rows, totalCalls, windowCalls, unresolved };
}

function quadrantOf(row, options) {
  return `${row.commits >= options.hotCommits ? "hot" : "cold"}/${row.useShare >= options.nearZeroShare ? "used" : "near-zero"}`;
}

function quadrants(rows, options) {
  const keys = ["hot/used", "hot/near-zero", "cold/used", "cold/near-zero"];
  const buckets = new Map(
    keys.map((key) => [key, { modules: 0, loc: 0, files: 0, commits: 0 }]),
  );
  for (const row of rows) {
    const bucket = buckets.get(quadrantOf(row, options));
    bucket.modules += 1;
    bucket.loc += row.loc;
    bucket.files += row.files.length;
    bucket.commits += row.commits;
  }
  return buckets;
}

// ─── output ─────────────────────────────────────────────────────────────────

function windowLine(use) {
  if (!use) return "no use input";
  const corpus = use.corpus ?? {};
  const span =
    corpus.firstTimestamp && corpus.lastTimestamp
      ? `${corpus.firstTimestamp.slice(0, 10)} to ${corpus.lastTimestamp.slice(0, 10)}`
      : "unknown span";
  return [
    `${corpus.files ?? 0} session files, ${corpus.sessionsWithCalls ?? 0} with a call, ${corpus.projectDirs ?? 0} project dirs`,
    `corpus span ${span}`,
    `window ${corpus.since ? corpus.since.slice(0, 10) : "open"} to ${corpus.until ? corpus.until.slice(0, 10) : "now"}`,
    `${use.join?.uniqueCalls ?? 0} unique calls`,
  ].join(" | ");
}

function report({
  options,
  tree,
  joined,
  churnCount,
  use,
  useWide,
  scripts,
  invocations,
  skills,
  settings,
  symbols,
  boxes,
}) {
  const out = [];
  const rows = joined.rows;
  const over = rows
    .filter((row) => row.loc >= options.threshold)
    .sort((a, b) => b.loc - a.loc);
  const allLoc = rows.reduce((sum, row) => sum + row.loc, 0);
  const overLoc = over.reduce((sum, row) => sum + row.loc, 0);

  out.push("maintenance census: what each module costs, against what it does");
  out.push(
    options.noChurn
      ? "churn window: not read (--no-churn)"
      : `churn window: since ${options.churnSince}, ${churnCount} commits`,
  );
  out.push(`use window: ${windowLine(use)}`);
  if (useWide) out.push(`wide window: ${windowLine(useWide)}`);
  out.push(
    `modules: ${rows.length} production modules, ${over.length} at or above ${options.threshold} LOC (${pct(overLoc, allLoc, 1)} of ${allLoc} LOC)`,
  );
  out.push(
    `cuts: near-zero use = under ${(options.nearZeroShare * 100).toFixed(1)}% of the window's calls; hot = at least ${options.hotCommits} commits in the churn window`,
  );
  out.push("");

  out.push(`MODULES at or above ${options.threshold} production LOC, by LOC`);
  out.push(
    ...table(
      [
        "package",
        "module",
        "files",
        "loc",
        "commits",
        "tools",
        "calls",
        "reach",
        "use%",
        "guards",
        "named",
        "importers",
        "avail",
        "quadrant",
      ],
      over.map((row) => [
        row.package,
        row.name,
        row.files.length,
        row.loc,
        row.commits,
        row.tools.map((tool) => tool.name).join(",") || "-",
        row.directCalls,
        row.reach,
        (row.useShare * 100).toFixed(3),
        row.guards.length,
        row.docs.length + row.scripts.length,
        row.importers,
        row.availability,
        quadrantOf(row, options),
      ]),
      [
        "left",
        "left",
        "right",
        "right",
        "right",
        "left",
        "right",
        "right",
        "right",
        "right",
        "right",
        "right",
        "left",
        "left",
      ],
    ),
  );
  const tail = rows.filter((row) => row.loc < options.threshold);
  out.push(
    `tail: ${tail.length} modules under the threshold, ${tail.reduce((sum, row) => sum + row.loc, 0)} LOC, ${tail.reduce((sum, row) => sum + row.files.length, 0)} files`,
  );
  out.push("");

  out.push(
    "QUADRANTS over every module (LOC, files and churn are summed per bucket)",
  );
  const totalCommits = [...boxes.values()].reduce(
    (sum, bucket) => sum + bucket.commits,
    0,
  );
  out.push(
    ...table(
      [
        "quadrant",
        "modules",
        "loc",
        "loc%",
        "files",
        "file%",
        "commits",
        "churn%",
      ],
      [...boxes.entries()].map(([key, bucket]) => [
        key,
        bucket.modules,
        bucket.loc,
        pct(bucket.loc, allLoc, 1),
        bucket.files,
        pct(
          bucket.files,
          rows.reduce((sum, row) => sum + row.files.length, 0),
          1,
        ),
        bucket.commits,
        pct(bucket.commits, totalCommits, 1),
      ]),
      ["left", "right", "right", "right", "right", "right", "right", "right"],
    ),
  );
  out.push("");

  out.push("PACKAGES: harness LOC against production LOC");
  out.push(
    ...table(
      [
        "package",
        "prod files",
        "prod loc",
        "harness files",
        "harness loc",
        "harness/prod",
      ],
      [...tree.packages.entries()]
        .sort((a, b) => b[1].prodLoc - a[1].prodLoc)
        .map(([pkg, row]) => [
          pkg,
          row.prodFiles,
          row.prodLoc,
          row.harnessFiles,
          row.harnessLoc,
          row.prodLoc ? (row.harnessLoc / row.prodLoc).toFixed(2) : "n/a",
        ]),
      ["left", "right", "right", "right", "right", "right"],
    ),
  );
  out.push("");

  const toolToModule = new Map();
  for (const row of rows)
    for (const tool of row.tools)
      toolToModule.set(tool.name, `${row.package}:${row.name}`);
  out.push(
    `TOOLS by calls in the use window, top ${options.top}, with the module that registers them`,
  );
  out.push(
    ...table(
      ["tool", "calls", "share", "sessions", "error", "median chars", "module"],
      (use?.tools ?? [])
        .filter((tool) => /^[a-z][a-z0-9_]*$/.test(tool.name))
        .slice(0, options.top)
        .map((tool) => [
          tool.name,
          tool.calls,
          pct(tool.calls, joined.totalCalls, 2),
          tool.sessions,
          tool.errorRate === null || tool.errorRate === undefined
            ? "n/a"
            : pct(tool.errorRate, 1, 1),
          tool.medianChars ?? "n/a",
          toolToModule.get(tool.name) ?? "pi builtin or third party",
        ]),
      ["left", "right", "right", "right", "right", "right", "left"],
    ),
  );
  out.push("");

  out.push(
    "SCRIPTS: wired where, and how often the path appears in a command that ran",
  );
  out.push(
    ...table(
      ["script", "wired by", "ran"],
      scripts
        .map((script) => [
          script.path,
          script.wiredBy.length
            ? script.wiredBy.slice(0, 2).join(",")
            : "nothing",
          invocations ? (invocations.counts.get(script.path) ?? 0) : "not read",
        ])
        .sort(
          (a, b) =>
            (typeof b[2] === "number" ? b[2] : -1) -
            (typeof a[2] === "number" ? a[2] : -1),
        ),
      ["left", "left", "right"],
    ),
  );
  out.push(
    `scripts: ${scripts.length} files, ${scripts.filter((script) => script.wiredBy.length).length} wired, ${scripts.filter((script) => !script.wiredBy.length).length} wired nowhere`,
  );
  if (invocations)
    out.push(
      `corpus read for invocations: ${invocations.files} session files, ${invocations.calls} tool calls`,
    );
  out.push("");

  out.push(
    "SKILLS: durable counters against the catalog bytes each one injects per turn",
  );
  out.push(
    ...table(
      [
        "pack",
        "skill",
        "catalog chars",
        "suggested",
        "loaded",
        "claimed",
        "actual",
        "verdict",
      ],
      skills.map((skill) => [
        skill.pack,
        skill.name,
        skill.catalogChars,
        skill.counters ? skill.counters.suggested : "-",
        skill.counters ? skill.counters.loaded : "-",
        skill.counters ? skill.counters.claimed : "-",
        skill.counters ? skill.counters.actual : "-",
        skill.verdict ?? "-",
      ]),
      ["left", "left", "right", "right", "right", "right", "right", "left"],
    ),
  );
  out.push(
    `catalog cost per turn: ${skills.reduce((sum, skill) => sum + skill.catalogChars, 0)} chars over ${skills.length} skills (name plus description, the part the catalog injects)`,
  );
  out.push("");

  out.push(
    "SETTINGS: braid.* keys the operator sets, against the schema's declared key paths",
  );
  const covered = [...settings.setKeys.keys()].filter((key) =>
    settings.covers(key),
  );
  out.push(
    `declared key paths in the schema: ${settings.declared.size} (${settings.leaves} leaves); set by the operator: ${settings.setKeys.size}; of those, covered: ${covered.length}`,
  );
  out.push(
    `set but not covered by the schema: ${[...settings.setKeys.keys()].filter((key) => !settings.covers(key)).join(", ") || "none"}`,
  );
  out.push(
    `from braid/config.json rather than pi's settings.json: ${settings.fromConfig.size}`,
  );
  out.push("");

  out.push(
    `SYMBOLS: the ${symbols.length} largest dead-export candidates, with a same-name export elsewhere as a duplicate hint`,
  );
  out.push(
    ...table(
      ["symbol", "loc", "own refs", "file", "same name exported in"],
      symbols.map((symbol) => [
        symbol.name,
        symbol.loc,
        symbol.ownRefs,
        symbol.file,
        symbol.duplicateOf.join(",") || "-",
      ]),
      ["left", "right", "right", "left", "left"],
    ),
  );
  out.push("");

  if (joined.unresolved.length) {
    out.push(
      `UNRESOLVED registerTool sites (${joined.unresolved.length}): no tool name could be read from the expression`,
    );
    for (const site of joined.unresolved)
      out.push(`  ${site.site}  ${site.argument}`);
    out.push("");
  }
  return out.join("\n").replace(/\n+$/, "");
}

// ─── main ───────────────────────────────────────────────────────────────────

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (!options.use) {
    process.stderr.write(
      `--use <tool-usage-census --json> is required: this reader joins, it does not count calls\n\n${USAGE}\n`,
    );
    return 2;
  }
  const readJson = (path, label) => {
    if (!path) return null;
    const abs = resolve(path);
    if (!existsSync(abs)) {
      process.stderr.write(`${label} not readable: ${abs}\n`);
      return null;
    }
    try {
      return JSON.parse(readFileSync(abs, "utf8"));
    } catch (error) {
      process.stderr.write(`${label} is not JSON: ${error.message}\n`);
      return null;
    }
  };
  const use = readJson(options.use, "--use");
  if (!use) return 2;
  const useWide = readJson(options.useWide, "--use-wide");
  const deadCode = readJson(options.deadCode, "--dead-code");
  if (options.useWide && !useWide) return 2;

  const root = options.root ? resolve(options.root) : REPO_ROOT;
  if (!existsSync(root)) {
    process.stderr.write(`--root not readable: ${root}\n`);
    return 2;
  }
  let churn = [];
  if (!options.noChurn) {
    try {
      churn = readChurn(root, options.churnSince);
    } catch (error) {
      process.stderr.write(`git log failed in ${root}: ${error.message}\n`);
      return 2;
    }
  }
  const tree = readTree(root);
  const { owned, unresolved } = readToolOwnership(tree.modules, root);
  const availability = readManifest(root);
  const guards = readHarnessImports(root, tree.modules, harnessFileList(root));
  const instruments = readInstrumentEvidence(root, tree.modules, owned);
  const joined = buildModuleRows({
    root,
    tree,
    churn,
    owned,
    unresolved,
    availability,
    guards,
    instruments,
    use,
    useWide,
  });
  const boxes = quadrants(joined.rows, options);
  const scripts = readScriptCensus(root);
  let invocations = null;
  if (options.corpus) {
    if (!existsSync(options.corpus)) {
      process.stderr.write(`corpus not readable: ${options.corpus}\n`);
      return 2;
    }
    invocations = readScriptInvocations(
      resolve(options.corpus),
      scripts.map((script) => script.path),
      options.corpusUntil,
    );
  }
  const usage =
    options.skillsUsage && existsSync(options.skillsUsage)
      ? JSON.parse(readFileSync(options.skillsUsage, "utf8"))
      : {};
  const skills = readSkills(root, usage);
  const settings = readSettingsKeys(
    options.settings,
    options.braidConfig,
    options.schema,
  );
  const symbols = readSymbols(deadCode, options.top, root);

  const payload = {
    churnSince: options.churnSince,
    churnRead: !options.noChurn,
    commitsInWindow: churn.length,
    cuts: {
      threshold: options.threshold,
      nearZeroShare: options.nearZeroShare,
      hotCommits: options.hotCommits,
    },
    window: {
      since: use.corpus?.since ?? null,
      until: use.corpus?.until ?? null,
      uniqueCalls: use.join?.uniqueCalls ?? 0,
      sessions: use.corpus?.files ?? 0,
      sessionsWithCalls: use.corpus?.sessionsWithCalls ?? 0,
      wideSince: useWide?.corpus?.since ?? null,
      wideUntil: useWide?.corpus?.until ?? null,
    },
    modules: joined.rows.map((row) => ({
      package: row.package,
      module: row.name,
      dir: row.dir,
      files: row.files.length,
      loc: row.loc,
      commits: row.commits,
      tools: row.tools.map((tool) => ({
        name: tool.name,
        site: tool.site,
        calls: use.tools?.find((entry) => entry.name === tool.name)?.calls ?? 0,
        wide:
          useWide?.tools?.find((entry) => entry.name === tool.name)?.calls ?? 0,
      })),
      directCalls: row.directCalls,
      reach: row.reach,
      reachingFrom: row.reachingFrom,
      importers: row.importers,
      useShare: Number(row.useShare.toFixed(8)),
      availability: row.availability,
      guards: row.guards,
      docs: row.docs,
      scripts: row.scripts,
      quadrant: quadrantOf(row, options),
    })),
    quadrants: Object.fromEntries(boxes),
    packages: Object.fromEntries(tree.packages),
    scripts: scripts.map((script) => ({
      ...script,
      ran: invocations ? (invocations.counts.get(script.path) ?? 0) : null,
      sessions: invocations
        ? (invocations.sessionsWith.get(script.path)?.size ?? 0)
        : null,
    })),
    invocations: invocations
      ? { files: invocations.files, calls: invocations.calls }
      : null,
    skills: skills.map((skill) => ({
      pack: skill.pack,
      name: skill.name,
      catalogChars: skill.catalogChars,
      counters: skill.counters,
      verdict: skill.verdict,
    })),
    settings: {
      declared: settings.declared.size,
      set: [...settings.setKeys.entries()].map(([key, detail]) => ({
        key,
        file: detail.file,
      })),
      declaredLeaves: settings.leaves,
      undeclared: [...settings.setKeys.keys()].filter(
        (key) => !settings.covers(key),
      ),
    },
    symbols,
    unresolved: joined.unresolved,
  };

  if (options.json)
    writeFileSync(
      resolve(options.json),
      `${JSON.stringify(payload, null, 2)}\n`,
      "utf8",
    );
  if (!options.quiet) {
    process.stdout.write(
      `${report({ options, tree, joined, churnCount: churn.length, use, useWide, scripts, invocations, skills, settings, symbols, boxes })}\n`,
    );
  }
  return 0;
}

process.exitCode = main();
