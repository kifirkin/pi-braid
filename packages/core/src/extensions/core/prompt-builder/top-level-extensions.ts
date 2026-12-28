/**
 * Top-level pi extension discovery.
 *
 * Discovers pi extension PACKAGES (package.json with a `pi` field)
 * from the settings `packages` field — never a walk over cwd/siblings.
 * Sources in pi-core precedence: project (<cwd>/.pi/settings.json)
 * then user (<agentDir>/settings.json); project scope wins for the
 * same identity. Entries: absolute local path, `npm:` (pi's managed
 * install tree first, then the global npm root), or `git:`
 * (best-effort skip), tagged project / user-global.
 * Best-effort: unreadable or missing packages are silently skipped —
 * no "failed to resolve" noise in the prompt.
 */

import { execSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

export type LoadSource = "project" | "user-global";

export interface TopLevelExtension {
  /** Package name from package.json. */
  name: string;
  /** Package version from package.json. */
  version: string;
  /** Absolute path to the package root directory. */
  root: string;
  /** Which settings scope owns this entry (project or user-global). */
  source: LoadSource;
  /** Extension entry points declared in `pi.extensions` or `pi.extension`. */
  entries: string[];
}

interface PackageJson {
  name?: string;
  version?: string;
  pi?: {
    extensions?: string[];
    extension?: string;
    skills?: string[];
    prompts?: string[];
  };
}

interface SettingsFile {
  packages?: Array<string | { source: string }>;
}

interface ResolvedPackage {
  pkg: TopLevelExtension;
  source: LoadSource;
}

/**
 * Read and parse a JSON settings file. Returns an empty object on
 * any failure (missing, unreadable, malformed) -- settings reads
 * are best-effort, never throw into the prompt builder.
 */
function readSettings(filePath: string): SettingsFile {
  if (!existsSync(filePath)) return {};
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as SettingsFile;
  } catch {
    return {};
  }
}

/**
 * Read a settings file at `path` and return each `packages` entry's
 * source string. Tolerates both string and object entry shapes
 * (`"npm:foo"` and `{ source: "npm:foo", ... }`).
 */
function readPackageEntries(filePath: string): Array<{ source: string }> {
  const settings = readSettings(filePath);
  const out: Array<{ source: string }> = [];
  for (const entry of settings.packages ?? []) {
    if (typeof entry === "string") {
      out.push({ source: entry });
    } else if (entry && typeof entry.source === "string") {
      out.push({ source: entry.source });
    }
  }
  return out;
}

/**
 * Read package.json from `dir` and return a TopLevelExtension if it
 * declares ANY `pi` field. Returns null for directories that are
 * not pi packages (e.g. a plain node_modules dep with no `pi`
 * field).
 *
 * We accept any pi-resource declaration -- extensions, skills,
 * prompts, or themes -- because all four are equally "what the user
 * configured pi to load". Filtering to only extension providers
 * would hide pure skill packs (e.g. `pi-braid-skills`) from the
 * prompt even though they ship real, loadable runtime content.
 */
function readPiPackage(dir: string, source: LoadSource): TopLevelExtension | null {
  const pkgPath = join(dir, "package.json");
  if (!existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as PackageJson;
    if (!pkg.pi) return null;
    // Require at least one pi-resource declaration. A package.json
    // with `pi: {}` is structurally present but provides nothing.
    const hasExtension =
      (Array.isArray(pkg.pi.extensions) && pkg.pi.extensions.length > 0) ||
      typeof pkg.pi.extension === "string";
    const hasSkill = Array.isArray(pkg.pi.skills) && pkg.pi.skills.length > 0;
    const hasPrompt = Array.isArray(pkg.pi.prompts) && pkg.pi.prompts.length > 0;
    if (!hasExtension && !hasSkill && !hasPrompt) return null;

    const entries: string[] = [];
    if (Array.isArray(pkg.pi.extensions)) entries.push(...pkg.pi.extensions);
    if (typeof pkg.pi.extension === "string") entries.push(pkg.pi.extension);

    return {
      name: pkg.name ?? basename(dir),
      version: pkg.version ?? "unknown",
      root: resolve(dir),
      source,
      entries,
    };
  } catch {
    return null;
  }
}

/** Last path segment, ignoring trailing slashes. */
function basename(p: string): string {
  const parts = p.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

/**
 * Resolve a single `packages` entry source string to a directory
 * containing a valid pi-extension package. Returns null if the
 * source is unsupported or cannot be located on disk.
 *
 * Supported shapes:
 *   - `npm:<spec>` (e.g. `npm:pi-web-access`) -- looks in pi's
 *     managed install tree, then the global npm root, under each
 *     scoped directory.
 *   - absolute local path (starts with `/`) -- used as-is.
 *   - relative local path -- resolved relative to `cwd`.
 */
function resolveEntryToPackage(
  source: string,
  scope: LoadSource,
  cwd: string,
): TopLevelExtension | null {
  const trimmed = source.trim();
  if (!trimmed) return null;

  // npm:<spec> -- find in the managed install tree, then global node_modules.
  if (trimmed.startsWith("npm:")) {
    const spec = trimmed.slice("npm:".length).trim();
    const at = spec.lastIndexOf("@");
    // Specs of the form `@scope/name` have the version boundary at
    // the SECOND `@`; the first `@` is part of the scope. We only
    // strip a trailing `@version` if it parses as semver-ish.
    let name = spec;
    let version: string | undefined;
    if (at > 0 && at < spec.length - 1 && /[\d.]/.test(spec[at + 1])) {
      name = spec.slice(0, at);
      version = spec.slice(at + 1);
    }
    if (!name) return null;
    const installedDir = findNpmPackageDir(name, version);
    if (!installedDir) return null;
    return readPiPackage(installedDir, scope);
  }

  // Local path: absolute or relative-to-cwd.
  const localPath =
    trimmed.startsWith("/") || trimmed.startsWith("~")
      ? expandHome(trimmed)
      : resolve(cwd, trimmed);
  if (!existsSync(localPath)) return null;
  let isDir: boolean;
  try {
    isDir = statSync(localPath).isDirectory();
  } catch {
    return null;
  }
  if (!isDir) return null;
  return readPiPackage(localPath, scope);
}

/** Minimal `~` expansion (no env-var interpolation beyond $HOME). */
function expandHome(p: string): string {
  if (p === "~") return process.env.HOME ?? p;
  if (p.startsWith("~/")) {
    return join(process.env.HOME ?? "", p.slice(2));
  }
  return p;
}

/**
 * Resolve pi's agent directory. `PI_CODING_AGENT_DIR` relocates the whole
 * agent home when set and non-empty; otherwise the default is `~/.pi/agent`.
 * Both the user-global settings file and the managed npm install tree live
 * under this one directory, so they are resolved from this one function.
 */
function resolveAgentDir(): string {
  const override = process.env.PI_CODING_AGENT_DIR?.trim();
  if (override) return expandHome(override);
  return join(process.env.HOME ?? "~", ".pi", "agent");
}

/**
 * Locate an installed npm package by name, searching pi's managed install
 * tree before the global npm root. Managed first because that is where pi
 * installs a settings-declared `npm:` entry (`<agentDir>/npm/node_modules`)
 * and it consults a legacy global install only when the managed copy is
 * absent -- so the managed copy is the one pi actually loads. The global
 * root stays as that same fallback, for packages installed by hand.
 *
 * Optional `version` filters to a directory whose `package.json` version
 * matches; if absent, the first matching directory wins. Returns the
 * absolute directory path, or null if not found in any root.
 */
function findNpmPackageDir(name: string, version: string | undefined): string | null {
  for (const root of getNpmSearchRoots()) {
    const dir = findPackageInNpmRoot(root, name, version);
    if (dir) return dir;
  }
  return null;
}

/** The npm roots searched for an `npm:` entry, in precedence order. */
function getNpmSearchRoots(): string[] {
  const roots = [join(resolveAgentDir(), "npm", "node_modules")];
  const globalRoot = getGlobalNpmRoot();
  if (globalRoot) roots.push(globalRoot);
  return roots;
}

/**
 * Find the package directory for `name` inside one npm root.
 *
 * Scoped package: @scope/name -> look directly under `<root>/@scope/name`.
 * Unscoped: scan the root's own directories for a package.json whose `name`
 * matches -- npm installs both flat and nested layouts. A directory with no
 * readable package.json is skipped, never fatal.
 */
function findPackageInNpmRoot(
  root: string,
  name: string,
  version: string | undefined,
): string | null {
  if (!existsSync(root)) return null;

  if (name.startsWith("@")) {
    const dir = join(root, name);
    return packageDirMatches(dir, version) ? dir : null;
  }

  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return null;
  }
  for (const entry of entries) {
    const dir = join(root, entry);
    let isDir: boolean;
    try {
      isDir = statSync(dir).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;
    if (packageDirMatches(dir, version, name)) return dir;
  }
  return null;
}

/**
 * Does the directory at `dir` look like the package we want?
 * - If `expectedName` is given, the package.json's `name` field
 *   must match (used for unscoped lookup where the directory name
 *   may differ from the package name).
 * - If `expectedVersion` is given, the package.json's `version`
 *   field must match exactly.
 * - Otherwise, just require a package.json to exist.
 */
function packageDirMatches(dir: string, expectedVersion?: string, expectedName?: string): boolean {
  const pkgPath = join(dir, "package.json");
  if (!existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as PackageJson;
    if (expectedName && pkg.name !== expectedName) return false;
    if (expectedVersion && pkg.version !== expectedVersion) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Command for the global npm root lookup. Plain command words run under
 * cmd.exe on Windows and sh on POSIX, so no shell redirection is needed:
 * stderr is ignored through the exec options and a non-zero exit throws
 * into the caller's catch.
 */
export const GLOBAL_NPM_ROOT_COMMAND = "npm root -g";

/** Exec options for the global npm root lookup. Exported so tests can pin
 *  the option shape without spawning npm. */
export function globalNpmRootExecOptions(): {
  encoding: "utf8";
  timeout: number;
  stdio: ["ignore", "pipe", "ignore"];
  windowsHide: boolean;
} {
  return {
    encoding: "utf8",
    timeout: 5000,
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  };
}

/**
 * Resolve the global npm root via `npm root -g`. Returns null if
 * the command fails or produces no output. This is the fallback root
 * only -- pi's managed install tree is searched first (see
 * `findNpmPackageDir`). Cached after first successful call so the
 * (slow) `npm root -g` invocation runs at most once per process --
 * the value never changes inside one pi session.
 *
 * Implemented as an IIFE-wrapped closure so the cache `let`
 * stays function-scoped (the project's no-module-level-let
 * policy keeps top-level `let` out of every file except the
 * documented exceptions in `src/lib/state/`).
 */
const getGlobalNpmRoot = ((): (() => string | null) => {
  let cached: string | null | undefined;
  return () => {
    if (cached !== undefined) return cached;
    try {
      const out = execSync(GLOBAL_NPM_ROOT_COMMAND, globalNpmRootExecOptions()).trim();
      cached = out || null;
    } catch {
      cached = null;
    }
    return cached;
  };
})();

/**
 * Discover top-level pi extension packages from pi-core's settings.
 *
 * Walks both settings scopes (project, then user-global) in pi's
 * own precedence order, dedupes by absolute root path (project
 * wins over user-global on collision), and returns the resolved
 * packages. Unresolved entries are silently skipped -- a missing
 * package should never surface as "unknown" in the prompt.
 *
 * Settings-file paths:
 *   - project: `<cwd>/.pi/settings.json`
 *   - user-global: `<agentDir>/settings.json`, where the agent dir is
 *     `PI_CODING_AGENT_DIR` when set, else `~/.pi/agent`.
 */
export function discoverTopLevelExtensions(
  cwd: string = process.cwd(),
  options?: {
    projectSettingsPath?: string;
    userSettingsPath?: string;
  },
): TopLevelExtension[] {
  const projectPath = options?.projectSettingsPath ?? join(cwd, ".pi", "settings.json");
  const userPath = options?.userSettingsPath ?? join(resolveAgentDir(), "settings.json");

  const seen = new Set<string>();
  const out: ResolvedPackage[] = [];
  const add = (pkg: TopLevelExtension | null, source: LoadSource) => {
    if (!pkg) return;
    if (seen.has(pkg.root)) return;
    seen.add(pkg.root);
    out.push({ pkg, source });
  };

  // Project scope first (matches pi-core's precedence).
  for (const entry of readPackageEntries(projectPath)) {
    add(resolveEntryToPackage(entry.source, "project", cwd), "project");
  }
  // User-global scope.
  for (const entry of readPackageEntries(userPath)) {
    add(resolveEntryToPackage(entry.source, "user-global", cwd), "user-global");
  }

  // Sort within each scope by name for stable output.
  out.sort((a, b) => a.pkg.name.localeCompare(b.pkg.name));

  return out.map((r) => r.pkg);
}
