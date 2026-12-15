/**
 * Injection Tracker - tracks all messages sent via pi.sendMessage/sendUserMessage.
 *
 * Purpose: Make the model's context visible. When extensions inject messages
 * (enforcement whispers, memory nudges, retry prompts, etc.), users should be
 * able to see what the model sees.
 *
 * State is keyed by optional sessionId to prevent cross-session leakage.
 * Defaults to a "default" bucket when no sessionId is provided.
 *
 * The in-memory bucket is a fast path, not the source of truth: every tracked
 * injection also appends a durable session entry (`INJECTION_ENTRY_TYPE`) and
 * `session_start` / `session_tree` rebuild the active bucket from
 * `ctx.sessionManager.getBranch()`. Branch-sensitive state must follow the
 * branch (checkout, resume), and abandoned branches are alternative histories
 * that are never replayed.
 *
 * Usage:
 *   import { trackInjection, getInjections, clearInjections } from "./injection-tracker.js";
 *   trackInjection({ type: "enforcement", source: "enforcement/whisper", content: "..." });
 *
 * This file is the entry point: it re-exports the public surface and registers
 * the session lifecycle handlers. Logic is decomposed into sibling modules:
 *   - injection-tracker-state.ts   module-level state (buckets, reprime,
 *                                  advisories, re-entry depth, write seam)
 *   - injection-tracker-track.ts   tracking, durable entries, branch rebuild
 *   - injection-tracker-send.ts    sendTrackedMessage funnel
 */

import { MESSAGE_END, MESSAGE_START, SESSION_SHUTDOWN } from "../core/event-names.js";
import { BRAID_ID } from "../constants/injection-details.js";
import { registerSessionStartHandler, SessionPhase } from "../state/session-start-queue.js";
import {
  clearReprimeForSession,
  clearUnresolvedAdvisories,
  deleteInjectionBucket,
  getActiveSessionId,
  resolveUnresolvedAdvisory,
  setActiveSessionId,
  setInjectionEntryAppender,
} from "./injection-tracker-state.js";
import { readSessionKey, reconstructInjectionBucket } from "./injection-tracker-track.js";

export type { Injection, InjectionEntryAppender } from "./injection-tracker-state.js";
export {
  INJECTION_ENTRY_TYPE,
  MAX_INJECTIONS,
  REPRIME_COOLDOWN_MS,
  UNRESOLVED_ADVISORY_TTL_MS,
  _setAdvisoryClockForTests,
  _setReprimeClockForTests,
  clearAllBuckets,
  clearInjections,
  clearUnresolvedAdvisories,
  getInjections,
  hasUnresolvedAdvisory,
  registerUnresolvedAdvisory,
  reprimeBodyKey,
  resolveUnresolvedAdvisory,
  setActiveSessionId,
} from "./injection-tracker-state.js";
export {
  extractText,
  readInjectionsFromBranch,
  reconstructInjectionBucket,
  trackInjection,
} from "./injection-tracker-track.js";
export { sendTrackedMessage } from "./injection-tracker-send.js";

/**
 * Register session lifecycle handlers for injection tracking.
 * Call from an extension that has access to pi events.
 * Automatically scopes injections to the current session.
 *
 * Durable path: the extension API's `appendEntry` is captured as the write
 * seam for branch entries, and `session_start` / `session_tree` rebuild the
 * active bucket from `getBranch()`. The rebuild is registered in the
 * Background phase on purpose: context-lifecycle clears the tracker in its
 * MemoryState session_start handler, so a rebuild registered there would be
 * wiped before it was ever read. Background runs last by construction.
 */
export function registerInjectionTracker(pi: {
  on: (event: string, handler: (...args: any[]) => any) => void;
  appendEntry?: <T = unknown>(customType: string, data?: T) => void;
}): void {
  // Capture the durable write path. The arrow defers dispatch to call time so
  // the runtime's own appendEntry (initialized only after the session starts)
  // is resolved on each write; an API without the seam degrades to in-memory.
  setInjectionEntryAppender(
    typeof pi.appendEntry === "function"
      ? { appendEntry: (customType, data) => pi.appendEntry!(customType, data) }
      : undefined,
  );

  // The local type widens ExtensionAPI's overloaded on() so we can
  // pass any event name + handler without TypeScript asking which
  // overload applies. The caller must provide a real ExtensionAPI.
  const onAny = pi.on as (event: string, handler: (...args: any[]) => any) => void;

  onAny("session_start", (_event: unknown, ctx: unknown) => {
    setActiveSessionId(readSessionKey(ctx));
  });

  // pi-native tree navigation (`/tree`, ctx.navigateTree) emits session_tree;
  // realign the bucket with the new branch immediately instead of waiting for
  // the next session_start. (A branch change committed directly through
  // sessionManager.branchWithSummary emits nothing; that path realigns at the
  // next session_start, which the durable entries make correct.)
  onAny("session_tree", (_event: unknown, ctx: unknown) => {
    const sessionId = readSessionKey(ctx);
    if (sessionId) setActiveSessionId(sessionId);
    reconstructInjectionBucket(ctx);
  });

  // Advisory retirement: pi emits `message_start` + `message_end` when a
  // custom message is appended (both for the immediate append and for a
  // parked flush; a steered message emits them when the running loop consumes
  // it). The event's message carries the `details` object this module tagged
  // with `BRAID_ID`, so the id in the event is the whole correlation. Both
  // events are handled: one fires on append, and pairing them means a future
  // pi change to either emission point still retires the entry.
  const retireAdvisoryFromEvent = (event: unknown) => {
    const message = (event as { message?: { details?: unknown } } | null | undefined)?.message;
    const details = message?.details as Record<string, unknown> | undefined;
    const id = details?.[BRAID_ID];
    if (typeof id === "string") resolveUnresolvedAdvisory(id);
  };
  onAny(MESSAGE_START, retireAdvisoryFromEvent);
  onAny(MESSAGE_END, retireAdvisoryFromEvent);

  // Branch reconstruction at the session boundary. Background phase: after
  // every MemoryState handler (including context-lifecycle's clearInjections)
  // has run. Synchronous body on purpose: the rebuild must be in place before
  // the first agent turn tracks an injection.
  registerSessionStartHandler(
    pi,
    SessionPhase.Background,
    async (_event: unknown, ctx: unknown) => {
      const sessionId = readSessionKey(ctx);
      if (sessionId) setActiveSessionId(sessionId);
      reconstructInjectionBucket(ctx);
    },
    "injection-tracker-branch-rebuild",
  );

  pi.on(SESSION_SHUTDOWN, (_event, ctx) => {
    // Clear per-session reprime state so a body can fire fresh in the next
    // session (no cross-session cooldown bleed).
    const sessionId = readSessionKey(ctx);
    const activeSessionId = getActiveSessionId();
    if (sessionId) clearReprimeForSession(sessionId);
    if (activeSessionId) clearReprimeForSession(activeSessionId);
    // Delete the ended session's injection bucket so per-session state does
    // not accumulate for the process lifetime. The durable entries stay in
    // the session file, so the next session_start reconstructs them.
    if (sessionId) deleteInjectionBucket(sessionId);
    if (activeSessionId) deleteInjectionBucket(activeSessionId);
    // In-flight advisories belong to the session that emitted them; the next
    // session must not inherit an unresolved flag (its own notices would be
    // silently suppressed until the TTL).
    clearUnresolvedAdvisories();
    setActiveSessionId(undefined);
  });
}
