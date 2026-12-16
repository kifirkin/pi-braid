/**
 * Over-correction gate destructive matcher: classifies a bash command or a
 * write call against the conservative destructive set (git reset --hard,
 * path-restoring checkout, restore/revert/branch -D/clean -f, rm of a
 * tracked or manifest file, and emptying such a file). No gate state.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";
import { getDeliverablesFilePath } from "../../../lib/config/braid-paths.js";

// Destructive matcher

export interface DestructiveMatch {
  label: string;
}

const GIT_SUBS = new Set(["reset", "checkout", "restore", "revert", "branch", "clean"]);

/** Split a shell command on top-level && || ; | and newlines (quote-aware). */
function shellSegments(command: string): string[] {
  const segments: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && quote === '"') {
        cur += command[i + 1] ?? "";
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if ((ch === "&" || ch === "|") && command[i + 1] === ch) {
      segments.push(cur);
      cur = "";
      i++;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n") {
      segments.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  segments.push(cur);
  return segments.map((s) => s.trim()).filter(Boolean);
}

/** Tokenize one shell segment, dropping quote characters. */
function shellTokens(segment: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === "\\" && quote === '"') {
        cur += segment[i + 1] ?? "";
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

/** Repo root for a cwd, or null when not inside a git worktree. */
function resolveRepoRoot(cwd: string): string | null {
  try {
    const out = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf-8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (!out) return null;
    try {
      return realpathSync(out);
    } catch {
      return out;
    }
  } catch {
    return null;
  }
}

/** Canonical cwd (macOS /var vs /private/var): target paths must match git's. */
function canonicalCwd(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    return cwd;
  }
}

/** Paths recorded in the project's deliverables manifest (last 100 records). */
function readManifestPaths(repoRoot: string): Set<string> {
  const out = new Set<string>();
  try {
    const manifestPath = getDeliverablesFilePath(repoRoot);
    if (!existsSync(manifestPath)) return out;
    const lines = readFileSync(manifestPath, "utf-8").split("\n").filter(Boolean);
    for (const line of lines.slice(-100)) {
      try {
        const record = JSON.parse(line) as { files?: Array<{ path?: unknown }> };
        for (const f of record.files ?? []) {
          if (typeof f?.path === "string" && f.path) out.add(f.path);
        }
      } catch {
        // malformed manifest line — skip it, the leg stays best-effort
      }
    }
  } catch {
    // manifest unreadable — no manifest leg
  }
  return out;
}

/** True when the absolute path is a git-tracked file or a manifest deliverable. */
function isTrackedOrManifest(repoRoot: string, absPath: string): boolean {
  const rel = path.relative(repoRoot, absPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  try {
    execFileSync("git", ["ls-files", "--error-unmatch", "--", rel], {
      cwd: repoRoot,
      encoding: "utf-8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return true;
  } catch {
    // not tracked (or not a repo) — fall through to the manifest leg
  }
  return readManifestPaths(repoRoot).has(rel);
}

/** Match a git segment against the destructive set; null when benign. */
function matchGitSegment(tokens: string[]): DestructiveMatch | null {
  const bin = tokens[0];
  if (!(bin === "git" || bin.endsWith("/git"))) return null;
  let subIdx = -1;
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith("-")) continue;
    if (GIT_SUBS.has(t)) {
      subIdx = i;
      break;
    }
  }
  if (subIdx < 0) return null;
  const sub = tokens[subIdx];
  const rest = tokens.slice(subIdx + 1);
  const flags = rest.filter((t) => t.startsWith("-"));
  switch (sub) {
    case "reset":
      return flags.includes("--hard") ? { label: "git reset --hard" } : null;
    case "checkout": {
      // Path-restoring forms only (`git checkout -- <path>` /
      // `git checkout <ref> -- <path>`); branch navigation has no `--`.
      const sep = rest.indexOf("--");
      if (sep < 0) return null;
      const paths = rest.slice(sep + 1).filter((t) => t && !t.startsWith("-"));
      return paths.length > 0 ? { label: `git checkout -- <path> (${paths.join(" ")})` } : null;
    }
    case "restore":
      return { label: "git restore" };
    case "revert":
      return { label: "git revert" };
    case "branch":
      return flags.includes("-D") ? { label: "git branch -D" } : null;
    case "clean": {
      const forced = flags.some((f) => f === "--force" || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(f));
      return forced ? { label: "git clean -f" } : null;
    }
    default:
      return null;
  }
}

/** Match an rm segment whose targets resolve to tracked/manifest files. */
function matchRmSegment(tokens: string[], cwd: string): DestructiveMatch | null {
  const bin = tokens[0];
  if (!(bin === "rm" || bin.endsWith("/rm"))) return null;
  const targets = tokens.slice(1).filter((t) => t !== "--" && !t.startsWith("-"));
  if (targets.length === 0) return null;
  const repoRoot = resolveRepoRoot(cwd);
  if (!repoRoot) return null;
  const base = canonicalCwd(cwd);
  const hits: string[] = [];
  for (const target of targets) {
    // Shell expansions cannot be resolved statically — never guess.
    if (/[*?[\]{}~$`]/.test(target)) continue;
    const abs = path.resolve(base, target);
    if (isTrackedOrManifest(repoRoot, abs)) hits.push(target);
  }
  return hits.length > 0 ? { label: `rm of tracked file(s): ${hits.join(", ")}` } : null;
}

/**
 * Classify a bash command against the conservative destructive set.
 * Repo resolution runs only after an rm candidate was found.
 */
export function matchDestructiveBash(
  command: string,
  cwd: string = process.cwd(),
): DestructiveMatch | null {
  if (!command) return null;
  for (const segment of shellSegments(command)) {
    const tokens = shellTokens(segment);
    if (tokens.length === 0) continue;
    const hit = matchGitSegment(tokens) ?? matchRmSegment(tokens, cwd);
    if (hit) return hit;
  }
  return null;
}

/**
 * Classify a write call: emptying an existing tracked (or manifest) file.
 * Repo resolution runs only after the emptying pattern was found.
 */
export function matchDestructiveWrite(
  input: Record<string, unknown> | undefined,
  cwd: string = process.cwd(),
): DestructiveMatch | null {
  const filePath = (input?.path as string) ?? (input?.target as string);
  const content = input?.content;
  if (typeof filePath !== "string" || !filePath) return null;
  if (typeof content !== "string" || content.trim() !== "") return null;
  const abs = path.resolve(canonicalCwd(cwd), filePath);
  try {
    if (!statSync(abs).isFile()) return null;
  } catch {
    return null;
  }
  const repoRoot = resolveRepoRoot(cwd);
  if (!repoRoot) return null;
  if (!isTrackedOrManifest(repoRoot, abs)) return null;
  const rel = path.relative(repoRoot, abs);
  return { label: `emptying tracked file ${rel}` };
}
