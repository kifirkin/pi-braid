/**
 * maintenance-census shared layer: the constants that name the measured
 * tree (unit sources, harness dirs, packages, skip list), file
 * classification, the sorted directory walk, path/specifier resolution,
 * and table formatting.
 *
 * Every part of the census imports these; nothing here imports a census
 * part.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
export const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".git",
  "coverage",
  "fixtures",
  "__fixtures__",
]);
export const UNIT_SOURCES = [
  "packages/core/src",
  "packages/telegram/src",
  "packages/contrib",
  "packages/providers",
];
/** Directories whose files are harness: they run the subject, they are not it. */
export const HARNESS_DIRS = ["test", "scripts"];
export const PACKAGES = ["core", "contrib", "providers", "telegram", "skills"];
export const SELF = "maintenance-census.mjs";

export const rel = (root, abs) => relative(root, abs).split(sep).join("/");

// ─── small helpers ──────────────────────────────────────────────────────────

export function countLines(text) {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1)
    if (text.charCodeAt(i) === 10) lines += 1;
  if (text.charCodeAt(text.length - 1) === 10) lines -= 1;
  return lines;
}

export function* walkFiles(dir) {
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

export const isDeclaration = (name) => name.endsWith(".d.ts");
export const isTestFile = (name) => /\.test\.(?:ts|mts|cts|js|mjs)$/.test(name);
export const isCodeFile = (name) =>
  /\.(?:ts|mts|cts|js|mjs|cjs)$/.test(name) && !isDeclaration(name);
export const hasSegment = (path, segment) => path.split("/").includes(segment);

export function pad(text, width, align = "left") {
  const value = String(text);
  if (value.length >= width) return value;
  const gap = " ".repeat(width - value.length);
  return align === "right" ? gap + value : value + gap;
}

export function pct(part, whole, digits = 2) {
  if (!whole) return `${(0).toFixed(digits)}%`;
  return `${((part / whole) * 100).toFixed(digits)}%`;
}

export function table(headers, rows, aligns = []) {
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

export const stripExtension = (path) =>
  path.replace(/\.(?:js|mjs|cjs|ts|tsx)$/, "");
export const escapeRegExp = (value) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function resolveSpecifier(fromFile, specifier) {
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
