/**
 * Durable session-record store: shared primitives.
 *
 * The JSONL store file, the best-effort append, the once-per-process write
 * failure warning, and the per-session extension-state bucket every writer
 * and reader resolves its session identity through.
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../../lib/core/logger.js";
import { getExtensionState } from "../../../../lib/state/extension-state.js";
import {
  resolveSessionProfileForCwd,
  type ResolvedSessionProfile,
} from "../../../../lib/config/session-profiles.js";

const log = createLogger("skills-tool");

/** Local-time calendar month of a date, "YYYY-MM". */
export function monthOf(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

// Store I/O (append-only JSONL)

/**
 * Append one record line. Best-effort: every error is swallowed (this runs on
 * the agent-loop and tool-result paths — a telemetry failure must never
 * break a turn). Returns true when the line landed on disk.
 */
export function appendLine(record: object, storePath: string): boolean {
  try {
    mkdirSync(dirname(storePath), { recursive: true });
    appendFileSync(storePath, `${JSON.stringify(record)}\n`, "utf-8");
    return true;
  } catch (err) {
    reportRecordFailure(err);
    return false;
  }
}

/** Warned once per process about a refused adoption-record append. */
let _warnedRecordFailure = false;

export function reportRecordFailure(err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  if (_warnedRecordFailure) {
    log.debug(`session adoption record write failed (best-effort): ${message}`);
    return;
  }
  _warnedRecordFailure = true;
  log.warn(`session adoption record write failed (best-effort): ${message}`);
}

interface SessionRecordState {
  /** Set once the session's start record has been written. */
  startRecorded: boolean;
  /** Session-scoped profile resolution — the config is read once per session. */
  profile?: ResolvedSessionProfile;
}

const RECORDS_STATE_KEY = "skills-session-records";

/** The session's record state, created on first use for this session. */
export function getSessionRecordState(ctx: ExtensionContext): SessionRecordState {
  return getExtensionState(
    ctx,
    RECORDS_STATE_KEY,
    (): SessionRecordState => ({ startRecorded: false }),
  );
}

/** Extract (sessionId, cwd) from a real extension context; undefined otherwise. */
export function resolveSession(
  ctx: ExtensionContext,
): { sessionId: string; cwd?: string } | undefined {
  try {
    const sessionId = ctx.sessionManager.getSessionId();
    return sessionId ? { sessionId, cwd: ctx.cwd } : undefined;
  } catch {
    return undefined; // fake/partial ctx (tests) or session not ready
  }
}

/**
 * The session's effective profile, resolved from the braid config on first
 * use and cached with the records state, so telemetry and the hint path
 * always agree on one name for one session.
 */
export function getSessionProfile(ctx: ExtensionContext): ResolvedSessionProfile {
  const state = getSessionRecordState(ctx);
  if (!state.profile) state.profile = resolveSessionProfileForCwd(ctx.cwd);
  return state.profile;
}

/** Resolve the session identity a record needs, or undefined for a fake ctx. */
export function applicabilityBase(
  ctx: ExtensionContext,
): { sessionId: string; role: string; month: string; updatedAt: string } | undefined {
  const sess = resolveSession(ctx);
  if (!sess) return undefined;
  return {
    sessionId: sess.sessionId,
    role: getSessionProfile(ctx).name,
    month: monthOf(new Date()),
    updatedAt: new Date().toISOString(),
  };
}

export function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
