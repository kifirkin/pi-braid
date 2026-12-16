/**
 * Watchdog session state — the per-session registries and their accessors.
 *
 * Owns the extension's module-level mutable state: the passive session
 * observer map and the live engine registry. Readers and writers go through
 * the exported functions, so both maps live in exactly this module.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  safeSessionManagerTyped,
  getExtensionState,
  hasExtensionState,
} from "../../../lib/state/extension-state.js";
import { type WatchdogWakeDeliveryFeed } from "../../../lib/state/global-state.js";
import { type WatchdogEngine } from "./engine.js";

/** Extension-state bucket key for the per-session watchdog engine. */
export const WATCHDOG_ENGINE_KEY = "watchdog-engine";

export interface SessionState {
  startTime: number;
  lastProgressTime: number;
  messageCount: number;
  isStreaming: boolean;
}

export interface WatchdogSessionState {
  engine: WatchdogEngine | null;
  restoreKeyRing: () => void;
  /** The wake-delivery feed this session published (identity-checked at
   *  shutdown so a newer session's feed is never unpublished). */
  publishedFeed: WatchdogWakeDeliveryFeed | null;
}

const sessions = new Map<string, SessionState>();

/**
 * Live per-session engine states, keyed by session path. The ctx-scoped
 * bucket is not a reliable shutdown handle: polyfill's `session_shutdown`
 * cleanup deletes all session state before later handlers run, so a handler
 * that re-derives the engine from the bucket finds nothing. Capturing the
 * state at creation keeps stop() reachable regardless of handler order.
 */
const liveWatchdogSessions = new Map<string, WatchdogSessionState>();

/** Session path fallback (same convention as the passive monitor). */
export function sessionPathOf(ctx: ExtensionContext): string {
  const sm = safeSessionManagerTyped(ctx);
  return sm?.getSessionFile?.() ?? ctx.cwd ?? "unknown";
}

/** Resolve the per-session watchdog engine if a session set one up. */
export function engineFor(ctx: ExtensionContext): WatchdogEngine | null {
  if (!hasExtensionState(ctx, WATCHDOG_ENGINE_KEY)) return null;
  const st = getExtensionState<WatchdogSessionState>(ctx, WATCHDOG_ENGINE_KEY, () => ({
    engine: null,
    restoreKeyRing: () => {},
    publishedFeed: null,
  }));
  return st.engine;
}

/** Register a session in the passive observer map, capped at 8 entries. */
export function noteSessionStart(path: string): void {
  // The sessions map was never pruned — one small entry per
  // session path for the process lifetime. Cap at 8 (evict-oldest); only
  // the active session's entry is read on hot paths.
  if (sessions.size >= 8 && !sessions.has(path)) {
    const oldestPath = sessions.keys().next();
    if (!oldestPath.done) sessions.delete(oldestPath.value);
  }
  sessions.set(path, {
    startTime: Date.now(),
    lastProgressTime: Date.now(),
    messageCount: 0,
    isStreaming: false,
  });
}

/** A completed turn feeds the passive observer. */
export function noteMessageProgress(path: string): void {
  const sessionState = sessions.get(path);
  if (sessionState) {
    sessionState.lastProgressTime = Date.now();
    sessionState.messageCount++;
  }
}

/** A tool call feeds the passive observer. */
export function noteToolCallProgress(path: string): void {
  const sessionState = sessions.get(path);
  if (sessionState) {
    // A tool call is progress even without a completed turn — the stall
    // check keys on last tool-call, not wall clock.
    sessionState.lastProgressTime = Date.now();
    sessionState.isStreaming = true;
  }
}

/** Mark the tracked session as streaming on turn start. */
export function noteAgentStart(path: string): void {
  const sessionState = sessions.get(path);
  if (sessionState) sessionState.isStreaming = true;
}

/** Mark the tracked session as idle on turn end. */
export function noteAgentEnd(path: string): void {
  const sessionState = sessions.get(path);
  if (sessionState) {
    sessionState.isStreaming = false;
    sessionState.lastProgressTime = Date.now();
  }
}

/** Read-only view of one tracked session (status command). */
export function getTrackedSession(path: string): Readonly<SessionState> | undefined {
  return sessions.get(path);
}

/** Record the live engine state for a session path. */
export function rememberLiveWatchdogSession(path: string, st: WatchdogSessionState): void {
  liveWatchdogSessions.set(path, st);
}

/** Remove and return the live engine state for a session path. */
export function takeLiveWatchdogSession(path: string): WatchdogSessionState | undefined {
  const live = liveWatchdogSessions.get(path);
  if (live) liveWatchdogSessions.delete(path);
  return live;
}
