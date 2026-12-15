/**
 * Output formatters for the codebase tool: tree, compact tree, graph and
 * impact text rendering.
 */

import { MAX_FILES_WALK } from "./constants.js";
import type { GraphSummary, RepoAnalysis, TreeNode } from "./types.js";

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

export function formatTree(
  root: string,
  result: {
    tree: TreeNode[];
    files: number;
    dirs: number;
    size: number;
    lines: number;
    breakdown: Record<string, number>;
  },
  showStats: boolean,
): string {
  const lines: string[] = [`${root}/`];
  for (const node of result.tree) renderNode(node, lines, "    ", showStats);
  lines.push("");
  lines.push("## Statistics");
  lines.push(`- **Directories:** ${result.dirs}`);
  lines.push(`- **Files:** ${result.files}`);
  lines.push(`- **Total Size:** ${formatSize(result.size)}`);
  lines.push(`- **Total Lines:** ${result.lines}`);
  if (Object.keys(result.breakdown).length > 0) {
    const sorted = Object.entries(result.breakdown).sort((a, b) => b[1] - a[1]);
    const head = sorted
      .slice(0, 8)
      .map(([k, v]) => `\`${k}\`: ${v}`)
      .join(", ");
    const rest =
      sorted.length > 8 ? ` (and ${sorted.length - 8} more types)` : "";
    lines.push(`- **Top File Types:** ${head}${rest}`);
  }
  return lines.join("\n");
}

export function formatTreeCompact(
  root: string,
  result: {
    tree: TreeNode[];
    files: number;
    dirs: number;
    size: number;
    lines: number;
  },
): string {
  const lines: string[] = [];
  lines.push(
    `${root}/ [${result.dirs} dirs, ${result.files} files, ${formatSize(result.size)}, ${result.lines}L]`,
  );
  for (const node of result.tree) renderCompact(node, lines, "  ");
  return lines.join("\n");
}

function renderNode(
  node: TreeNode,
  out: string[],
  indent: string,
  showStats: boolean,
): void {
  if (node.type === "dir") {
    const count = node.children?.length ?? 0;
    const statStr = showStats
      ? ` [${count} item${count === 1 ? "" : "s"}, ${node.lines ?? 0}L]`
      : "";
    out.push(`${indent}├── [D] ${node.name}${statStr}`);
    if (node.children) {
      for (let i = 0; i < node.children.length; i++) {
        const isLast = i === node.children.length - 1;
        renderNode(
          node.children[i],
          out,
          indent + (isLast ? "    " : "│   "),
          showStats,
        );
      }
    }
  } else {
    const statStr = showStats
      ? ` (${formatSize(node.size)}, ${node.lines ?? 0}L)`
      : "";
    out.push(`${indent}├── ${node.name}${statStr}`);
  }
}

function renderCompact(node: TreeNode, out: string[], indent: string): void {
  if (node.type === "dir") {
    out.push(`${indent}[${node.name}]`);
    if (node.children) {
      for (let i = 0; i < node.children.length; i++) {
        const isLast = i === node.children.length - 1;
        renderCompact(node.children[i], out, indent + (isLast ? "  " : "│ "));
      }
    }
  } else {
    out.push(
      `${indent}${node.name} (${formatSize(node.size)}, ${node.lines ?? 0}L)`,
    );
  }
}

export function formatGraph(
  root: string,
  s: GraphSummary,
  repo: RepoAnalysis,
  findMode: string,
): string {
  const lines: string[] = [];
  lines.push(`# Dependency Graph: ${root}`);
  if (repo.truncated) {
    lines.push(`⚠️ Repository walk capped at ${MAX_FILES_WALK} files.`);
  }

  const showAll = findMode === "all";

  if (showAll || findMode === "dead-ends") {
    lines.push(
      "",
      `## Dead Ends (${s.deadEnds.length}) — exported but never imported`,
    );
    if (s.deadEnds.length === 0) lines.push("✅ none");
    for (const p of s.deadEnds.slice(0, 25)) lines.push(`- \`${p}\``);
    if (s.deadEnds.length > 25)
      lines.push(`- ... and ${s.deadEnds.length - 25} more`);
  }

  if (showAll || findMode === "orphans") {
    lines.push(
      "",
      `## Orphans (${s.orphans.length}) — no imports, no importers`,
    );
    if (s.orphans.length === 0) lines.push("✅ none");
    for (const p of s.orphans.slice(0, 25)) lines.push(`- \`${p}\``);
    if (s.orphans.length > 25)
      lines.push(`- ... and ${s.orphans.length - 25} more`);
  }

  if (showAll || findMode === "hubs") {
    lines.push("", `## Top Hubs (${s.topHubs.length})`);
    if (s.topHubs.length === 0) lines.push("No high-fan-in hubs found.");
    for (const h of s.topHubs.slice(0, 10)) {
      lines.push(`- \`${h.path}\` ← ${h.fanIn} importers`);
    }
  }

  if (showAll || findMode === "cycles") {
    lines.push("", `## Circular Dependencies (${s.cycles.length})`);
    if (s.cycles.length === 0) lines.push("✅ none");
    for (const c of s.cycles.slice(0, 10)) {
      lines.push(`- ${c.map((p) => `\`${p}\``).join(" → ")} → \`${c[0]}\``);
    }
    if (s.cycles.length > 10)
      lines.push(`- ... and ${s.cycles.length - 10} more`);
  }

  if (s.externalDeps.length > 0 && showAll) {
    lines.push("", `## External Dependencies (${s.externalDeps.length})`);
    for (const d of s.externalDeps.slice(0, 30)) lines.push(`- \`${d}\``);
    if (s.externalDeps.length > 30)
      lines.push(`- ... and ${s.externalDeps.length - 30} more`);
  }

  if (s.parseErrors.length > 0) {
    lines.push("", `## Parse Errors (${s.parseErrors.length})`);
    for (const e of s.parseErrors.slice(0, 5))
      lines.push(`- \`${e.file}\`: ${e.error}`);
    if (s.parseErrors.length > 5)
      lines.push(`- ... and ${s.parseErrors.length - 5} more`);
  }

  lines.push(
    "",
    `**Summary:** ${s.totalFiles} source files, ${s.totalInternalEdges} internal edges, ${s.externalDeps.length} external deps`,
  );
  return lines.join("\n");
}

export function formatImpact(
  target: string,
  impact: { broken: string[]; total: number },
): string {
  const lines: string[] = [];
  lines.push(`## Impact: \`${target}\``);
  if (impact.total === 0) {
    lines.push("✅ Nothing else depends on this file.");
    return lines.join("\n");
  }
  lines.push(
    `**${impact.total} file${impact.total === 1 ? "" : "s"}** transitively depend on \`${target}\`:`,
  );
  for (const p of impact.broken.slice(0, 30)) lines.push(`- \`${p}\``);
  if (impact.broken.length > 30)
    lines.push(`- ... and ${impact.broken.length - 30} more`);
  return lines.join("\n");
}
