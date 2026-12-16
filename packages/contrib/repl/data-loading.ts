/**
 * Context data loading for RLM mode: parse inline text as JSON/JSONL, read a
 * file, walk a local glob, and resolve the `context` parameter's three shapes
 * (inline data, file path, `{ pattern, baseDir }`).
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve, relative, join } from "node:path";

// Max files to load from a glob pattern
const MAX_GLOB_FILES = 1000;

function parseContent(content: string): unknown {
  const trimmed = content.trim();
  if (trimmed.includes("\n{") || trimmed.includes("\n[")) {
    const lines = trimmed.split("\n").filter((l) => l.trim());
    if (
      lines.every((l) => {
        try {
          JSON.parse(l);
          return true;
        } catch {
          return false;
        }
      })
    ) {
      return lines.map((l) => JSON.parse(l));
    }
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split("\n").filter((l) => l.trim());
    return lines.length > 1 ? lines : trimmed;
  }
}

async function loadDataFromFile(
  filePath: string,
  baseDir?: string,
): Promise<unknown> {
  const resolvedPath = baseDir ? resolve(baseDir, filePath) : filePath;
  if (!existsSync(resolvedPath))
    throw new Error(`File not found: ${resolvedPath}`);
  return parseContent(await readFile(resolvedPath, "utf-8"));
}

// Local glob — keeps the tool dependency-free. Walks the tree and matches
// basenames. Not a full glob implementation; sufficient for typical use.
function globSync(
  pattern: string,
  opts: { cwd?: string; absolute?: boolean } = {},
): string[] {
  const dir = opts.cwd || ".";
  const results: string[] = [];
  const walk = (d: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(d, e);
      let stat;
      try {
        stat = statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) walk(full);
      else if (e.includes(pattern.replace("*", "")) || pattern === "**/*")
        results.push(full);
    }
  };
  walk(dir);
  return results;
}

async function loadDataFromGlob(
  pattern: string,
  baseDir?: string,
): Promise<unknown> {
  const base = baseDir || ".";
  const files = globSync(pattern, { cwd: base, absolute: true });
  if (files.length === 0)
    throw new Error(`No files matching pattern: ${pattern} (in ${base})`);
  if (files.length > MAX_GLOB_FILES)
    throw new Error(
      `Too many files (${files.length}) matching pattern: ${pattern}. Limit: ${MAX_GLOB_FILES}`,
    );
  return await Promise.all(
    files.map(async (file) => ({
      path: relative(base, file),
      content: parseContent(await readFile(file, "utf-8")),
    })),
  );
}

export async function resolveContext(
  context: unknown,
  cwd?: string,
  baseDir?: string,
): Promise<unknown> {
  if (context === undefined || context === null) return undefined;
  if (
    typeof context === "object" &&
    !Array.isArray(context) &&
    context !== null
  ) {
    const ctx = context as Record<string, unknown>;
    if (typeof ctx.pattern === "string")
      return loadDataFromGlob(
        ctx.pattern as string,
        (ctx.baseDir as string) || baseDir,
      );
    return context;
  }
  if (typeof context === "string") return loadDataFromFile(context, cwd);
  return context;
}
