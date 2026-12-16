/**
 * Adherence meter session-entry reading and aggregation: the active-branch
 * walk, session JSONL parsing, sibling-file listing, session metadata
 * helpers, envelope stripping and the per-rule delivery/repeat/suppression
 * counters.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { INJECTION_ENTRY_TYPE, reprimeBodyKey } from "../../utils/injection-tracker.js";

// ── Entry reading ───────────────────────────────────────────────────────────

interface SessionEntryLike {
  id?: unknown;
  parentId?: unknown;
  type?: unknown;
  customType?: unknown;
  data?: unknown;
}

/**
 * Walk the active branch of a session entry array.
 *
 * Session files contain abandoned branches after a checkout / tree
 * navigation; only entries reachable by `parentId` from the last entry count,
 * because abandoned branches are alternative histories that never happened.
 * Arrays without resolvable parent links (synthetic input, exotic stores) are
 * returned unchanged.
 */
export function activeBranchEntries(entries: readonly unknown[]): unknown[] {
  const list = entries.filter((e): e is SessionEntryLike => typeof e === "object" && e !== null);
  const byId = new Map<string, SessionEntryLike>();
  for (const e of list) if (typeof e.id === "string") byId.set(e.id, e);
  const hasLinks = list.some((e) => typeof e.parentId === "string" && byId.has(e.parentId));
  const last = [...list].reverse().find((e) => typeof e.id === "string");
  if (!last || !hasLinks) return [...entries];

  const chain: SessionEntryLike[] = [];
  const seen = new Set<string>();
  let cur: SessionEntryLike | undefined = last;
  while (cur && typeof cur.id === "string" && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.push(cur);
    cur = typeof cur.parentId === "string" ? byId.get(cur.parentId) : undefined;
  }
  return chain.reverse();
}

/**
 * Read + parse a session JSONL file into entries. Malformed lines are skipped
 * (a truncated tail must not kill the meter); the whole file is parsed because
 * the active-branch walk needs every entry's id/parentId.
 */
export function readSessionEntriesFromFile(
  file: string,
  readFile: (file: string) => string = (f) => fs.readFileSync(f, "utf8"),
): unknown[] {
  const entries: unknown[] = [];
  let raw: string;
  try {
    raw = readFile(file);
  } catch {
    return entries;
  }
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      // partial line (live file tail) or corruption — skip, never throw
    }
  }
  return entries;
}

/**
 * Session files next to `sessionFile`, newest first, excluding the file
 * itself. The pi naming scheme is `<ISO-timestamp>_<id>.jsonl`, so a
 * lexicographic filename sort is chronological; it stays deterministic for
 * names outside the scheme.
 */
export function listSiblingSessionFiles(
  sessionFile: string,
  readDir: (dir: string) => string[] = (d) => fs.readdirSync(d),
): string[] {
  const dir = path.dirname(sessionFile);
  const current = path.resolve(sessionFile);
  let names: string[];
  try {
    names = readDir(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith(".jsonl"))
    .map((n) => path.join(dir, n))
    .filter((f) => path.resolve(f) !== current)
    .sort((a, b) => path.basename(b).localeCompare(path.basename(a)));
}

/** Session id from the file's header entry, falling back to the filename. */
export function sessionIdOf(file: string, entries: readonly unknown[]): string {
  for (const raw of entries) {
    const e = raw as { type?: unknown; id?: unknown } | null;
    if (e?.type === "session" && typeof e.id === "string" && e.id) return e.id;
  }
  const base = path.basename(file).replace(/\.jsonl$/, "");
  const parts = base.split("_");
  return parts.length > 1 ? parts[parts.length - 1] : base;
}

/** Last-write time of a session file (0 when unavailable). */
export function fileMtimeMs(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** Size of a session file in bytes (0 when unavailable). */
export function fileSizeBytes(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

// ── Aggregation ─────────────────────────────────────────────────────────────

/** Per-rule counts for one session. */
export interface RuleAdherence {
  /** Stable key: `<source>::<normalized body>`. */
  rule: string;
  /** Emitting detector path (the entry's `source`). */
  source: string;
  /** Human-readable body, envelope stripped (first occurrence wins). */
  signal: string;
  deliveries: number;
  repeats: number;
  suppressions: number;
  firstAt: number;
  lastAt: number;
}

/**
 * Strip the universal whisper envelope (and the end marker) that
 * `applyWhisperEnvelope` adds before `trackInjection` stores the content, so
 * the key and the readable signal carry no clock.
 */
export function stripWhisperEnvelope(content: string): string {
  return content
    .replace(/^\[braid-whisper - [^\]\n]*\]\n?/, "")
    .replace(/\s*\[braid-whisper-end\]\s*$/, "")
    .trim();
}

/**
 * Count durable injection entries into per-rule rows. Input should already be
 * branch-filtered (see `activeBranchEntries`); non-injection entries and
 * malformed payloads are skipped.
 */
export function aggregateRuleAdherence(entries: readonly unknown[]): RuleAdherence[] {
  const byRule = new Map<string, RuleAdherence>();
  for (const raw of entries) {
    const e = raw as SessionEntryLike | null;
    if (e?.type !== "custom" || e.customType !== INJECTION_ENTRY_TYPE) continue;
    const data = e.data as
      | { source?: unknown; content?: unknown; display?: unknown; timestamp?: unknown }
      | null
      | undefined;
    if (!data || typeof data.source !== "string" || typeof data.content !== "string") continue;

    const signal = stripWhisperEnvelope(data.content);
    const rule = `${data.source}::${reprimeBodyKey(signal)}`;
    const at = typeof data.timestamp === "number" ? data.timestamp : 0;
    let rec = byRule.get(rule);
    if (!rec) {
      rec = {
        rule,
        source: data.source,
        signal,
        deliveries: 0,
        repeats: 0,
        suppressions: 0,
        firstAt: at,
        lastAt: at,
      };
      byRule.set(rule, rec);
    }
    if (data.display === false) rec.suppressions++;
    else rec.deliveries++;
    if (at > 0) {
      if (rec.firstAt === 0 || at < rec.firstAt) rec.firstAt = at;
      if (at > rec.lastAt) rec.lastAt = at;
    }
  }
  for (const rec of byRule.values()) rec.repeats = Math.max(0, rec.deliveries - 1);
  return [...byRule.values()].sort(
    (a, b) =>
      b.deliveries + b.suppressions - (a.deliveries + a.suppressions) ||
      a.rule.localeCompare(b.rule),
  );
}
