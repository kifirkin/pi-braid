/**
 * Injection Tracker recording - turns a send into tracked, durable state:
 * `trackInjection` writes the in-memory record and the `braid_injection`
 * session entry, and the branch reconstruction helpers rebuild the active
 * bucket from the session's branch entries.
 *
 * All module-level state lives in `injection-tracker-state.ts`.
 */

import { createLogger } from "../core/logger.js";
import { nextId } from "./id.js";
import {
  INJECTION_ENTRY_TYPE,
  MAX_INJECTIONS,
  MAX_INJECTION_CONTENT,
  appendInjectionToBucket,
  getInjectionEntryAppender,
  replaceActiveBucketInjections,
  type Injection,
} from "./injection-tracker-state.js";

const log = createLogger("injection-tracker");

/**
 * Track a message injection. Call this from any extension that sends
 * pi.sendMessage or pi.sendUserMessage.
 */
export function trackInjection(params: {
  type: Injection["type"];
  source: string;
  content: string;
  display?: boolean;
  steer?: boolean;
  turn?: number;
  sessionId?: string;
  /**
   * Keep the body verbatim instead of the display cap. For records where the
   * entry IS the durable copy of the text (owner input that a compaction
   * boundary may otherwise lose), a truncated record would be a partial loss.
   */
  fullContent?: boolean;
}): void {
  const { type, source, content, display = true, steer = false, turn = 0 } = params;
  const injection = createInjection(
    type,
    source,
    content,
    display,
    steer,
    turn,
    params.fullContent === true ? undefined : MAX_INJECTION_CONTENT,
  );

  appendInjectionToBucket(injection, params.sessionId);
  appendInjectionEntry(injection);
}

/**
 * Append the durable record for one tracked injection. Best-effort: the
 * in-memory bucket already holds it, and a missing/failing seam must never
 * break the send path it observes.
 */
function appendInjectionEntry(injection: Injection): void {
  try {
    getInjectionEntryAppender()?.appendEntry(INJECTION_ENTRY_TYPE, injection);
  } catch (e) {
    log.debug(`[injection-tracker] durable injection entry append failed: ${e}`);
  }
}

/**
 * Rebuild the injection list from the session branch entries.
 *
 * Branch-sensitive: only entries on the ACTIVE branch count, so a checkout or
 * a resume sees exactly the injections that branch contains. Abandoned
 * branches (entries off the current leaf path) are alternative histories and
 * are never replayed. Malformed payloads are skipped rather than trusted; the
 * per-bucket cap is applied after the scan, dropping the oldest.
 */
export function readInjectionsFromBranch(entries: readonly unknown[]): Injection[] {
  const injections: Injection[] = [];
  for (const raw of entries) {
    const entry = raw as { type?: string; customType?: string; data?: unknown } | null;
    if (entry?.type !== "custom" || entry.customType !== INJECTION_ENTRY_TYPE) continue;
    const data = entry.data as Partial<Injection> | null | undefined;
    if (!data || typeof data !== "object") continue;
    if (typeof data.source !== "string" || typeof data.content !== "string") continue;
    injections.push({
      id: typeof data.id === "string" ? data.id : nextId("inj"),
      type: (typeof data.type === "string" ? data.type : "other") as Injection["type"],
      source: data.source,
      content: data.content,
      timestamp: typeof data.timestamp === "number" ? data.timestamp : 0,
      display: data.display !== false,
      steer: data.steer === true,
      turn: typeof data.turn === "number" ? data.turn : 0,
    });
  }
  return injections.length > MAX_INJECTIONS ? injections.slice(-MAX_INJECTIONS) : injections;
}

/**
 * Read the active session key from a ctx (session file preferred, id as
 * fallback). Returns undefined when the manager is absent or stale.
 */
export function readSessionKey(ctx: unknown): string | undefined {
  try {
    const sm = (
      ctx as
        | {
            sessionManager?: { getSessionFile?: () => string | null; getSessionId?: () => string };
          }
        | null
        | undefined
    )?.sessionManager;
    if (sm) return sm.getSessionFile?.() ?? sm.getSessionId?.();
  } catch {
    // sessionManager getter may throw on stale ctx
  }
  return undefined;
}

/**
 * Replace the active session's bucket with the branch reconstruction.
 * Replacement, not merge: the branch is the source of truth, and an in-memory
 * entry that is not on the branch is an abandoned history. A stale ctx keeps
 * the in-memory bucket instead of emptying it.
 */
export function reconstructInjectionBucket(ctx: unknown): void {
  let branch: readonly unknown[];
  try {
    const sm = (ctx as { sessionManager?: { getBranch?: () => unknown[] } } | null | undefined)
      ?.sessionManager;
    branch = typeof sm?.getBranch === "function" ? (sm.getBranch() ?? []) : [];
  } catch {
    return;
  }
  if (!Array.isArray(branch)) return;
  replaceActiveBucketInjections(readInjectionsFromBranch(branch));
}

function createInjection(
  type: Injection["type"],
  source: string,
  content: string,
  display: boolean,
  steer: boolean,
  turn: number,
  contentLimit: number | undefined,
): Injection {
  return {
    id: nextId("inj"),
    type,
    source,
    content: contentLimit === undefined ? content : content.slice(0, contentLimit),
    timestamp: Date.now(),
    display,
    steer,
    turn,
  };
}

/**
 * Extract plain text from message content array for tracking.
 */
export function extractText(content: unknown[]): string {
  if (!Array.isArray(content)) return String(content ?? "").slice(0, 200);
  return content
    .filter((c): c is { type: string; text?: string } => typeof c === "object" && c !== null)
    .map((c) => c.text ?? "")
    .join(" ")
    .slice(0, 200);
}
