/**
 * File walker and tree builder: collects files under a repo root and builds
 * the bounded directory tree with per-file sizes and line counts.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  BINARY_EXTS,
  DEFAULT_EXCLUDE,
  MAX_FILES_WALK,
  TRUNCATED_DIRS,
} from "./constants.js";
import type { TreeNode } from "./types.js";

// File walker

export async function collectFiles(
  root: string,
  patterns: string[] = [],
): Promise<{ files: string[]; truncated: boolean }> {
  const allPatterns = [...DEFAULT_EXCLUDE, ...patterns];
  const out: string[] = [];

  async function walk(dir: string): Promise<void> {
    if (out.length >= MAX_FILES_WALK) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return; // permission denied / broken symlink / etc.
    }

    // Sort: dirs first (matching `tree` output), then alpha
    entries.sort((a, b) => {
      if (a.isDirectory() && !b.isDirectory()) return -1;
      if (!a.isDirectory() && b.isDirectory()) return 1;
      return a.name.localeCompare(b.name);
    });

    for (const entry of entries) {
      if (out.length >= MAX_FILES_WALK) return;
      const full = path.join(dir, entry.name);

      if (entry.name.startsWith(".")) continue;
      if (entry.isDirectory() && TRUNCATED_DIRS.includes(entry.name)) continue;
      // User-supplied excludes
      if (matchesExclude(entry.name, allPatterns)) continue;

      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isSymbolicLink()) {
        // Skip symlinks to avoid cycles; the tree extension shows them as placeholders
        continue;
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  }

  await walk(root);
  return { files: out, truncated: out.length >= MAX_FILES_WALK };
}

function matchesExclude(name: string, patterns: string[]): boolean {
  for (const p of patterns) {
    if (p.startsWith("*.") && name.endsWith(p.slice(1))) return true;
    if (name === p) return true;
  }
  return false;
}

// Tree builder

export async function buildTree(
  root: string,
  maxDepth: number,
  patterns: string[],
  _showStats: boolean,
): Promise<{
  tree: TreeNode[];
  files: number;
  dirs: number;
  size: number;
  lines: number;
  breakdown: Record<string, number>;
}> {
  let files = 0;
  let dirs = 0;
  let size = 0;
  let lines = 0;
  const breakdown: Record<string, number> = {};
  const allPatterns = [...DEFAULT_EXCLUDE, ...patterns];

  async function walk(dir: string, depth: number): Promise<TreeNode[]> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    entries.sort((a, b) => {
      if (a.isDirectory() && !b.isDirectory()) return -1;
      if (!a.isDirectory() && b.isDirectory()) return 1;
      return a.name.localeCompare(b.name);
    });
    const nodes: TreeNode[] = [];
    for (const entry of entries) {
      if (matchesExclude(entry.name, allPatterns)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (TRUNCATED_DIRS.includes(entry.name)) {
          nodes.push({ name: `${entry.name}/`, type: "dir", size: 0 });
          dirs++;
          continue;
        }
        if (depth >= maxDepth) {
          nodes.push({ name: `${entry.name}/`, type: "dir", size: 0 });
          dirs++;
          continue;
        }
        const children = await walk(full, depth + 1);
        const dirSize = children.reduce((s, n) => s + n.size, 0);
        const dirLines = children.reduce((s, n) => s + (n.lines ?? 0), 0);
        if (children.length === 0 && patterns.length === 0) {
          // don't show empty dirs unless user has exclude patterns (intentional filtering)
          continue;
        }
        nodes.push({
          name: `${entry.name}/`,
          type: "dir",
          size: dirSize,
          lines: dirLines,
          children,
        });
        dirs++;
        size += dirSize;
        lines += dirLines;
      } else if (entry.isFile()) {
        try {
          const s = await fs.stat(full);
          const ext = path.extname(entry.name).toLowerCase() || "(no ext)";
          const fileLines = BINARY_EXTS.has(ext)
            ? 0
            : await countLines(full, ext);
          nodes.push({
            name: entry.name,
            type: "file",
            size: s.size,
            lines: fileLines,
          });
          files++;
          size += s.size;
          lines += fileLines;
          breakdown[ext] = (breakdown[ext] ?? 0) + 1;
        } catch {
          // unreadable file — skip
        }
      }
    }
    return nodes;
  }

  const tree = await walk(root, 0);
  return { tree, files, dirs, size, lines, breakdown };
}

async function countLines(filePath: string, _ext: string): Promise<number> {
  try {
    const content = await fs.readFile(filePath, "utf-8");
    return content.split("\n").length;
  } catch {
    return 0;
  }
}
