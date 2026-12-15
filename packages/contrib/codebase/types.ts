/**
 * Shared types for the codebase analyzer: import and export bindings,
 * per-file and repo analysis results, tree nodes, and the graph summary.
 */

// Types

export interface ImportBinding {
  raw: string; // exact source string from the code
  specifiers: string[]; // ['Foo', 'bar as baz']
  isDynamic: boolean; // true for `import('m')`
  isExternal: boolean; // true for bare module specifiers (not starting with .)
  resolvedRel: string | null; // relative path inside repo, null if external/unresolved
}

export interface ExportBinding {
  name: string | null; // null for namespace re-exports
  kind: "named" | "default" | "namespace" | "reexport";
  source?: string; // for re-export
}

export interface FileAnalysis {
  relPath: string; // relative to repo root, with forward slashes
  absPath: string;
  imports: ImportBinding[];
  exports: ExportBinding[];
  parseError?: string;
}

export interface RepoAnalysis {
  root: string; // absolute path to repo root
  files: Map<string, FileAnalysis>; // relPath (forward-slash) -> analysis
  externalImports: Set<string>; // dep names referenced anywhere
  parseErrors: Array<{ file: string; error: string }>;
  truncated: boolean;
}

// Tree types

export interface TreeNode {
  name: string;
  type: "file" | "dir";
  size: number;
  lines?: number;
  children?: TreeNode[];
}

export interface GraphSummary {
  totalFiles: number;
  totalInternalEdges: number;
  externalDeps: string[];
  deadEnds: string[]; // exports but nothing imports
  orphans: string[]; // no imports, no importers
  topHubs: Array<{ path: string; fanIn: number }>;
  cycles: string[][];
  parseErrors: Array<{ file: string; error: string }>;
}
