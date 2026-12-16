/**
 * dead-code-census shared layer: the constants naming the measured tree
 * (workspaces, skipped directories), path formatting relative to the
 * repository root, the directory walk, file classification, line counting
 * and package.json reads.
 *
 * Every part of the census imports these; nothing here imports a census part.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";

const WORKSPACES = [
  "packages/core",
  "packages/skills",
  "packages/contrib",
  "packages/providers",
  "packages/telegram",
];
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".git",
  "coverage",
  "fixtures",
]);

export const rel = (root, abs) => relative(root, abs).split(sep).join("/");

// ─── file discovery ─────────────────────────────────────────────────────────

export function* walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

export const isTestPath = (p) =>
  /(^|\/)test\//.test(p) || /\.test\.[cm]?[jt]s$/.test(p);
export const isScriptPath = (p) =>
  /(^|\/)scripts\//.test(p) && /\.m?js$/.test(p);

export function lineCount(file) {
  const text = readFileSync(file, "utf8");
  if (text.length === 0) return 0;
  let n = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return text.endsWith("\n") ? n : n + 1;
}

export function packageAt(dir) {
  const p = join(dir, "package.json");
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, "utf8"));
}

export const unique = (a) => [...new Set(a)];

export { WORKSPACES, SKIP_DIRS };
