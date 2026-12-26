/**
 * Timer programmatic API - the session-scoped schedule/cancel/list/restore
 * functions callers use. Each call goes through the shared TimerManager and
 * keeps the disk store and the wake-retry queue in step with the manager: a
 * schedule persists the timer, a cancel removes it from disk and retires its
 * wake fire, a session clear retires every wake fire of that session.
 */

import { getSessionIdSafe } from "../../../lib/state/extension-state.js";
import type { ScheduledTimer } from "../../../lib/events/timer-types.js";
import { timerManager, type FireTimePredicate } from "./timer-manager.js";
import { wakeRetryQueue } from "./wake-retry.js";
import { persistTimerToDisk, removeTimerFromDisk, removeTimersFromDisk } from "./timer-store.js";

/**
 * Defensive sessionId extraction. Returns "anonymous" if the ctx is missing
 * or sessionManager is unavailable - those timers will be cancelled together
 * in the "anonymous" bucket. Prefer passing a real sessionId.
 *
 * Delegates to the canonical `getSessionIdSafe` helper in
 * `lib/state/extension-state.ts` — one implementation of the typed
 * extraction, not per-caller `as` casts.
 */
export function getSessionId(ctx: unknown): string {
  return getSessionIdSafe(ctx as Parameters<typeof getSessionIdSafe>[0]) ?? "anonymous";
}

/**
 * Programmatic timer API - schedule a timer for a specific session.
 * Returns the timer ID. Timer fires and delivers a CustomMessage
 * (whisper-style) that wakes the agent when wake: true.
 *
 * @param wake if true (default), the fire delivers a CustomMessage
 *   (pi.sendMessage with customType "timer-fire" and triggerTurn: true).
 *   This shows as a whisper in the TUI, not a filled-in input box, and
 *   wakes the agent immediately (subject to the busy guard which defers
 *   mid-tool-execution to TOOL_EXECUTION_END). This is the right path
 *   for automatic timers (post-compaction auto-resume, agent-scheduled
 *   reminders): no human is typing, and the input box should not be
 *   filled with "[TIMER FIRED]". Pass wake: false for silent reminders
 *   (visible in TUI but no forced turn) - used by background heartbeats.
 * @param shouldFire optional fire-time predicate. Consulted when the fire
 *   would become a whisper, and again on every redelivery; `false` withholds
 *   the delivery while the fire itself still completes (the timer is removed,
 *   the fire is logged, nothing is retried). A throw is treated as `true` and
 *   logged. Timers armed without it behave exactly as before; a timer
 *   recovered after a restart has no predicate and fires as before.
 */
export function scheduleTimer(
  sessionId: string,
  delayMs: number,
  reason: string,
  tag?: string,
  wake: boolean = true,
  intervalMs?: number,
  count?: number,
  shouldFire?: FireTimePredicate,
): string {
  const id = timerManager.setTimer(
    sessionId,
    delayMs,
    reason,
    tag,
    wake,
    intervalMs,
    count,
    undefined,
    shouldFire,
  );
  persistTimerToDisk({
    id,
    sessionId,
    firesAt: Date.now() + delayMs,
    reason: reason ?? "Timer",
    tag,
    createdAt: Date.now(),
    wake,
    ...(intervalMs ? { intervalMs } : {}),
    ...(count !== undefined ? { count } : {}),
    ...(intervalMs ? { fires: 0 } : {}),
  });
  return id;
}

/** Cancel a timer by ID in a specific session.
 *
 *  Cancel retires the fire: the timer's outstanding wake, armed retry
 *  ladder, and parked recovered fires are withdrawn with it, so no further
 *  redeliveries fire for a timer the owner cancelled. Retires even when the
 *  manager lookup misses — a fired one-shot leaves the manager at expiry
 *  (delete-on-detection) but its wake ladder may still be armed; the cancel
 *  must reach it. Returns the manager-cancel result (true only if a live
 *  timer was removed). */
export function cancelTimer(sessionId: string, id: string): boolean {
  const cancelled = timerManager.cancelTimer(sessionId, id);
  if (cancelled) removeTimerFromDisk(id);
  wakeRetryQueue.retireTimer(id);
  return cancelled;
}

/**
 * Restore a persisted timer into memory without writing to disk
 * (the disk entry already exists). Used by process-restart recovery
 * to re-arm unexpired timers so the poller fires them on schedule.
 * Returns the new in-memory timer id.
 */
export function restoreTimer(
  sessionId: string,
  delayMs: number,
  reason: string,
  tag: string | undefined,
  wake: boolean,
  intervalMs?: number,
  count?: number,
  firedCount?: number,
): string {
  return timerManager.setTimer(
    sessionId,
    delayMs,
    reason,
    tag,
    wake,
    intervalMs,
    count,
    firedCount,
  );
}

/** List all active timers for a session. Sorted by firesAt. */
export function listTimers(sessionId: string): ScheduledTimer[] {
  return timerManager.listTimers(sessionId);
}

/**
 * Cancel all active timers for a session matching a tag.
 * Used by compaction paths to invalidate stale resume timers from a
 * previous compaction cycle. CRITICAL: only cancels the given session's
 * timers - does NOT touch other sessions running in the same process.
 * Returns the number of timers cancelled.
 *
 * Cancel retires the fire: every matching timer's wake state (outstanding
 * wake, armed ladder, parked recovered fires) is withdrawn via the queue's
 * own records — which also reaches fired one-shots whose live timer is
 * already gone from the manager map but whose wake ladder is still armed.
 */
export function cancelTimersByTag(sessionId: string, tag: string): number {
  wakeRetryQueue.retireTimersWhere((t) => t.sessionId === sessionId && t.tag === tag);
  // The persisted records go with the same decision: the store is the restart
  // surface, and a line the cancel left behind re-arms the cadence it stopped.
  const doomed = timerManager
    .listTimers(sessionId)
    .filter((t) => t.tag === tag)
    .map((t) => t.id);
  const cancelled = timerManager.cancelTimersByTag(sessionId, tag);
  if (doomed.length > 0) removeTimersFromDisk(doomed);
  return cancelled;
}

/** Clear all timers for a session. Used on explicit teardown to free memory and
 *  drop the session's persisted records with it: a cleared timer that kept its
 *  line would be recovered by the next session that resumes this id. The
 *  session_shutdown handler clears the in-memory map only (a timer outlives a
 *  restart on purpose), so the store keeps that path's timers for recovery.
 *  Also retires the session's wake fires: a shut-down session's timers can
 *  never fire again, and their armed ladders must not outlive the session
 *  (a lingering retry would otherwise redeliver into whatever session is
 *  live in this process next). */
export function clearSessionTimers(sessionId: string): number {
  wakeRetryQueue.retireTimersWhere((t) => t.sessionId === sessionId);
  const doomed = timerManager.listTimers(sessionId).map((t) => t.id);
  const cleared = timerManager.clearSession(sessionId);
  if (doomed.length > 0) removeTimersFromDisk(doomed);
  return cleared;
}
