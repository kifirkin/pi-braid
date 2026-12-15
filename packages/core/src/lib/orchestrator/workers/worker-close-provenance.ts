/**
 * Close provenance: classify a close caller from the role marker or the row's
 * session identity, and reconstruct the closer of a row that predates the
 * closer stamp from the session corpus.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type {
  WorkerClosedBy,
  WorkerCloseCaller,
  WorkerCloserKind,
  WorkerEntry,
} from "./worker-types.js";

// ── Close provenance ───────────────────────────────────────────────────────

/** Two session paths name the same session; resolved so a relative call matches. */
function sameSessionFile(a: string, b: string): boolean {
  return resolve(a) === resolve(b);
}

/**
 * Classify a close caller against the row it is closing. The role marker is
 * read first because it is launch-time truth no tool call can add: a process
 * carrying it is a worker whatever session it opened. With no marker, the
 * row's own session handle decides: the same file is the worker, a different
 * file is a seat, and no handle at all leaves the caller unattributable —
 * recorded `unknown` rather than guessed.
 */
export function resolveCloserKind(entry: WorkerEntry, caller: WorkerCloseCaller): WorkerCloserKind {
  if (caller.workerRole) return "worker";
  if (caller.session) {
    if (entry.workerSession && sameSessionFile(caller.session, entry.workerSession))
      return "worker";
    if (entry.workerSession) return "seat";
    return "unknown";
  }
  return "unknown";
}

/** One orchestrate call found in a session file, and when its message ran. */
interface SessionCloseCall {
  session: string;
  at: string;
  /** The session also admitted the row, which only a seat's session does. */
  admitted: boolean;
}

/**
 * The start time encoded in a session file's name
 * (`2026-01-02T03-04-05-678Z_<id>.jsonl`), or null when the name is not one.
 */
function sessionStartMs(file: string): number | null {
  const match = basename(file).match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/);
  if (!match) return null;
  const ms = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`);
  return Number.isNaN(ms) ? null : ms;
}

/** Every session file under the corpus root, one project level plus archives. */
function listSessionFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (dir: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 2) visit(full, depth + 1);
      } else if (entry.name.endsWith(".jsonl")) {
        files.push(full);
      }
    }
  };
  visit(root, 0);
  return files;
}

/**
 * Read one session file for the calls that name this worker: close calls
 * (with their message times) and whether the session ever admitted the row.
 * Only lines carrying a tool call are parsed, so a long session costs a
 * substring scan plus its orchestrate calls.
 */
function readSessionCalls(file: string, workerId: string): { closes: string[]; admitted: boolean } {
  const closeTimes: string[] = [];
  let admitted = false;
  let lines: string[];
  try {
    lines = readFileSync(file, "utf-8").split("\n");
  } catch {
    return { closes: closeTimes, admitted };
  }
  for (const line of lines) {
    if (!line.includes('"toolCall"') || !line.includes(workerId)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const at = (parsed as { timestamp?: unknown }).timestamp;
    for (const call of orchestrateCalls(parsed)) {
      if (call.workerId !== workerId) continue;
      if (call.action === "spawn-worker" || call.action === "register-worker") admitted = true;
      if (call.action === "close-worker" && typeof at === "string") closeTimes.push(at);
    }
  }
  return { closes: closeTimes, admitted };
}

/** Orchestrate tool calls anywhere in one parsed session line. */
function orchestrateCalls(node: unknown, depth = 0): Array<{ action: string; workerId: string }> {
  if (depth > 12 || !node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap((item) => orchestrateCalls(item, depth + 1));
  const record = node as { type?: unknown; name?: unknown; arguments?: unknown };
  const found: Array<{ action: string; workerId: string }> = [];
  if (record.type === "toolCall" && record.name === "orchestrate") {
    const args = record.arguments;
    const value =
      typeof args === "string"
        ? (safeJsonObject(args) ?? {})
        : ((args ?? {}) as Record<string, unknown>);
    const action = typeof value.action === "string" ? value.action : "";
    const workerId = typeof value.workerId === "string" ? value.workerId : "";
    if (action && workerId) found.push({ action, workerId });
  }
  for (const value of Object.values(record)) found.push(...orchestrateCalls(value, depth + 1));
  return found;
}

function safeJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * The latest close call that could have closed this row, from the sessions
 * that were alive during its life. Null when the corpus has none, which is a
 * row closed by a write no session recorded.
 */
function findClosingCall(entry: WorkerEntry, sessionsDir: string): SessionCloseCall | null {
  const spawned = Date.parse(entry.spawnedAt);
  const closed = entry.closedAt ? Date.parse(entry.closedAt) : Number.NaN;
  const lifetimeSkewMs = 120_000;
  let best: (SessionCloseCall & { ms: number }) | null = null;
  for (const file of listSessionFiles(sessionsDir)) {
    const start = sessionStartMs(file);
    // A session created after the row closed cannot have closed it, and one
    // created long before the row spawned kept running only if its file was
    // still written during the row's life (checked below by mtime).
    if (start !== null && Number.isFinite(closed) && start > closed + lifetimeSkewMs) continue;
    let mtimeMs: number;
    try {
      mtimeMs = statSync(file).mtimeMs;
    } catch {
      continue;
    }
    // A file written during the row's life has an mtime at or after the spawn,
    // but only on a filesystem that records sub-second times: ext4 with small
    // inodes and several overlay filesystems truncate to the second, which puts
    // a file written moments after the spawn below it. The same skew the call
    // timestamps use absorbs that granularity, so a coarse clock reports a
    // session that closed the row instead of an unknown closer.
    if (Number.isFinite(spawned) && mtimeMs < spawned - lifetimeSkewMs) continue;
    const read = readSessionCalls(file, entry.workerId);
    for (const at of read.closes) {
      const ms = Date.parse(at);
      if (Number.isNaN(ms)) continue;
      if (Number.isFinite(spawned) && ms < spawned - lifetimeSkewMs) continue;
      if (Number.isFinite(closed) && ms > closed + lifetimeSkewMs) continue;
      if (!best || ms >= best.ms) {
        best = { session: file, at, admitted: read.admitted, ms };
      }
    }
  }
  return best ? { session: best.session, at: best.at, admitted: best.admitted } : null;
}

/**
 * The closer of a row that predates the stamp, read from its closing session.
 * Only reached for a closed row with no `closedBy` and a caller-supplied
 * sessions root; a stamped row never consults the corpus.
 */
export function derivedCloser(entry: WorkerEntry, sessionsDir: string): WorkerClosedBy | null {
  const call = findClosingCall(entry, sessionsDir);
  if (!call || !entry.closedAt) return null;
  let kind: WorkerCloserKind;
  if (entry.workerSession) {
    kind = sameSessionFile(call.session, entry.workerSession) ? "worker" : "seat";
  } else if (call.admitted) {
    // A session that admitted the row is the seat that spawned it.
    kind = "seat";
  } else {
    const start = sessionStartMs(call.session);
    const spawned = Date.parse(entry.spawnedAt);
    // A session that began at or after the spawn and never admitted the row is
    // the row's own worker session: the worker opened it to do the work.
    kind =
      start !== null && Number.isFinite(spawned) && start >= spawned - 60_000
        ? "worker"
        : "unknown";
  }
  return { kind, session: call.session, at: entry.closedAt };
}
