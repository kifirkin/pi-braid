#!/usr/bin/env node
/**
 * check-line-budget.mjs — hold the line-budget ratchet allowlist.
 *
 * Source .ts files are capped at 500 lines and test/script .mjs files at 1000
 * by eslint's max-lines rule (packages/core/eslint.config.js). Files that were
 * already over the cap when the rule landed stay readable while they are
 * split; scripts/line-budget-allowlist.json records each one with the line
 * count it carried then. The list only shrinks:
 *   - a listed file that grew above its recorded baseline fails;
 *   - a listed file at or under its cap is stale and must lose its entry;
 *   - a listed file missing from disk fails.
 *
 * Usage: node packages/core/scripts/check-line-budget.mjs [--report]
 * Exit code: 0 = the allowlist holds, 1 = one of the failures above.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..", "..", "..");
const ALLOWLIST_PATH = join(root, "scripts", "line-budget-allowlist.json");

const TS_CAP = 500;
const MJS_CAP = 1000;

/** wc -l equivalent: newline bytes, plus a last line with no trailing newline. */
function countLines(path) {
  const text = readFileSync(path, "utf8");
  let lines = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  if (text.length > 0 && !text.endsWith("\n")) lines++;
  return lines;
}

function capFor(path) {
  return path.endsWith(".mjs") ? MJS_CAP : TS_CAP;
}

const allowlist = JSON.parse(readFileSync(ALLOWLIST_PATH, "utf8"));
const entries = Object.entries(allowlist).sort(([a], [b]) => a.localeCompare(b));

if (process.argv.includes("--report")) {
  const rows = entries
    .map(([path, count]) => ({ path, count, cap: capFor(path) }))
    .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
  console.log("path\tcount\tcap");
  for (const row of rows) console.log(`${row.path}\t${row.count}\t${row.cap}`);
  process.exit(0);
}

const failures = [];
for (const [path, baseline] of entries) {
  const absolute = resolve(root, path);
  if (!existsSync(absolute)) {
    failures.push(`missing: ${path} is in the allowlist but not on disk`);
    continue;
  }
  const current = countLines(absolute);
  const cap = capFor(path);
  if (current > baseline) {
    failures.push(`grew: ${path} baseline ${baseline}, current ${current}`);
  }
  if (current <= cap) {
    failures.push(`stale: ${path} is ${current} lines, remove its allowlist entry`);
  }
}

if (failures.length > 0) {
  for (const failure of failures) console.log(failure);
  process.exit(1);
}

console.log(`line-budget: ${entries.length} allowlisted, 0 stale`);
