/**
 * Session Recall - session paths, project labels, backend detection, and
 * jsonl file discovery.
 */

import { execFileSync } from "node:child_process";
import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../../lib/core/logger.js";
import type { SearchBackend } from "./types.js";

const log = createLogger("session-recall-search");

// Paths

/**
 * The subset of the extension context the session root needs. Kept structural
 * so callers can pass the tool-handler ctx without importing pi's types here.
 */
export interface SessionsDirContext {
  sessionManager?: { getSessionDir?: () => string | undefined };
}

/**
 * Resolve the directory session search walks, from pi's own handle.
 *
 * `ctx.sessionManager.getSessionDir()` reflects the session directory actually
 * in use (settings, PI_CODING_AGENT_SESSION_DIR, --session-dir). Under pi's
 * default layout it is one encoded-cwd directory under the agent's sessions
 * root, and search keeps the whole root so the cross-project scan does not
 * silently narrow; a configured sessionDir is itself the root, with sessions
 * stored flat inside it. Without a session manager, fall back to the agent
 * directory pi resolves (honoring PI_CODING_AGENT_DIR).
 */
export function getSessionsDir(source?: SessionsDirContext): string {
  const defaultRoot = join(getAgentDir(), "sessions");
  let sessionDir: string | undefined;
  try {
    sessionDir = source?.sessionManager?.getSessionDir?.();
  } catch {
    // A stale ctx getter throws; fall through to the default root.
  }
  if (!sessionDir) return defaultRoot;
  const parent = dirname(sessionDir);
  const isDefaultProjectDir = parent === defaultRoot && /^--.*--$/.test(basename(sessionDir));
  return isDefaultProjectDir ? parent : sessionDir;
}

export function projectFromPath(sessionPath: string): string {
  const match = sessionPath.match(/sessions[/\\](--.*?--)[/\\]/);
  if (!match || !match[1]) return "~";
  const dirPath = sessionPath.slice(0, (match.index ?? 0) + match[0].length - 1);
  const cached = _projectByDir.get(dirPath);
  if (cached !== undefined) return cached;
  const cwd = cwdForSessionDir(sessionPath, dirPath);
  const label = cwd ? labelFromCwd(cwd) : decodeEncodedDir(match[1]);
  _projectByDir.set(dirPath, label);
  return label;
}

/**
 * The encoded directory name is lossy: `-` is both the path separator and a
 * legal character inside a name, so `--Users-<user>-projects-agents-pi-braid--`
 * is ambiguous between `projects/agents/pi/braid` and `projects/agents/pi-braid`.
 * Decoding it is the last resort; it is only reached when no session file in
 * the directory carries a header (see `cwdForSessionDir`).
 */
function decodeEncodedDir(encodedDir: string): string {
  let encoded = encodedDir.slice(2, -2);
  const homeEncoded = homedir()
    .replace(/^[/\\]/, "")
    .replace(/[/\\:]/g, "-");
  if (encoded.startsWith(homeEncoded + "-")) {
    encoded = encoded.slice(homeEncoded.length + 1);
  } else if (encoded === homeEncoded) {
    return "~";
  }
  return encoded.replace(/-/g, "/") || "~";
}

/**
 * Authoritative project for a session path: the `cwd` its header records.
 *
 * Live session files open with a `{type:"session",cwd}` header, which pi-core
 * itself reads back to recover the cwd (the directory name cannot be decoded).
 * A compaction archive has no header, so the same directory's live siblings
 * stand in for it: every file under one `--<encoded>--/` directory ran in one
 * cwd by construction.
 */
function cwdForSessionDir(sessionPath: string, dirPath: string): string | undefined {
  const own = headerCwd(sessionPath);
  if (own) return own;
  try {
    for (const name of readdirSync(dirPath)) {
      if (!name.endsWith(".jsonl")) continue;
      const cwd = headerCwd(join(dirPath, name));
      if (cwd) return cwd;
    }
  } catch {
    /* unreadable directory - fall back to the name */
  }
  return undefined;
}

/** Header lines are a few hundred bytes; this only guards a pathological file. */
const HEADER_SCAN_BYTES = 4096;

/** The cwd a session header records, read without loading the session body. */
function headerCwd(filePath: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(HEADER_SCAN_BYTES);
    const read = readSync(fd, buf, 0, HEADER_SCAN_BYTES, 0);
    if (read <= 0) return undefined;
    const line = buf.subarray(0, read).toString("utf-8").split("\n", 1)[0];
    const parsed = JSON.parse(line ?? "") as { type?: unknown; cwd?: unknown };
    if (parsed.type !== "session" || typeof parsed.cwd !== "string" || !parsed.cwd) {
      return undefined;
    }
    return parsed.cwd;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Render a cwd the way the encoded directory name renders it: `~` for home,
 * home-relative below it, and without its leading separator elsewhere. This is
 * the inverse of `projectFromPath` and the only way to compare a candidate's
 * project label against the current cwd. */
export function labelFromCwd(cwd: string): string {
  const norm = cwd.replace(/[/\\]+$/, "").replace(/\\/g, "/");
  const home = homedir()
    .replace(/[/\\]+$/, "")
    .replace(/\\/g, "/");
  if (norm === home) return "~";
  if (norm.startsWith(home + "/")) return norm.slice(home.length + 1);
  return norm.replace(/^[/\\]/, "");
}

/**
 * Whether a session path belongs to the `project` filter the caller passed.
 * The filter matches the raw path (so the encoded directory name still works)
 * and the resolved project label (so the label the tools print is usable as a
 * filter - before this, `--Users-<user>-projects-agents-pi-braid--` printed as
 * `projects/agents/pi/braid` and filtering by that label found nothing).
 */
export function pathMatchesProject(sessionPath: string, projectFilter: string): boolean {
  return (
    sessionPath.includes(projectFilter) || projectFromPath(sessionPath).includes(projectFilter)
  );
}

export function dateFromPath(sessionPath: string): string {
  const match = sessionPath.match(/(\d{4}-\d{2}-\d{2})T/);
  if (match?.[1]) return match[1];
  // Compaction archives are named <sessionId>-<leafId>-<epoch>.jsonl — no date
  // stamp — so a path-only parser reports "unknown" and drops them from the
  // search, stats and batch views. Fall back to the file's mtime (the archive
  // is written once, at compaction, then immutable). Only undated paths are
  // stat'd, so live sessions cost nothing extra.
  try {
    return statSync(sessionPath).mtime.toISOString().slice(0, 10);
  } catch {
    return "unknown";
  }
}

// State (module-level, process-global by design)
// Cached search backend detection result. Survives across calls within the
// same process. Not per-session because there's no ctx available during
// tool execution (the tool execute callback doesn't receive ctx with
// sessionKey).

let _cachedBackend: SearchBackend | undefined;

// Project label per session directory. A directory's cwd is fixed for the life
// of the directory, so caching the derived label is keyed by immutable
// filesystem state, not per-session state that would leak between sessions.
// Worth caching: `stats` and `batch` label every matched file, and one
// directory holds every session of one project.
const _projectByDir = new Map<string, string>();

export function getSearchBackend(): SearchBackend {
  if (_cachedBackend !== undefined) return _cachedBackend;
  for (const cmd of ["rg", "grep"] as const) {
    try {
      execFileSync(cmd, ["--version"], { stdio: "ignore", timeout: 5000 });
      _cachedBackend = cmd;
      return cmd;
    } catch {
      /* try next */
    }
  }
  _cachedBackend = "node";
  return "node";
}

// File discovery

export async function walkJsonlFiles(dir: string): Promise<string[]> {
  const results: string[] = [];
  async function walk(d: string) {
    let entries;
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith(".jsonl")) results.push(full);
    }
  }
  await walk(dir);
  return results;
}
