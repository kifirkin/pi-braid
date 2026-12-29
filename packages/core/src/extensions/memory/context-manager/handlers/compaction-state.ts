// Cycle-scoped compaction state: the in-cycle dedup registry and the
// summarizer thinking-off switch.
//
// The dedup Map is the only module-level mutable state the compaction path
// keeps: every reader and writer goes through the accessors exported here, so
// one process-wide registry serves every session (the LRU and cooldown make a
// stale entry harmless; shutdown clears it explicitly).

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { getCmState, log } from "./shared.js";

// Deduplication Guard
// NOTE: registerTurnEndRetryReset is registered in compaction-retry.ts and
// wired from index.ts. Test checks it's mentioned here.
// session_before_compact fires from TWO call sites in pi core:
// (1) compact() - manual /pi compact command
// (2) _runAutoCompaction() - auto-compaction triggered by context pressure
// Without a guard, our handler fires twice per compaction cycle.
const MAX_PROCESSED_COMPACTS = 200;
const _processedCompacts = new Map<string, number>();

/**
 * Cooldown window for the dedup guard. A later compaction cycle on the same
 * session+leaf that begins AFTER this window — or once compaction is no longer
 * in-flight — is NOT a duplicate; it must run. The guard only ever blocks the
 * in-cycle double-fire from pi-core's two call sites (compact() + _runAutoCompaction()).
 */
const COMPACT_COOLDOWN_MS = 20000;

// Summarizer thinking-off switch: pi-core forwards the session thinking level
// into its own summarization call
// (agent-session.js:1844 -> compaction.js createSummarizationOptions), and
// effort-based providers bill reasoning inside max_tokens — the same budget
// the summary needs; xhigh reasoning on a large span length-stops the summary.
// When a cycle is about to hand its span to pi-core's summarizer, switch the
// level off for the call and restore it at the cycle outcome (both outcome
// events fire on every cycle that armed the switch; shutdown is the
// backstop). Summaries are mechanical merges; xhigh is actively harmful
// there. Extension-owned chunked calls (range branch, recovery branch) pass
// reasoning "off" per call and never arm this.
/**
 * Switch the live in-memory thinking level without appending a
 * `thinking_level_change` entry to the session transcript/tree.
 *
 * pi-core 1.12.0 `AgentSession.setThinkingLevel` sets
 * `agent.state.thinkingLevel` synchronously and then calls
 * `sessionManager.appendThinkingLevelChange(effectiveLevel)` synchronously.
 * Summarizer thinking-off is an internal per-call parameter, not an operator
 * preference change: appending it twice per compaction added two branch nodes
 * per cycle and, if the process died between switch and restore, left the
 * transcript at `off` so session resume restored `off`. Suppressing the
 * append for the synchronous call window keeps `this.thinkingLevel` reading
 * `"off"` when pi-core's `_getSummarizationRequestAuth` runs, while leaving
 * the persisted branch and leaf pointer untouched.
 */
export function switchThinkingLevelForSummarizer(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  level: ThinkingLevel,
): void {
  const sm = ctx.sessionManager as unknown as Record<string, unknown> | undefined;
  if (
    !sm ||
    typeof sm.appendThinkingLevelChange !== "function" ||
    Object.isFrozen(sm) ||
    Object.isSealed(sm)
  ) {
    pi.setThinkingLevel(level);
    return;
  }
  const hasOwn = Object.prototype.hasOwnProperty.call(sm, "appendThinkingLevelChange");
  const ownDescriptor = hasOwn
    ? Object.getOwnPropertyDescriptor(sm, "appendThinkingLevelChange")
    : undefined;
  const noop = (): void => {};
  let installed: boolean;
  try {
    sm.appendThinkingLevelChange = noop;
    installed = sm.appendThinkingLevelChange === noop;
  } catch {
    installed = false;
  }
  try {
    pi.setThinkingLevel(level);
  } finally {
    if (installed) {
      try {
        if (ownDescriptor) {
          Object.defineProperty(sm, "appendThinkingLevelChange", ownDescriptor);
        } else {
          delete sm.appendThinkingLevelChange;
        }
      } catch {
        // Restoration is best effort; prototype method still untouched.
      }
    }
  }
}

export function armSummarizerThinkingOff(pi: ExtensionAPI, ctx: ExtensionContext): void {
  try {
    const cmState = getCmState(ctx);
    if (cmState.pendingSummarizerThinkingLevel !== undefined) return; // already armed
    const model = ctx.model as { reasoning?: boolean } | undefined;
    if (!model?.reasoning) return; // nothing to strip
    const previous = pi.getThinkingLevel();
    if (previous === "off") return; // no change, no session entry
    cmState.pendingSummarizerThinkingLevel = previous;
    // "off" is accepted at runtime by pi-ai's clampThinkingLevel (it maps to
    // the model's lowest level or disables thinking), but the public union
    // doesn't list it yet — same boundary cast callLlm centralizes for its
    // reasoning option.
    switchThinkingLevelForSummarizer(pi, ctx, "off" as unknown as ThinkingLevel);
    log.info(
      `[context-manager] Summarizer thinking off: level ${previous} -> off for the ` +
        `summarization call (restored at cycle outcome)`,
    );
  } catch (e) {
    log.warn(
      "[context-manager] thinking switch unavailable - summarizer runs at the session level:",
      e,
    );
  }
}

export function restoreSummarizerThinkingLevel(pi: ExtensionAPI, ctx: ExtensionContext): void {
  try {
    const cmState = getCmState(ctx);
    const previous = cmState.pendingSummarizerThinkingLevel;
    if (previous === undefined) return;
    cmState.pendingSummarizerThinkingLevel = undefined;
    switchThinkingLevelForSummarizer(pi, ctx, previous as ThinkingLevel);
    log.info(`[context-manager] Summarizer thinking restored: level ${previous}`);
  } catch (e) {
    log.warn("[context-manager] thinking restore failed - level may stay switched:", e);
  }
}

/**
 * Concurrency-scoped dedup guard. Returns true when the compaction should
 * proceed, false when it is a duplicate of a compaction already in-flight for
 * this leaf (same cycle).
 *
 * The dedupe covers only the in-cycle double-fire — when a compaction was
 * already in-flight as this firing began (captured before the handler marks
 * this cycle active) AND it was already seen within the cooldown window. A
 * persistent whole-session key would starve legitimate later compactions on
 * the same leaf ("duplicate - skipping"); once the cycle completes
 * (active=false) or the cooldown lapses, a fresh cycle on the same leaf runs.
 */
export function markCompactProcessed(
  sessionId: string,
  leafId: string,
  ctx: ExtensionContext,
  inFlightBefore: boolean,
): boolean {
  const key = `${sessionId}::${leafId}`;
  const now = Date.now();
  const last = _processedCompacts.get(key);
  const fresh = last !== undefined && now - last < COMPACT_COOLDOWN_MS;
  // Dedupe only if a compaction was ALREADY in-flight when this firing began
  // (the in-cycle double-fire from pi-core's compact() + _runAutoCompaction())
  // AND we already saw this leaf within the cooldown window. A new cycle that
  // begins after completion — or after the cooldown lapses — must run.
  if (inFlightBefore && fresh) {
    return false;
  }
  // LRU: remove oldest half when over limit
  if (_processedCompacts.size >= MAX_PROCESSED_COMPACTS) {
    const oldest = [..._processedCompacts.entries()]
      .sort((a, b) => a[1] - b[1])
      .slice(0, Math.floor(MAX_PROCESSED_COMPACTS / 2));
    for (const [k] of oldest) _processedCompacts.delete(k);
  }
  _processedCompacts.set(key, now);
  return true;
}

export function clearProcessedCompacts(sessionId: string, leafId: string): void {
  _processedCompacts.delete(`${sessionId}::${leafId}`);
}

/** Drop every session's dedup entry (session shutdown). */
export function clearAllProcessedCompacts(): void {
  _processedCompacts.clear();
}
