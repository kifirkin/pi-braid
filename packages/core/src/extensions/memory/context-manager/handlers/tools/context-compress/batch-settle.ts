/**
 * Batch-settle compaction scheduler: tracks active tool calls by id and drains
 * the armed compaction queue at `agent_settled` (or the 0.90W backstop at a
 * turn boundary).
 */

import type { CompactOptions, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  getExtensionState,
  readExtensionState,
} from "../../../../../../lib/state/extension-state.js";
import { getState } from "../../../../../enforcement/state.js";
import { getCmState, log } from "../../shared.js";
import { snapBoundaryOutsideToolBatch } from "../../tool-batch-boundary.js";
import { clampedBoundary } from "../../compaction.js";
import { formatLocalTime } from "../../../../../../lib/utils/local-time.js";

// Batch-settle compaction scheduler.
// Contract: the tool returns its result FIRST (execute() resolves before a
// compaction is armed), but ctx.compact() — which aborts the turn — fires only
// where no request can be in flight. `agent_settled` is that place: pi-core
// emits it after the run-active flag is cleared, so the abort is a clean no-op
// and the post-compaction resume wake lands on an idle session.
//
// `turn_end` is not that place. Its handlers return before the loop polls its
// STEERING QUEUE, and a non-empty poll dispatches another request in the same
// tick; a queued steer is enough. The loop's dispatch decision lives in that
// queue, not in the assistant message's stop reason, so no reading of the
// boundary can prove the run has nothing left to do. A drain here fires
// `ctx.compact()` into the request the steer created, and `AgentSession.compact()`
// aborts it first: the run ends with "This operation was aborted", not with
// the answer the steer asked for.
//
// The one deliberate exception is the 0.90W hard backstop. A run that never
// settles (continuous steers, a long tool loop) would otherwise reach overflow
// with the queue still armed, and an overflow costs more than the turn this
// abort can lose. Above that arm the queue drains at a turn boundary.
//
// A batch with a tool call still active is unsafe for a further reason: a
// parallel sibling's result has not been delivered, so the abort drops it
// while the agent is still streaming its response to the context_compress
// result. The backstop refuses to fire while the active set is non-empty;
// `agent_settled` clears whatever is left and then drains.
//
// Active work is tracked by TOOL CALL ID, never by a count: tool_execution_start
// registers an id, tool_execution_end deletes its own, and a turn boundary
// deletes every id the turn's persisted toolResults account for. A count can
// only be decremented by the exact end event that was missed, so one lost end
// left it positive and every later boundary returned before the armed
// compaction could drain; an id-set repaired from the boundary's own result
// identity cannot drift that way.

export interface PendingCompaction {
  /** Which action armed this entry. */
  kind: "compact" | "archive" | "deep_clean" | "slide";
  trigger: () => void;
  armedAt: number;
  /** Slide entry: branch id of the first kept entry (the deterministic cut). */
  cutEntryId?: string;
  /** Archive entry: branch id of the first kept entry (the declared boundary). */
  firstKeptEntryId?: string;
}

export interface BatchSettleState {
  /** Active tool calls of the current batch (per session): call ids and the
   *  unidentifiable-start marker below, which no call id can equal. */
  activeToolCallIds: Set<string | symbol>;
  /** Pending compactions armed by context_compress actions, drained at settle. */
  pending: PendingCompaction[];
}

/**
 * Marker for a tool_execution_start whose event carries no usable call id.
 * A SYMBOL, never a string: every string is a possible call id and a marker
 * that is one can be deleted by a persisted result that happens to name it,
 * which drained the batch at a boundary the unidentifiable start had not
 * reached. A symbol cannot equal any persisted id, so the marker keeps every
 * boundary conservative and is released only by the AGENT_SETTLED backstop.
 */
export const UNIDENTIFIED_TOOL_CALL = Symbol("unidentified-tool-call-start");

/** The non-empty call id an event names, or undefined when it names none. */
export function toolCallIdOf(event: any): string | undefined {
  const id = event?.toolCallId;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

/**
 * The pending list is bounded: one entry per armed action, capped so a
 * pathological re-arming loop cannot grow it without bound. Beyond the cap the
 * NEWEST entry is dropped (log) — at drain time the FIRST-armed entry is the
 * one that fires (first-armed-wins for LLM-class, earliest-cut for slides), so
 * dropping the oldest would discard the very compaction the queue exists to
 * land. Slides beyond the first are redundant by construction (the drain
 * coalesces to the earliest cut), so a dropped newest entry loses nothing.
 */
const PENDING_COMPACT_QUEUE_MAX = 8;

export function getBatchSettleState(ctx: any): BatchSettleState {
  return getExtensionState(ctx, "context-manager/batch-settle", () => ({
    activeToolCallIds: new Set<string | symbol>(),
    pending: [],
  }));
}

/**
 * Release the call ids a turn's persisted tool results account for. A result
 * with no usable id is ignored: an unmatched active id stays protective, so a
 * malformed event can only delay a drain to the settle backstop, never
 * release a sibling that is still executing.
 */
export function releaseSettledToolCallIds(st: BatchSettleState, toolResults: unknown): void {
  if (!Array.isArray(toolResults)) return;
  for (const result of toolResults) {
    const id = toolCallIdOf(result);
    if (id) st.activeToolCallIds.delete(id);
  }
}

/**
 * Read the pending queue without creating state (inspect surfaces it).
 * Exported so context_inspect and the heartbeat advisory can report
 * armed-but-unfired compactions.
 */
export function readPendingCompactions(ctx: any): Array<{ kind: string; armedAt: number }> {
  try {
    const st = readExtensionState<BatchSettleState>(ctx, "context-manager/batch-settle");
    return (st?.pending ?? []).map(({ kind, armedAt }) => ({ kind, armedAt }));
  } catch {
    return [];
  }
}

/** LLM-class kinds carry a declared range/anchor state at arm time. */
function isLlmClass(kind: string): boolean {
  return kind === "compact" || kind === "archive" || kind === "deep_clean";
}

/**
 * True when an LLM-class compaction is already armed and unfired. A second
 * LLM-class arm must be refused BEFORE it writes its own range/anchor state:
 * the drain fires the first-armed trigger, so a later arm would silently
 * overwrite the range state the first trigger consumes (clobber-class loss).
 */
export function hasPendingLlmCompaction(ctx: any): boolean {
  return readPendingCompactions(ctx).some((p) => isLlmClass(p.kind));
}

/**
 * One pending-state line for the armed-but-unfired compaction queue
 * ("slide armed 17:28 — fires when the run settles; live usage drops when it
 * lands"). Null when nothing is pending: no surface may fabricate an
 * expectation of a drop that is not armed. Shared by context_inspect and the
 * heartbeat advisory so both state the same fact the same way.
 */
export function formatPendingCompactionsLine(ctx: any): string | null {
  const pending = readPendingCompactions(ctx);
  if (pending.length === 0) return null;
  const newest = pending.reduce((a, b) => (b.armedAt > a.armedAt ? b : a));
  const kinds = [...new Set(pending.map((p) => p.kind))].join("+");
  const armedClock = formatLocalTime(new Date(newest.armedAt));
  return (
    `${kinds} armed ${armedClock} — fires when the run settles (or at the 0.90W backstop); ` +
    `until then live usage reads pre-compaction state`
  );
}

/**
 * Coalesce a multi-entry queue into ONE deterministic slide compaction:
 * the cut lands at the EARLIEST declared boundary (a pending slide's cut or
 * an archive's firstKeptEntryId), so everything each declaration promised to
 * keep stays live, and the archive anchor/summary record (appended to the
 * session at arm time, inside the kept span) survives. Returns the trigger
 * to fire, or null when no cut point resolves (fire-first fallback).
 */
function coalesceIntoSlide(ctx: any, queue: PendingCompaction[]): { trigger: () => void } | null {
  try {
    const branch: Array<{ id: string }> = ctx?.sessionManager?.getBranch?.() ?? [];
    const indexById = new Map(branch.map((e, i) => [e.id, i] as const));
    let cutIndex = -1;
    for (const entry of queue) {
      const id = entry.kind === "slide" ? entry.cutEntryId : entry.firstKeptEntryId;
      if (!id) continue;
      const idx = indexById.get(id);
      if (idx !== undefined && (cutIndex === -1 || idx < cutIndex)) cutIndex = idx;
    }
    if (cutIndex < 0) return null;
    // The coalesced cut is a supplied boundary: snap it out of any tool batch
    // it lands in (HTTP 400: a kept slice that opens with a tool result has no
    // preceding tool_calls), and keep it in front of the branch's most recent
    // compaction - a cut behind one hands back what it folded.
    const clamped = clampedBoundary(
      branch,
      snapBoundaryOutsideToolBatch(branch, cutIndex),
      "Coalesced slide",
    );
    const snappedIndex = clamped.index;
    const cutEntryId = branch[snappedIndex].id;
    // Re-point the slide state the SLIDE_MODE compaction branch consumes.
    getCmState(ctx).slideMode = {
      active: true,
      cutEntryId,
      keepCount: branch.length - snappedIndex,
      droppedCount: snappedIndex,
      timestamp: Date.now(),
    };
    const slideEntry = queue.find((p) => p.kind === "slide")!;
    return { trigger: slideEntry.trigger };
  } catch {
    return null;
  }
}

export function firePendingCompactionsIfSettled(ctx: any, st: BatchSettleState): void {
  if (st.pending.length === 0 || st.activeToolCallIds.size > 0) return;
  const queue = st.pending;
  st.pending = [];
  let trigger = queue[0].trigger;
  let summary = queue.map((p) => p.kind).join(", ");
  if (queue.length > 1) {
    const coalesced = queue.some((p) => p.kind === "slide") ? coalesceIntoSlide(ctx, queue) : null;
    if (coalesced) {
      trigger = coalesced.trigger;
      summary = `slide subsuming (${summary})`;
    } else if (queue.some((p) => p.kind === "slide")) {
      // Slide present but no cut point resolved: the slide trigger still runs
      // (its own slide state was armed at arm time).
      trigger = queue.find((p) => p.kind === "slide")!.trigger;
      summary = `slide-first (${summary})`;
    } else {
      // LLM-class only (compact/archive/deep_clean): the FIRST armed wins.
      // Its range/anchor state was persisted at arm time and steers the
      // compaction it fires; a second back-to-back LLM compaction would run
      // on the first's output for nothing.
      summary = `first-armed (${summary})`;
    }
    log.info(
      `[context-compress] ${queue.length} pending compactions coalesced at settle: ${summary}`,
    );
  }
  // Defer to a macrotask so the current batch's tool-result messages (emitted
  // right after each tool_execution_end) land before the aborting compact.
  setTimeout(() => {
    try {
      trigger();
    } catch {
      // Tool already disconnected - non-fatal
    }
  }, 0);
}

/**
 * Bounded deferral for the DEGRADED compaction path (batch-settle bookkeeping
 * unavailable): a few ticks so a still-executing parallel sibling has a chance
 * to land its result, but NEVER a raw setTimeout(0) — that is the exact
 * mid-batch abort race this scheduler exists to remove. Exported (with
 * `scheduleDegradedCompact`) so the deferral contract is directly testable.
 */
export const DEGRADED_DEFERRAL_MS = 150;

/** Schedule `trigger` on the bounded degraded deferral (see DEGRADED_DEFERRAL_MS). */
export function scheduleDegradedCompact(trigger: () => void): void {
  setTimeout(trigger, DEGRADED_DEFERRAL_MS);
}

/**
 * Arm a one-shot compaction for the settle drain (or the 0.90W backstop).
 * Returns "pending-exists" when an LLM-class compaction is already armed: the
 * caller must NOT have written its own range/anchor state in that case (the
 * drain fires the first-armed trigger with the FIRST declaration's state).
 * If batch-settle bookkeeping is unavailable (extension state failed), falls
 * back to a bounded DEGRADED_DEFERRAL_MS deferral so a sibling still executing
 * at schedule time has a chance to land its result before the aborting compact
 * fires — never a raw setTimeout(0) (the mid-batch abort race this scheduler
 * removes).
 */
export function scheduleCompactionAtBatchSettle(
  pi: ExtensionAPI,
  ctx: any,
  options: CompactOptions,
  meta: { kind: PendingCompaction["kind"]; cutEntryId?: string; firstKeptEntryId?: string } = {
    kind: "compact",
  },
): "queued" | "pending-exists" {
  const trigger = () => {
    try {
      // Signal to session_compact handler that this is agent-initiated
      // compaction (via context_compress tool), so it should auto-resume.
      // If user typed /compress, this flag is NOT set.
      getState(ctx).autoResumeAfterCompaction = true;
    } catch {
      // Non-fatal - enforcement state unavailable
    }
    ctx.compact(options);
  };
  try {
    const st = getBatchSettleState(ctx);
    // LLM-class dedup at arm: a second LLM-class arm while one is pending is
    // refused here so its range/anchor state never clobbers the first's (the
    // drain fires the first-armed trigger). Slides always queue — the drain
    // coalesces them to the earliest cut.
    if (isLlmClass(meta.kind) && st.pending.some((p) => isLlmClass(p.kind))) {
      log.info(
        `[context-compress] ${meta.kind} arm refused: an LLM-class compaction is ` +
          `already armed and will fire when the run settles.`,
      );
      return "pending-exists";
    }
    st.pending.push({ trigger, armedAt: Date.now(), ...meta });
    if (st.pending.length > PENDING_COMPACT_QUEUE_MAX) {
      const dropped = st.pending.pop();
      log.warn(
        `[context-compress] Pending queue overflow: dropped the newest armed ${dropped?.kind}` +
          ` (cap ${PENDING_COMPACT_QUEUE_MAX}); the first-armed entry still fires.`,
      );
    }
    // Arming never fires. Every arm site runs while the run is live - inside
    // the tool call that asked for it, or inside the heartbeat's turn_end
    // dispatch - and no arm site can see the steering queue that decides
    // whether another request follows. The entry waits for the settle drain or
    // the 0.90W backstop.
    return "queued";
  } catch {
    // Degraded path: batch-settle bookkeeping is unavailable (extension state
    // failed), so we cannot track in-flight tool executions. Do NOT fall back
    // to a raw setTimeout(0) — that is the exact mid-batch abort race this
    // scheduler exists to remove (a still-running parallel sibling's result
    // would be discarded). Use the bounded DEGRADED_DEFERRAL_MS deferral
    // instead so a sibling still executing at schedule time has a chance to
    // land its result before the aborting compact fires; the compact is still
    // best-effort here, but the race window is materially narrowed.
    scheduleDegradedCompact(trigger);
    return "queued";
  }
}
