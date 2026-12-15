/**
 * Graph queries over a repo analysis: dead ends, orphans, hubs, cycles and
 * impact closure.
 */

import * as path from "node:path";
import type { GraphSummary, RepoAnalysis } from "./types.js";

export function summarizeRepo(repo: RepoAnalysis): GraphSummary {
  const importers = new Map<string, string[]>();
  for (const file of repo.files.values()) {
    importers.set(file.relPath, []);
  }
  let internalEdges = 0;
  for (const file of repo.files.values()) {
    for (const imp of file.imports) {
      if (
        !imp.isExternal &&
        imp.resolvedRel &&
        imp.resolvedRel !== file.relPath
      ) {
        internalEdges++;
        const list = importers.get(imp.resolvedRel);
        if (list) list.push(file.relPath);
      }
    }
  }

  const deadEnds: string[] = [];
  const orphans: string[] = [];
  for (const file of repo.files.values()) {
    const fanIn = importers.get(file.relPath)?.length ?? 0;
    const hasImports = file.imports.some(
      (i) => !i.isExternal && i.resolvedRel && i.resolvedRel !== file.relPath,
    );
    const hasExports = file.exports.length > 0;
    if (hasExports && fanIn === 0) deadEnds.push(file.relPath);
    if (!hasImports && fanIn === 0) orphans.push(file.relPath);
  }

  const hubs: Array<{ path: string; fanIn: number }> = [];
  for (const [p, list] of importers) {
    if (list.length >= 3) hubs.push({ path: p, fanIn: list.length });
  }
  hubs.sort((a, b) => b.fanIn - a.fanIn);

  return {
    totalFiles: repo.files.size,
    totalInternalEdges: internalEdges,
    externalDeps: [...repo.externalImports].sort(),
    deadEnds: deadEnds.sort(),
    orphans: orphans.sort(),
    topHubs: hubs.slice(0, 10),
    cycles: findCycles(repo, importers),
    parseErrors: repo.parseErrors,
  };
}

/**
 * Cycle detection: DFS from each node, recording the current stack.
 * If we revisit a stack node we have a cycle.
 * O(V+E) worst case; bounded by MAX_FILES_WALK * edges so it's OK.
 */
function findCycles(
  repo: RepoAnalysis,
  importers: Map<string, string[]>,
): string[][] {
  const cycles: string[][] = [];
  const seenCycle = new Set<string>();

  const edges = new Map<string, string[]>();
  for (const file of repo.files.values()) {
    const out: string[] = [];
    for (const imp of file.imports) {
      if (
        !imp.isExternal &&
        imp.resolvedRel &&
        imp.resolvedRel !== file.relPath
      ) {
        out.push(imp.resolvedRel);
      }
    }
    edges.set(file.relPath, out);
  }

  for (const start of repo.files.keys()) {
    const stack: string[] = [];
    const inStack = new Set<string>();

    const dfs = (node: string): void => {
      if (seenCycle.has(node)) return;
      if (inStack.has(node)) {
        const idx = stack.indexOf(node);
        if (idx >= 0) {
          const cycle = stack.slice(idx);
          // Normalize: rotate so smallest path comes first for dedup
          const minIdx = cycle.indexOf([...cycle].sort()[0]);
          const rotated = [...cycle.slice(minIdx), ...cycle.slice(0, minIdx)];
          const key = rotated.join("→");
          if (!seenCycle.has(key)) {
            seenCycle.add(key);
            cycles.push(rotated);
          }
        }
        return;
      }
      inStack.add(node);
      stack.push(node);
      for (const next of edges.get(node) ?? []) {
        dfs(next);
      }
      stack.pop();
      inStack.delete(node);
    };

    dfs(start);
    // also stop on large cycle counts
    if (cycles.length > 50) break;
  }

  // touch importers to silence unused-var lint when this is simplified later
  void importers;
  return cycles;
}

export function getImpact(
  repo: RepoAnalysis,
  target: string,
): { broken: string[]; total: number } {
  const targetRel = target.replace(/^\.\//, "").split(path.sep).join("/");
  const broken = new Set<string>();
  const stack = [targetRel];
  while (stack.length) {
    const cur = stack.pop()!;
    if (broken.has(cur)) continue;
    broken.add(cur);
    // Files that import `cur`
    for (const file of repo.files.values()) {
      if (broken.has(file.relPath)) continue;
      const usesCur = file.imports.some(
        (i) => !i.isExternal && i.resolvedRel === cur,
      );
      if (usesCur) stack.push(file.relPath);
    }
  }
  broken.delete(targetRel);
  return { broken: [...broken].sort(), total: broken.size };
}
