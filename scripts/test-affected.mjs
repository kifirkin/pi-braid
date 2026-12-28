#!/usr/bin/env node
/**
 * test-affected.mjs - the developer inner loop: build once, run the tests that
 * the working-tree change can reach.
 *
 * Usage:
 *   npm run test:fast                        map `git diff` + untracked files
 *   npm run test:fast -- <test files...>     run explicit core runtime tests
 *
 * The build is incremental: `tsc` emits into packages/core/dist and keeps its
 * tsbuildinfo beside it, so an unchanged tree costs one typecheck pass and a
 * changed file costs that file's emit. The full chain still runs a clean build;
 * this command never wipes dist.
 *
 * The mapping is a static import graph over the core runtime fixtures and
 * packages/core/src. A fixture is affected when it imports (directly or
 * transitively) a changed file. A small set of config/settings sanity fixtures
 * runs on every invocation so a local loop catches configuration breakage
 * before the full suite does. Non-core package changes are named but their
 * suites are not run here.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");
const coreRoot = join(root, "packages", "core");
const testRoot = join(coreRoot, "test", "runtime");

/** Extra non-core sanity tests driven beside the core build. */
const EXTRA_SANITY = [
  {
    name: "controller config",
    cwd: join(root, "packages", "contrib"),
    argv: [process.execPath, "--test", "controller/test/config.test.mjs"],
  },
];

/** Always part of the inner loop; each file is small and covers config/runner wiring. */
const SANITY_TESTS = [
  "test-manifest-consistency.mjs",
  "test-runner-named-files.mjs",
  "lib/test-settings-writer.mjs",
  "lib/test-settings-path-env.mjs",
  "lib/test-context-limit-config.mjs",
  "core/test-role-setting-settings.mjs",
  "scripts/test-check-artifact-staleness.mjs",
];

const IMPORT_PATTERNS = [
  /\bfrom\s+["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\bimport\s+["']([^"']+)["']/g,
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
];

function walk(dir, accept, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (
      entry.name === "node_modules" ||
      entry.name === "dist" ||
      entry.name === ".git"
    )
      continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, accept, out);
    else if (accept(full)) out.push(full);
  }
  return out;
}

function resolveSpecifier(fromFile, specifier) {
  if (specifier.startsWith("pi-braid/")) {
    const sub = specifier.slice("pi-braid/".length);
    return sub === "lib"
      ? join(coreRoot, "src", "lib", "public.ts")
      : join(coreRoot, "src", sub);
  }
  if (specifier === "pi-braid") return join(coreRoot, "src", "index.ts");
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = new Set([base]);
  if (base.endsWith(".js")) {
    candidates.add(base.slice(0, -3) + ".ts");
    candidates.add(base.slice(0, -3) + ".mjs");
  } else if (base.endsWith(".mjs")) {
    candidates.add(base.slice(0, -4) + ".ts");
  } else {
    for (const ext of [".ts", ".mjs", ".js"]) candidates.add(base + ext);
  }
  const distMarker = `${sep}dist${sep}`;
  if (base.includes(distMarker)) {
    const srcBase = base.replace(distMarker, `${sep}src${sep}`);
    candidates.add(
      srcBase.endsWith(".js") ? `${srcBase.slice(0, -3)}.ts` : srcBase,
    );
  }
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile())
      return resolve(candidate);
  }
  return null;
}

function buildGraph() {
  const files = [
    ...walk(join(coreRoot, "src"), (file) => /\.(ts|mts)$/.test(file)),
    ...walk(join(coreRoot, "test"), (file) => /\.(mjs|ts)$/.test(file)),
  ];
  const known = new Set(files.map((file) => resolve(file)));
  const reverse = new Map();
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const seen = new Set();
    for (const pattern of IMPORT_PATTERNS) {
      pattern.lastIndex = 0;
      for (const match of text.matchAll(pattern)) {
        const target = resolveSpecifier(file, match[1]);
        if (!target || !known.has(target)) continue;
        if (!seen.has(target)) {
          seen.add(target);
          if (!reverse.has(target)) reverse.set(target, new Set());
          reverse.get(target).add(resolve(file));
        }
      }
    }
  }
  return reverse;
}

function changedFiles() {
  const changed = new Set();
  const diff = spawnSync("git", ["diff", "--name-only", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  });
  if (diff.status !== 0) {
    console.error(`test:fast: git diff failed: ${diff.stderr.trim()}`);
    process.exit(1);
  }
  for (const line of diff.stdout.split("\n")) {
    if (line.trim() !== "") changed.add(resolve(root, line.trim()));
  }
  const untracked = spawnSync(
    "git",
    ["ls-files", "--others", "--exclude-standard"],
    {
      cwd: root,
      encoding: "utf8",
    },
  );
  if (untracked.status === 0) {
    for (const line of untracked.stdout.split("\n")) {
      if (line.trim() !== "") changed.add(resolve(root, line.trim()));
    }
  }
  return changed;
}

function affectsTests(changed, reverse) {
  const manifest = JSON.parse(
    readFileSync(join(testRoot, "fixture-manifest.json"), "utf8"),
  );
  const notFixtures = new Set(Object.keys(manifest.notFixtures ?? {}));
  const tests = new Set();
  const queue = [...changed];
  const visited = new Set(queue);
  while (queue.length > 0) {
    const file = queue.shift();
    if (file.startsWith(testRoot + sep) && file.endsWith(".mjs")) {
      const rel = relative(testRoot, file).split(sep).join("/");
      if (!notFixtures.has(rel)) tests.add(rel);
    }
    for (const dependent of reverse.get(file) ?? []) {
      if (visited.has(dependent)) continue;
      visited.add(dependent);
      queue.push(dependent);
    }
  }
  return tests;
}

function explicitTests(args) {
  const selected = new Set();
  for (const arg of args) {
    const absolute = resolve(root, arg);
    const candidates = [
      absolute,
      resolve(coreRoot, arg),
      resolve(testRoot, arg),
    ];
    const found = candidates.find(
      (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
    );
    if (!found) {
      console.error(`test:fast: no test file matches "${arg}"`);
      process.exit(1);
    }
    if (!found.startsWith(testRoot + sep)) {
      console.error(
        `test:fast: "${arg}" is outside the core runtime suite; run its package suite`,
      );
      process.exit(1);
    }
    selected.add(relative(testRoot, found).split(sep).join("/"));
  }
  return selected;
}

function runTool(argv, cwd) {
  return new Promise((settle) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", (error) =>
      settle({ status: 1, error, out: out.join(""), err: err.join("") }),
    );
    child.on("close", (status) =>
      settle({ status: status ?? 1, out: out.join(""), err: err.join("") }),
    );
  });
}

const args = process.argv.slice(2).filter((arg) => arg !== "--");
const sanity = new Set(SANITY_TESTS);
let selected;
let changedForMessage = [];
let nonCoreChanged = [];

if (args.length > 0) {
  selected = new Set([...explicitTests(args), ...sanity]);
} else {
  const changed = changedFiles();
  const reverse = buildGraph();
  selected = new Set([...affectsTests(changed, reverse), ...sanity]);
  changedForMessage = [...changed]
    .map((file) => relative(root, file).split(sep).join("/"))
    .filter((file) => existsSync(join(root, file)));
  nonCoreChanged = changedForMessage.filter(
    (file) => !file.startsWith("packages/core/"),
  );
}

const missing = [...selected].filter(
  (file) => !existsSync(join(testRoot, file)),
);
for (const file of missing) selected.delete(file);

console.log(
  `test:fast: ${selected.size} fixture(s)${changedForMessage.length ? ` from ${changedForMessage.length} changed file(s)` : ""}`,
);
if (nonCoreChanged.length > 0) {
  console.log(
    `test:fast: non-core changes are not run here: ${nonCoreChanged.join(", ")}`,
  );
}

// Typecheck/build: core emits incrementally so dist matches src, and the other
// workspaces with changed files typecheck in parallel.
const changedWorkspaces = new Set(["core"]);
for (const file of changedForMessage) {
  const match = /^packages\/([^/]+)\//.exec(file);
  if (match) changedWorkspaces.add(match[1]);
}
const tscBin = join(root, "node_modules", "typescript", "bin", "tsc");
const checks = [];
if (changedWorkspaces.has("core") || args.length > 0) {
  checks.push(
    runTool(
      [process.execPath, tscBin, "-p", join(coreRoot, "tsconfig.json")],
      coreRoot,
    ).then((result) => ({ name: "core build (incremental)", ...result })),
  );
}
for (const workspace of changedWorkspaces) {
  if (workspace === "core") continue;
  const dir = join(root, "packages", workspace);
  if (!existsSync(join(dir, "package.json"))) continue;
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  if (typeof manifest.scripts?.typecheck !== "string") continue;
  checks.push(
    runTool(["npm", "run", "typecheck"], dir).then((result) => ({
      name: `${workspace} typecheck`,
      ...result,
    })),
  );
}
const extraChecks = EXTRA_SANITY.map((entry) =>
  runTool(entry.argv, entry.cwd).then((result) => ({
    name: entry.name,
    ...result,
  })),
);
const buildResults = await Promise.all([...checks, ...extraChecks]);
let buildFailed = false;
for (const result of buildResults) {
  if (result.status === 0) {
    console.log(`test:fast: ${result.name} ok`);
  } else {
    buildFailed = true;
    console.error(`test:fast: ${result.name} failed (exit ${result.status})`);
    process.stderr.write(result.out);
    process.stderr.write(result.err);
  }
}
if (buildFailed) process.exit(1);

if (selected.size === 0) {
  console.log("test:fast: no fixture selected");
  process.exit(0);
}

const startedAt = Date.now();
const run = await new Promise((settle) => {
  const child = spawn(
    process.execPath,
    [join(coreRoot, "scripts", "run-tests.mjs"), ...[...selected].sort()],
    { cwd: root, env: process.env, stdio: "inherit" },
  );
  child.on("error", () => settle(1));
  child.on("close", (status) => settle(status ?? 1));
});
const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
console.log(`test:fast: ${selected.size} fixture(s) in ${seconds}s`);
process.exit(run);
