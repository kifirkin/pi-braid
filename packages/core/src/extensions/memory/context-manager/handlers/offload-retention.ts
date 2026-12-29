// Bounded TTL retention for flushed offload files under offloadDir().
//
// Offload writers (`toolresult-capture-cap.ts`, `context-emergency.ts`,
// `offload.ts`, `run-tool/run.ts`) append `<offloadDir()>/<sessionId>/<tool>-<id>.txt`
// and never remove them (~3,500 files / ~98 MB accumulated on the operator Mac).
// Every six hours at most (rate-limited by an atomic stamp file inside
// offloadDir(), unref'd timer after session_start) this sweep removes `.txt`
// files whose mtime is older than TTL (default 14 days) while:
//   - never following symlinks and never recursing outside immediate session dirs,
//   - only touching `*.txt` regular files (stamp files and other names untouched),
//   - removing a subdirectory only with non-recursive rmdir when it is empty,
//   - skipping any file referenced by the current live branch or by a session
//     JSONL modified within the last 7 days (single regex scan per name group,
//     hard total byte budget on transcript scanning).

import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { offloadDir } from "../../../../lib/config/braid-paths.js";
import { readSettingsFile } from "../../../../lib/config/per-tool-settings.js";
import { SESSION_START } from "../../../../lib/core/event-names.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { log } from "./shared.js";

export const DEFAULT_OFFLOAD_TTL_DAYS = 14;
export const OFFLOAD_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const OFFLOAD_SWEEP_START_DELAY_MS = 10_000;
const SESSION_REFERENCE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_SCAN_BYTES = 200 * 1024 * 1024;
const SCAN_CHUNK_BYTES = 1024 * 1024;
const MAX_FILES_SCANNED = 600;

export interface OffloadSweepResult {
  scanned: number;
  deleted: number;
  protectedSkipped: number;
  tooNew: number;
  errors: number;
  emptyDirsRemoved: number;
  bytesFreed: number;
}

function zeroResult(): OffloadSweepResult {
  return {
    scanned: 0,
    deleted: 0,
    protectedSkipped: 0,
    tooNew: 0,
    errors: 0,
    emptyDirsRemoved: 0,
    bytesFreed: 0,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildNameGroups(names: Set<string>): RegExp[] {
  const list = [...names].filter((n) => n.length > 0).sort((a, b) => b.length - a.length);
  const groups: RegExp[] = [];
  for (let i = 0; i < list.length; i += 200) {
    groups.push(
      new RegExp(
        list
          .slice(i, i + 200)
          .map(escapeRegExp)
          .join("|"),
        "g",
      ),
    );
  }
  return groups;
}

function findReferencedInText(text: string, groups: RegExp[]): Set<string> {
  const found = new Set<string>();
  for (const re of groups) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      if (m[0]) found.add(m[0]);
    }
  }
  return found;
}

/** Scan recent session JSONL files in fixed-size chunks for candidate filenames. */
function collectReferencedFromSessions(
  sessionFilesDir: string,
  candidateNames: Set<string>,
  nowMs: number,
  maxScanBytes: number,
): { referenced: Set<string>; errors: number } {
  const referenced = new Set<string>();
  let errors = 0;
  if (candidateNames.size === 0 || !(maxScanBytes > 0)) return { referenced, errors };
  if (!existsSync(sessionFilesDir)) return { referenced, errors };

  const files: Array<{ path: string; mtimeMs: number; size: number }> = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 3 || files.length >= 4000) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      errors++;
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          const st = lstatSync(full);
          if (nowMs - st.mtimeMs <= SESSION_REFERENCE_WINDOW_MS) {
            files.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
          }
        } catch {
          errors++;
        }
      }
    }
  };
  walk(sessionFilesDir, 0);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const groups = buildNameGroups(candidateNames);
  let bytesRead = 0;
  let filesScanned = 0;
  for (const file of files) {
    if (bytesRead >= maxScanBytes || filesScanned >= MAX_FILES_SCANNED) break;
    filesScanned++;
    let fd: number | undefined;
    try {
      fd = openSync(file.path, "r");
      const buf = Buffer.allocUnsafe(SCAN_CHUNK_BYTES);
      let carry = "";
      while (bytesRead < maxScanBytes) {
        const toRead = Math.min(SCAN_CHUNK_BYTES, maxScanBytes - bytesRead);
        const n = readSync(fd, buf, 0, toRead, null);
        if (n <= 0) break;
        bytesRead += n;
        const text = carry + buf.toString("utf8", 0, n);
        const hits = findReferencedInText(text, groups);
        for (const h of hits) referenced.add(h);
        if (referenced.size === candidateNames.size) break;
        carry = text.slice(-256);
      }
    } catch {
      errors++;
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          /* already closed */
        }
      }
    }
    if (referenced.size === candidateNames.size) break;
  }
  return { referenced, errors };
}

export function resolveOffloadTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.BRAID_OFFLOAD_TTL_DAYS;
  if (raw === undefined || String(raw).trim() === "") {
    return DEFAULT_OFFLOAD_TTL_DAYS * 24 * 60 * 60 * 1000;
  }
  const days = Number(raw);
  if (!Number.isFinite(days) || days < 0) {
    return DEFAULT_OFFLOAD_TTL_DAYS * 24 * 60 * 60 * 1000;
  }
  if (days === 0) return 0;
  return Math.max(1, days) * 24 * 60 * 60 * 1000;
}

export function resolveSessionFilesDir(
  env: NodeJS.ProcessEnv = process.env,
  settings: Record<string, unknown> = {},
): string {
  const expandHome = (p: string): string =>
    p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
  const explicit = settings.sessionDir;
  if (typeof explicit === "string" && explicit.trim() !== "") {
    return expandHome(explicit.trim());
  }
  const agentDir = env.PI_CODING_AGENT_DIR;
  if (typeof agentDir === "string" && agentDir.trim() !== "") {
    let a = expandHome(agentDir.trim());
    if (a.startsWith("file://")) a = a.slice("file://".length);
    return join(a, "sessions");
  }
  return join(homedir(), ".pi", "agent", "sessions");
}

export function sweepOffloadStore(
  options: {
    rootDir?: string;
    sessionFilesDir?: string;
    nowMs?: number;
    ttlMs?: number;
    liveBranchText?: string;
    maxScanBytes?: number;
  } = {},
): OffloadSweepResult {
  const res = zeroResult();
  const rootDir = options.rootDir ?? offloadDir();
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? resolveOffloadTtlMs();
  if (!(ttlMs > 0) || !existsSync(rootDir)) return res;

  const candidates: Array<{ path: string; dir: string; name: string; size: number }> = [];
  try {
    const rootEntries = readdirSync(rootDir, { withFileTypes: true });
    for (const sub of rootEntries) {
      if (!sub.isDirectory() || sub.isSymbolicLink() || sub.name.startsWith(".")) continue;
      const subDir = join(rootDir, sub.name);
      let subFiles;
      try {
        subFiles = readdirSync(subDir, { withFileTypes: true });
      } catch {
        res.errors++;
        continue;
      }
      for (const file of subFiles) {
        if (!file.isFile() || file.isSymbolicLink() || !file.name.endsWith(".txt")) continue;
        const full = join(subDir, file.name);
        let st;
        try {
          st = lstatSync(full);
          if (!st.isFile()) continue;
        } catch {
          res.errors++;
          continue;
        }
        res.scanned++;
        if (st.mtimeMs > nowMs || nowMs - st.mtimeMs < ttlMs) {
          res.tooNew++;
          continue;
        }
        candidates.push({ path: full, dir: subDir, name: file.name, size: st.size });
      }
    }
  } catch {
    res.errors++;
    return res;
  }
  if (candidates.length === 0) return res;

  const names = new Set(candidates.map((c) => c.name));
  const groups = buildNameGroups(names);
  const protectedNames = options.liveBranchText
    ? findReferencedInText(options.liveBranchText, groups)
    : new Set<string>();
  const sessionScan = collectReferencedFromSessions(
    options.sessionFilesDir ?? "",
    names,
    nowMs,
    options.maxScanBytes ?? DEFAULT_MAX_SCAN_BYTES,
  );
  res.errors += sessionScan.errors;
  for (const n of sessionScan.referenced) protectedNames.add(n);

  const touchedDirs = new Set<string>();
  for (const c of candidates) {
    touchedDirs.add(c.dir);
    if (protectedNames.has(c.name)) {
      res.protectedSkipped++;
      continue;
    }
    try {
      // Re-stat immediately before unlinking: a file rewritten by a live writer
      // since our scan now has a fresh mtime and must be kept.
      const st = lstatSync(c.path);
      if (!st.isFile() || st.mtimeMs > nowMs || nowMs - st.mtimeMs < ttlMs) {
        res.tooNew++;
        continue;
      }
      unlinkSync(c.path);
      res.deleted++;
      res.bytesFreed += st.size;
    } catch {
      res.errors++;
    }
  }

  for (const dir of touchedDirs) {
    try {
      if (readdirSync(dir).length === 0) {
        rmdirSync(dir);
        res.emptyDirsRemoved++;
      }
    } catch {
      /* non-empty or concurrently removed */
    }
  }
  return res;
}

function readStamp(rootDir: string): number | null {
  try {
    const fd = openSync(join(rootDir, "retention-sweep.json"), "r");
    try {
      const buf = Buffer.alloc(512);
      const n = readSync(fd, buf, 0, 512, 0);
      const parsed = JSON.parse(buf.toString("utf8", 0, n)) as { lastRunAt?: unknown };
      return typeof parsed.lastRunAt === "number" ? parsed.lastRunAt : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function writeStamp(rootDir: string, lastRunAt: number): void {
  try {
    mkdirSync(rootDir, { recursive: true });
    const tmp = join(rootDir, `.retention-sweep-${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify({ lastRunAt }), { mode: 0o600 });
    renameSync(tmp, join(rootDir, "retention-sweep.json"));
  } catch {
    /* stamp failure only risks an extra sweep next session */
  }
}

export function runScheduledOffloadSweep(
  ctx?: unknown,
  options?: { sessionFilesDir?: string; nowMs?: number; ttlMs?: number },
): OffloadSweepResult {
  const rootDir = offloadDir();
  const nowMs = options?.nowMs ?? Date.now();
  const ttlMs = options?.ttlMs ?? resolveOffloadTtlMs();
  if (!(ttlMs > 0)) return zeroResult();
  const lastRunAt = readStamp(rootDir);
  if (lastRunAt !== null && nowMs >= lastRunAt && nowMs - lastRunAt < OFFLOAD_SWEEP_INTERVAL_MS) {
    return zeroResult();
  }
  writeStamp(rootDir, nowMs);

  let liveBranchText = "";
  try {
    const sm = (ctx as { sessionManager?: { getBranch?: () => unknown[] } })?.sessionManager;
    if (typeof sm?.getBranch === "function") {
      liveBranchText = JSON.stringify(sm.getBranch() ?? []).slice(-32 * 1024 * 1024);
    }
  } catch {
    liveBranchText = "";
  }
  let sessionFilesDir = options?.sessionFilesDir ?? "";
  if (options?.sessionFilesDir === undefined) {
    try {
      sessionFilesDir = resolveSessionFilesDir(process.env, readSettingsFile());
    } catch {
      sessionFilesDir = "";
    }
  }
  return sweepOffloadStore({
    rootDir,
    sessionFilesDir,
    nowMs,
    ttlMs,
    liveBranchText,
  });
}

export function registerOffloadRetentionSweep(pi: ExtensionAPI): void {
  pi.on(SESSION_START, (_event: unknown, ctx: unknown) => {
    const timer = setTimeout(() => {
      try {
        const r = runScheduledOffloadSweep(ctx);
        if (r.deleted > 0) {
          log.info(
            `[context-manager] Offload retention sweep: removed ${r.deleted} expired ` +
              `file(s), freed ${Math.round(r.bytesFreed / 1024)} KiB, protected ` +
              `${r.protectedSkipped} referenced file(s)`,
          );
        }
      } catch (err) {
        log.debug("[context-manager] Offload retention sweep failed (non-fatal):", err);
      }
    }, OFFLOAD_SWEEP_START_DELAY_MS);
    if (typeof timer.unref === "function") timer.unref();
  });
}
