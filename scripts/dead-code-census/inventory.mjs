/**
 * dead-code-census inventory: package entry points read from package.json,
 * declared command roots from every `scripts` value, and the file inventory
 * of the five workspaces plus the repo-level `scripts/` directory.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  WORKSPACES,
  isScriptPath,
  isTestPath,
  packageAt,
  rel,
  unique,
  walk,
} from "./shared.mjs";

// ─── entries ────────────────────────────────────────────────────────────────

/** dist/main/exports targets are build output; the source is what we measure. */
function distToSrc(wsDir, target) {
  const t = target.replace(/^\.\//, "");
  const candidates = [];
  if (t.startsWith("dist/")) candidates.push(join(wsDir, "src", t.slice(5)));
  else candidates.push(join(wsDir, t));
  for (const c of candidates) {
    const asTs = c.replace(/\.js$/, ".ts");
    if (existsSync(asTs)) return asTs;
    if (existsSync(c)) return c;
  }
  return null;
}

function collectEntries(wsDir) {
  const pkg = packageAt(wsDir);
  const prod = [];
  const api = [];
  const paths = {};
  if (pkg) {
    for (const e of pkg.pi?.extensions ?? []) {
      const s = distToSrc(wsDir, e);
      if (s) prod.push(s);
    }
    if (pkg.main) {
      const s = distToSrc(wsDir, pkg.main);
      if (s) {
        prod.push(s);
        api.push(s);
      }
    }
    if (typeof pkg.exports === "string") {
      const s = distToSrc(wsDir, pkg.exports);
      if (s) {
        prod.push(s);
        api.push(s);
      }
    } else if (pkg.exports && typeof pkg.exports === "object") {
      for (const [sub, target] of Object.entries(pkg.exports)) {
        const one =
          typeof target === "string"
            ? target
            : (target?.import ?? target?.default);
        if (!one) continue;
        const s = distToSrc(wsDir, one);
        if (s) {
          prod.push(s);
          api.push(s);
          const spec =
            sub === "." ? pkg.name : `${pkg.name}/${sub.replace(/^\.\//, "")}`;
          paths[spec] = [s];
        }
      }
    }
    for (const b of Object.values(pkg.bin ?? {})) {
      const s = distToSrc(wsDir, b);
      if (s) prod.push(s);
    }
  }
  return { prod: [...new Set(prod)], api: [...new Set(api)], paths };
}

/** files named as a command in any package.json `scripts` value: a declared entry */
export function collectCommandRoots(root) {
  const out = [];
  const pkgs = [
    join(root, "package.json"),
    ...WORKSPACES.map((w) => join(root, w, "package.json")),
  ];
  for (const p of pkgs) {
    if (!existsSync(p)) continue;
    const dir = dirname(p);
    const scripts = packageAt(dir)?.scripts ?? {};
    for (const cmd of Object.values(scripts)) {
      if (typeof cmd !== "string") continue;
      for (const token of cmd.split(/[\s&&|;]+/)) {
        const clean = token.replace(/^['"]|['"]$/g, "");
        if (!/\.(mjs|ts|js|cjs)$/.test(clean)) continue;
        const abs = join(dir, clean);
        if (existsSync(abs)) out.push(abs);
      }
    }
  }
  return [...new Set(out)];
}

export function collectEntriesInfo(root) {
  const wsDirs = WORKSPACES.map((w) => join(root, w));
  const entriesInfo = wsDirs.map((d) => ({ dir: d, ...collectEntries(d) }));
  const PROD_ENTRIES = [...new Set(entriesInfo.flatMap((e) => e.prod))];
  const API_ENTRIES = [...new Set(entriesInfo.flatMap((e) => e.api))];
  const WS_PATH_MAP = Object.assign({}, ...entriesInfo.map((e) => e.paths));
  return { wsDirs, PROD_ENTRIES, API_ENTRIES, WS_PATH_MAP };
}

// ─── file inventory ─────────────────────────────────────────────────────────

export function collectFileInventory(root, wsDirs) {
  const prodFiles = [];
  const testFiles = [];
  const scriptFiles = [];
  const otherFiles = [];

  for (const dir of wsDirs) {
    const pkg = packageAt(dir);
    const touchesTs = existsSync(join(dir, "tsconfig.json"));
    for (const f of walk(dir)) {
      if (!pkg) continue;
      const r = rel(root, f);
      if (/\.d\.ts$/.test(f)) {
        otherFiles.push(f);
        continue;
      }
      if (isTestPath(r)) {
        if (/\.(mjs|js|ts)$/.test(f)) testFiles.push(f);
        continue;
      }
      if (isScriptPath(r)) {
        scriptFiles.push(f);
        continue;
      }
      if (f.endsWith(".ts")) {
        // packages/skills is content-only; any stray .ts there is not a program root.
        if (touchesTs) prodFiles.push(f);
        else otherFiles.push(f);
        continue;
      }
      if (f.endsWith(".mjs")) scriptFiles.push(f);
    }
  }

  // Root-level scripts (repo convention: `scripts/*.mjs`; core's own checks live in
  // packages/core/scripts and are already collected above).
  const rootScriptsDir = join(root, "scripts");
  if (existsSync(rootScriptsDir)) {
    for (const f of walk(rootScriptsDir))
      if (/\.m?js$/.test(f)) scriptFiles.push(f);
  }

  const PROD = unique(prodFiles);
  const TESTS = unique(testFiles);
  const SCRIPTS = unique(scriptFiles);
  return { PROD, TESTS, SCRIPTS };
}
