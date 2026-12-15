// Durable owner-input seat: owner text captured during compaction or into a
// run gets a durable copy at receipt, is parked in the session when a cycle
// lands or settles, and is confirmed delivered by the session's message events.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SessionManager } from "../../../../lib/state/session-manager.js";
import { appendFileSync } from "node:fs";
import { getFullSessionManager } from "../../../../lib/state/extension-state.js";
import { trackInjection } from "../../../../lib/utils/injection-tracker.js";
import { log } from "./shared.js";
import {
  getInterceptState,
  createSkipDuplicateWrapper,
  MAX_DELIVERED_OWNER_INPUTS,
  OWNER_INPUT_SEAT_SOURCE,
} from "./compaction-intercept.js";
import type { PendingOwnerInput } from "./compaction-intercept.js";

interface FullSessionManager extends SessionManager {
  appendMessage(msg: unknown): string;
  getSessionId(): string;
  /** Flush tracking for compaction dedup */
  flushed?: boolean;
  /** File entries from session for diagnostics */
  fileEntries?: unknown[];
}

/**
 * Force-persist the session to disk.
 * This is needed because sessionManager._persist() has a no-assistant guard that
 * returns early without writing if there's no assistant message yet.
 * When we pre-append a user message during compaction (before any assistant response),
 * _persist() silently ignores it, causing the message to be lost on session reload.
 *
 * This function manually writes all pending entries to disk, bypassing the guard.
 */
function forcePersistSession(sm: any): void {
  try {
    if (!sm?.sessionFile || !sm?.persist) return;
    const flushed = (sm as FullSessionManager).flushed;
    const fileEntries = (sm as FullSessionManager).fileEntries;
    // The force-write reaches pi-core's private buffer by design (its own
    // _persist() guards on a landed user/assistant message). A rename of
    // either private field would otherwise silently turn this loss-prevention
    // write into a no-op, or re-append entries that were already persisted.
    // Verify the private shape before writing.
    if (typeof flushed !== "boolean" || !Array.isArray(fileEntries)) {
      log.warn(
        "[context-manager] Force-persist skipped: sessionManager private layout changed " +
          "(expected flushed:boolean, fileEntries:array)",
      );
      return;
    }
    if (!flushed && fileEntries.length > 0) {
      // Write all entries to establish the session file with all content
      for (const entry of fileEntries) {
        appendFileSync(sm.sessionFile, `${JSON.stringify(entry)}\n`);
      }
      (sm as FullSessionManager).flushed = true;
      log.debug(
        `[context-manager] Force-persisted ${fileEntries.length} entries to ${sm.sessionFile}`,
      );
    }
  } catch (e) {
    log.error("[context-manager] Force-persist failed:", e);
  }
}

// Durable owner-input seat.
// The intercept state above is an in-memory seat, and a failed compaction
// wipes it (clearInterceptState) while the text exists nowhere else: the
// TUI's compaction queue lives in the TUI process, non-TUI callers have none,
// and a steer parked in pi's in-memory steering queue is invisible to the
// session tree. Owner text therefore gets a durable copy at receipt, written
// through the same store every tracked injection uses (`braid_injection`
// session entries; injection-tracker owns that write path), and delivery is
// confirmed by the session's own message events.
//
// The seat is a COPY, never a second queue: text pi still holds in its own
// queue is not re-delivered (a settled run's unconsumed steer is drained by
// the next run's start), and a text confirmed delivered is never delivered
// again.

/**
 * Whether two owner texts are the same message edited in place: a queued
 * steer the owner dequeued to fix a typo and resubmitted. pi clears its queue
 * on dequeue without an event, so the earlier seat can never be confirmed by
 * a message_end; the later seat or the delivered message supersedes it by
 * this test. Whitespace is folded first; the edit budget is 5% of the longer
 * text, at least 2 characters, so "yes" and "yes!" count but "yes" and "no"
 * do not. Texts over 4000 characters are not compared (bounded instrument).
 */
export function ownerTextSupersedes(earlier: string, later: string): boolean {
  const a = earlier.replace(/\s+/g, " ").trim();
  const b = later.replace(/\s+/g, " ").trim();
  if (!a || !b) return false;
  if (a === b) return true;
  const longest = Math.max(a.length, b.length);
  if (longest > 4000) return false;
  const limit = Math.min(200, Math.max(2, Math.floor(longest * 0.05)));
  if (Math.abs(a.length - b.length) > limit) return false;
  return editDistanceWithin(a, b, limit);
}

/** Banded Levenshtein: true when the edit distance is at most `limit`. */
function editDistanceWithin(a: string, b: string, limit: number): boolean {
  const n = a.length;
  const m = b.length;
  let prev = new Array<number>(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    const cur = new Array<number>(m + 1).fill(limit + 1);
    cur[0] = i;
    const from = Math.max(1, i - limit);
    const to = Math.min(m, i + limit);
    let rowMin = cur[0];
    for (let j = from; j <= to; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > limit) return false;
    prev = cur;
  }
  return prev[m] <= limit;
}

/**
 * Drop pending seats whose text is the same message as `text` edited in
 * place, remembering them so a replay cannot re-seat them. Returns true when
 * a seat was dropped.
 */
export function supersedeNearOwnerInputs(ctx: ExtensionContext, text: string): boolean {
  const st = getInterceptState(ctx);
  let dropped = false;
  for (let i = st.pendingOwnerInputs.length - 1; i >= 0; i--) {
    const item = st.pendingOwnerInputs[i];
    if (item.text !== text && ownerTextSupersedes(item.text, text)) {
      st.pendingOwnerInputs.splice(i, 1);
      st.deliveredOwnerInputs.push(item.text);
      dropped = true;
    }
  }
  while (st.deliveredOwnerInputs.length > MAX_DELIVERED_OWNER_INPUTS) {
    st.deliveredOwnerInputs.shift();
  }
  return dropped;
}

/** Record owner text in the durable seat, once per undelivered text. */
export function seatOwnerInput(
  ctx: ExtensionContext,
  text: string,
  kind: PendingOwnerInput["kind"],
): void {
  try {
    const st = getInterceptState(ctx);
    if (st.deliveredOwnerInputs.includes(text)) return;
    if (st.pendingOwnerInputs.some((item) => item.text === text)) return;
    // A queued steer the owner dequeued and resubmitted as an edited text
    // leaves the earlier seat undeliverable (pi cleared its queue silently);
    // the edited text supersedes it.
    supersedeNearOwnerInputs(ctx, text);
    st.pendingOwnerInputs.push({ text, kind, seatedAt: Date.now() });
    trackInjection({
      type: "context",
      source: OWNER_INPUT_SEAT_SOURCE,
      content: text,
      display: true,
      steer: kind === "steer",
      fullContent: true,
    });
  } catch (e) {
    log.warn("[context-manager] owner-input seat write failed:", e);
  }
}

/**
 * Confirm delivery and drop the pending seat. `remember` also suppresses
 * re-seating a replay of this text: a park is followed by the TUI flush
 * replay, which is a second receipt of text already in the session.
 */
export function markOwnerInputDelivered(
  ctx: ExtensionContext,
  text: string,
  remember = false,
): void {
  const st = getInterceptState(ctx);
  const index = st.pendingOwnerInputs.findIndex((item) => item.text === text);
  if (index >= 0) st.pendingOwnerInputs.splice(index, 1);
  if (index < 0 && !remember) return;
  st.deliveredOwnerInputs.push(text);
  while (st.deliveredOwnerInputs.length > MAX_DELIVERED_OWNER_INPUTS) {
    st.deliveredOwnerInputs.shift();
  }
}

/**
 * Write one owner text into the session as a user message and force-persist
 * it - the delivery the successful compaction path pre-appends, reused by the
 * failure and settle paths. Returns false when no session manager is
 * reachable; the durable seat still holds the text.
 */
export function parkOwnerTextInSession(ctx: ExtensionContext, text: string): boolean {
  const sm = getFullSessionManager(ctx);
  if (!sm || typeof sm.appendMessage !== "function") return false;
  try {
    const st = getInterceptState(ctx);
    const messageObj = {
      role: "user" as const,
      content: [{ type: "text" as const, text }],
      timestamp: Date.now(),
    };
    // Append through the original when the intercept wrapper is already
    // installed for THIS session manager, so the wrapper's duplicate skip
    // cannot swallow this write. A replaced manager (session reload) must
    // never receive the write through the stale binding.
    const reuseWrapper = Boolean(
      st.interceptActive && st.origAppendMessage && st.interceptedSmRef === sm,
    );
    const append =
      reuseWrapper && st.origAppendMessage ? st.origAppendMessage : sm.appendMessage.bind(sm);
    st.preAppendedEntryId = append(messageObj);
    if (!reuseWrapper) {
      // Fresh intercept window: wrap appendMessage so the flush replay of this
      // text is skipped instead of creating a duplicate entry.
      st.origAppendMessage = sm.appendMessage.bind(sm);
      sm.appendMessage = createSkipDuplicateWrapper(sm, ctx, st.origAppendMessage);
      st.interceptedSmRef = sm;
      st.interceptActive = true;
    }
    forcePersistSession(sm);
    markOwnerInputDelivered(ctx, text, true);
    log.info(
      `[context-manager] Owner input parked in the session (entry: ${st.preAppendedEntryId})`,
    );
    return true;
  } catch (e) {
    log.error("[context-manager] Failed to park owner input in the session:", e);
    return false;
  }
}

/**
 * Re-deliver owner inputs still pending at a lifecycle boundary.
 *
 * - "failure": the compaction cycle landed no entry. Deliver now only when the
 *   session is idle; a live run must not receive a raw session write mid-run
 *   (message order), so the text waits for the settle boundary.
 * - "settle": the run has settled. Texts pi still holds in its own queue are
 *   skipped - the next run's start drains them (the agent loop polls the
 *   steering queue at run start), and delivering here would duplicate that.
 * - "shutdown": last chance to persist; deliver everything still pending.
 */
export function flushPendingOwnerInputs(
  ctx: ExtensionContext,
  phase: "failure" | "settle" | "shutdown",
): void {
  let pending: PendingOwnerInput[];
  try {
    pending = [...getInterceptState(ctx).pendingOwnerInputs];
  } catch {
    return;
  }
  if (pending.length === 0) return;
  if (phase === "failure" && !readIdle(ctx)) return;
  if (phase === "settle" && readHasPendingMessages(ctx)) return;
  for (const item of pending) {
    parkOwnerTextInSession(ctx, item.text);
  }
}

/** Live idle read, fail-open to delivery (a missed delivery loses owner text). */
function readIdle(ctx: ExtensionContext): boolean {
  try {
    return typeof ctx.isIdle === "function" ? ctx.isIdle() : true;
  } catch {
    return true;
  }
}

/**
 * Live queued-messages read. Fail-closed: an unreadable queue must not make
 * the settle flush re-deliver text pi may still be holding.
 */
function readHasPendingMessages(ctx: ExtensionContext): boolean {
  try {
    return typeof ctx.hasPendingMessages === "function" ? ctx.hasPendingMessages() : false;
  } catch {
    return false;
  }
}

/**
 * Drop the seat bookkeeping. For shutdown (after the flush above) and for
 * fixtures; the durable entries stay in the session either way.
 */
export function clearOwnerInputSeats(ctx: ExtensionContext): void {
  const st = getInterceptState(ctx);
  st.pendingOwnerInputs.length = 0;
  st.deliveredOwnerInputs.length = 0;
}
