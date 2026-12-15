/**
 * Shared limits and file-walk constants for the codebase analyzer.
 */

// Limits

export const MAX_FILES_WALK = 5000; // hard cap to prevent runaway on huge repos

// Constants

export const DEFAULT_EXCLUDE = [
  ".DS_Store",
  "Thumbs.db",
  "*.log",
  ".env.local",
  ".env.*.local",
];
export const TRUNCATED_DIRS = [
  ".git",
  ".svn",
  ".hg",
  "node_modules",
  "dist",
  "build",
  "out",
];

// Extensions we analyze for either walking (tree) or imports (graph)
export const SOURCE_EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];
export const SOURCE_EXTS_RE = /\.(ts|tsx|js|jsx|mjs|cjs)$/i;

// Extensions to count in tree.stats
export const BINARY_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".ico",
  ".svg",
  ".webp",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".o",
  ".so",
  ".dylib",
  ".zip",
  ".tar",
  ".gz",
  ".bz2",
  ".7z",
]);
