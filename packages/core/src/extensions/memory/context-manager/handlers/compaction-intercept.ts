// Session-scoped compaction intercept: the queued-owner-message capture, the
// pre-append window, the appendMessage duplicate-skipping wrapper, and the
// manual-compaction hold. All fields live in one per-session state object.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getExtensionState, getFullSessionManager } from "../../../../lib/state/extension-state.js";
import { log, setCompactionActive } from "./shared.js";

// Pre-append queued message handling.
// When a user sends a message during compaction, it is queued in the TUI's
// compactionQueuedMessages (not in sessionManager yet).
//
// On compaction_end, the TUI calls rebuildChatFromMessages() BEFORE
// flushCompactionQueue delivers the user's message. This means the user's
// message is NOT in the rebuilt chat snapshot.
//
// Fix:
//  1. input event -> capture user's message text (TUI queues it after)
//  2. session_compact -> pre-append to sessionManager + intercept appendMessage
//  3. compaction_end -> rebuildChatFromMessages() sees user's message in session [ok]
//  4. flushCompactionQueue -> session.prompt() -> appendMessage intercept SKIPS duplicate
//  5. Auto (threshold/overflow): agent turn fires [ok] - the flush replay is
//     the resume. Manual: the replay is swallowed by the input-hook hold
//     (one-shot, armed here on reason=manual) - a manual compaction is a full
//     stop; the parked message waits for the operator's next input or a wake.
//
// The intercept works by wrapping sessionManager.appendMessage to detect when
// flushCompactionQueue's session.prompt() fires (it calls appendMessage via the
// message_end handler). We skip the duplicate by returning the pre-appended
// entry ID instead of creating a new one.

// Session-scoped compaction intercept state.
// The fields below are all part of the same lifecycle: capture a user
// message during compaction, pre-append it, intercept the duplicate, then
// restore; plus the manual-compaction hold (arm/swallow/disarm). One
// per-session state object — separate module-level `let` variables would
// leak across sessions in multi-session pi-core deployments.

export interface CompactionInterceptState {
  /** Text of the user's message queued during compaction. */
  queuedDuringCompaction: string | undefined;
  /** Entry ID of the message pre-appended to sessionManager. */
  preAppendedEntryId: string | undefined;
  /** Original sessionManager.appendMessage - restored after intercept window. */
  origAppendMessage: ((msg: any) => string) | undefined;
  /** Whether the intercept is currently active. */
  interceptActive: boolean;
  /** SessionManager reference at time of intercept setup. */
  interceptedSmRef: any;
  /**
   * Manual-compaction hold, armed by session_compact when a manual compaction
   * succeeded with a parked message. One-shot: the first post-compaction input
   * event spends it (swallowing the TUI flush's replay of the held text, or
   * disarming for any other input). A manual compaction is a full stop: its
   * parked message must not start a turn via the flush replay.
   */
  holdQueuedPrompt: boolean;
  /** Text snapshot held by the armed hold (isolated from later captures). */
  heldQueuedText: string | undefined;
  /**
   * Owner inputs seated durably at receipt and not yet confirmed delivered.
   * Unlike the fields above, this list is NOT part of the intercept window:
   * it survives clearInterceptState so a failure cannot wipe the only
   * in-memory pointer to text the durable seat still holds.
   */
  pendingOwnerInputs: PendingOwnerInput[];
  /**
   * Recently delivered owner texts (bounded ring). A replay of a text this
   * extension already parked (the TUI flush replay after an auto compaction)
   * must not be re-seated as if it were a fresh receipt.
   */
  deliveredOwnerInputs: string[];
}

export interface PendingOwnerInput {
  text: string;
  /** Which queue the text entered: the compaction capture, or a steer into a run. */
  kind: "compaction" | "steer";
  seatedAt: number;
}

/**
 * Source stamped on the durable seat record. A reader that has to recover
 * owner input after a crash looks for this value in the branch's
 * `braid_injection` entries.
 */
export const OWNER_INPUT_SEAT_SOURCE = "context-manager/owner-input-seat";

/** Bounded ring so a long session's delivery confirmations stay small. */
export const MAX_DELIVERED_OWNER_INPUTS = 32;

const EMPTY_INTERCEPT_STATE: CompactionInterceptState = {
  queuedDuringCompaction: undefined,
  preAppendedEntryId: undefined,
  origAppendMessage: undefined,
  interceptActive: false,
  interceptedSmRef: undefined,
  holdQueuedPrompt: false,
  heldQueuedText: undefined,
  pendingOwnerInputs: [],
  deliveredOwnerInputs: [],
};

export function getInterceptState(ctx: ExtensionContext): CompactionInterceptState {
  return getExtensionState(ctx, "context-manager/compaction-intercept", () => ({
    ...EMPTY_INTERCEPT_STATE,
    // Fresh arrays: the spread above copies the const's references, and a
    // push into a shared array would leak one session's seats into the next.
    pendingOwnerInputs: [],
    deliveredOwnerInputs: [],
  }));
}

/**
 * Create a wrapper for sessionManager.appendMessage that skips the duplicate
 * when flushCompactionQueue's session.prompt() fires after our pre-append.
 *
 * SAFETY: Captures the original appendMessage in the closure at creation time.
 * This prevents self-recursion (max call stack) if intercept state is cleared
 * while the wrapper is still in place — the fallback still delegates to the
 * original function rather than calling sessionManager.appendMessage (which
 * IS the wrapper itself).
 *
 * Returns the pre-appended entry ID to avoid creating a duplicate entry.
 */
export function createSkipDuplicateWrapper(
  sessionManager: any,
  ctx: ExtensionContext,
  originalAppendMessage: (msg: any) => string,
): (msg: any) => string {
  return (msg: any) => {
    const st = getInterceptState(ctx);

    // Safety: if intercept was deactivated (e.g., the outcome stage closing a
    // cycle with no queued messages), pass through to the original without any
    // duplicate detection.
    if (!st.interceptActive) {
      return originalAppendMessage.call(sessionManager, msg);
    }

    // Only messages with content[] can be the duplicate user message.
    // BashExecutionMessage has NO `content` field - must pass through.
    const content = msg?.content;
    if (Array.isArray(content)) {
      const text = content[0]?.text;
      if (typeof text === "string" && text === st.queuedDuringCompaction) {
        // Skip - this is the duplicate from session.prompt()'s message_end handler.
        // The original from session_compact is already in sessionManager.
        // Return the pre-appended entry ID so the caller gets a valid ID.
        return st.preAppendedEntryId ?? "";
      }
    }

    // Not a duplicate — delegate to original (captured in closure).
    return originalAppendMessage.call(sessionManager, msg);
  };
}

/**
 * Attempt to restore sessionManager.appendMessage from the intercept.
 * Called wherever the intercept window can close without the flush replay:
 * the input hook that spends the manual-compaction hold, the message_end
 * backup, session_compact_failed, and session shutdown.
 */
export function tryRestoreAppendMessage(ctx: ExtensionContext): void {
  const st = getInterceptState(ctx);
  if (!st.interceptActive || !st.origAppendMessage) return;
  // The install side wraps the manager ctx exposes (getFullSessionManager),
  // so the restore must read the same handle for the same-instance guard
  // below to mean anything. pi's ExtensionAPI carries no sessionManager.
  const sm = getFullSessionManager(ctx);
  if (!sm) {
    // No sessionManager available - clear intercept state.
    st.interceptActive = false;
    st.origAppendMessage = undefined;
    st.interceptedSmRef = undefined;
    return;
  }
  // Only restore if the sessionManager is the same one we intercepted.
  // After session replacement (reload/newSession), sm is a new instance
  // and the old st.origAppendMessage is stale - DO NOT restore.
  if (sm !== st.interceptedSmRef) {
    log.debug("[context-manager] Skipped intercept restore - sessionManager replaced");
    st.interceptActive = false;
    st.origAppendMessage = undefined;
    st.interceptedSmRef = undefined;
    return;
  }
  // Verify appendMessage is still our wrapper (not further mutated).
  // If it's no longer the wrapper, someone else already restored it.
  if (typeof sm.appendMessage !== "function" || sm.appendMessage === st.origAppendMessage) {
    // Not wrapped or already restored - nothing to do.
    st.interceptActive = false;
    st.origAppendMessage = undefined;
    st.interceptedSmRef = undefined;
    return;
  }
  sm.appendMessage = st.origAppendMessage;
  st.origAppendMessage = undefined;
  st.interceptActive = false;
  st.interceptedSmRef = undefined;
  log.debug("[context-manager] AppendMessage intercept restored");
}

export function clearInterceptState(ctx: ExtensionContext): void {
  // Unwrap before clearing: the bookkeeping below is what the restore path
  // reads, so clearing first would strand the wrapper on the session manager.
  tryRestoreAppendMessage(ctx);
  const st = getInterceptState(ctx);
  st.queuedDuringCompaction = undefined;
  st.preAppendedEntryId = undefined;
  st.origAppendMessage = undefined;
  st.interceptActive = false;
  st.interceptedSmRef = undefined;
  st.holdQueuedPrompt = false;
  st.heldQueuedText = undefined;
  setCompactionActive(false, ctx);
}
