/**
 * Pure classification rules for the pre-push preflight.
 *
 * The preflight maps a list of repository-relative changed files onto the
 * checks that can be affected by them: Prettier, ESLint, TypeScript projects
 * and changed test files. Keeping the mapping pure makes the rules testable
 * without spawning tools or touching a git repository.
 */

const PRETTIER_EXTENSION = /\.(?:js|cjs|mjs|ts|mts|json|md)$/i;

/** Directory and file rules mirrored from the repository .prettierignore. */
function isPrettierIgnored(path) {
  if (
    /(^|\/)(?:node_modules|dist|coverage|\.tmp|\.eslintcache)(?:\/|$)/.test(
      path,
    )
  ) {
    return true;
  }
  if (path.startsWith("packages/core/") && /\.(?:js|mjs)$/.test(path)) {
    return true;
  }
  if (path === "packages/core/schema/braid.schema.json") return true;
  return false;
}

const ESLINT_PATTERNS = [
  /^packages\/core\/src\/.*\.ts$/,
  /^packages\/providers\/.*\.ts$/,
  /^packages\/contrib\/.*\.ts$/,
  /^packages\/telegram\/src\/.*\.ts$/,
  /^packages\/[^/]+\/test\/.*\.mjs$/,
  /^packages\/[^/]+\/scripts\/.*\.mjs$/,
  /^scripts\/.*\.mjs$/,
];

const TYPESCRIPT_PROJECTS = [
  {
    pattern: /^packages\/core\/src\/.*\.ts$/,
    tsconfig: "packages/core/tsconfig.json",
  },
  {
    pattern: /^packages\/providers\/.*\.ts$/,
    tsconfig: "packages/providers/tsconfig.json",
  },
  {
    pattern: /^packages\/contrib\/.*\.ts$/,
    tsconfig: "packages/contrib/tsconfig.json",
  },
  {
    pattern: /^packages\/telegram\/src\/.*\.ts$/,
    tsconfig: "packages/telegram/tsconfig.json",
  },
];

const TEST_PATTERN = /^packages\/[^/]+\/test\/.*\.mjs$/;

/** Normalize a path to a repository-relative POSIX path. */
export function toPosixPath(path) {
  return String(path).replaceAll("\\", "/").replace(/^\.\//, "");
}

export function isPrettierCandidate(path) {
  return PRETTIER_EXTENSION.test(path) && !isPrettierIgnored(path);
}

export function isEslintCandidate(path) {
  return ESLINT_PATTERNS.some((pattern) => pattern.test(path));
}

export function tsconfigFor(path) {
  const match = TYPESCRIPT_PROJECTS.find((entry) => entry.pattern.test(path));
  return match ? match.tsconfig : null;
}

export function isTestFile(path) {
  return TEST_PATTERN.test(path);
}

/**
 * Classify changed files into the checks each one triggers. Duplicate paths
 * collapse, and every list is sorted so tool arguments stay deterministic.
 */
export function classifyChangedFiles(files) {
  const prettier = new Set();
  const eslint = new Set();
  const typecheck = new Set();
  const tests = new Set();

  for (const raw of files) {
    const path = toPosixPath(raw);
    if (path === "" || path.startsWith("../")) continue;
    if (isPrettierCandidate(path)) prettier.add(path);
    if (isEslintCandidate(path)) eslint.add(path);
    const tsconfig = tsconfigFor(path);
    if (tsconfig !== null) typecheck.add(tsconfig);
    if (isTestFile(path)) tests.add(path);
  }

  return {
    prettier: [...prettier].sort(),
    eslint: [...eslint].sort(),
    typecheck: [...typecheck].sort(),
    tests: [...tests].sort(),
  };
}
