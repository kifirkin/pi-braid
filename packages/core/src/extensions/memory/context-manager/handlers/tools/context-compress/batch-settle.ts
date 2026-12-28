/**
 * Batch-settle compaction scheduler: tracks active tool calls by id and drains
 * the armed compaction queue ONLY at `agent_settled` when the session is idle.
 *
 * All deferred manual `ctx.compact()` dispatches share ONE per-session pending
 * queue, ONE in-flight latch, and ONE liveness epoch. `ctx.compact()` maps to
 * `AgentSession.compact()`, which begins with `await this.abort()` — calling it
 * anywhere other than an idle settled boundary aborts a live turn. Immediate
 * pressure protection stays pi-core's non-aborting native threshold compaction
 * (`_compactBeforeNextAssistantResponse` / `_runAutoCompaction`), never a
 * turn-boundary backstop here.
 */

import type { CompactOptions, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  getExtensionState,
  readExtensionState,
} from "../../../../../../lib/state/extension-state.js";
import { getState } from "../../../../../enforcement/state.js";
import { getCmState, isCompactionActive, log } from "../../shared.js";
import { snapBoundaryOutsideToolBatch } from "../../tool-batch-boundary.js";
import { clampedBoundary } from "../../compaction.js";
import { formatLocalTime } from "../../../../../../lib/utils/local-time.js";

export interface PendingCompaction {
  /** Which action armed this entry. */
  kind: "compact" | "archive" | "deep_clean" | "slide";
  trigger: () => void;
  armedAt: number;
  /** Slide entry: branch id of the first kept entry (the deterministic cut). */
  cutEntryId?: string;
  /** Archive entry: branch id of the first kept entry (the declared boundary). */
  firstKeptEntryId?: string;
  /** Called right before `trigger` when the dispatcher commits to firing. */
  onDispatch?: () => void;
  /** Optional dedup key for internal retry/fail-safe dispatches. */
  dedupKey?: string;
}

export interface BatchSettleState {
  /** Active tool calls of the current batch (per session): call ids and the
   *  unidentifiable-start marker below, which no call id can equal. */
  activeToolCallIds: Set<string | symbol>;
  /** Pending compactions armed by context_compress or internal retry actors. */
  pending: PendingCompaction[];
  /** Latch: one deferred ctx.compact() call has been dispatched and not yet settled. */
  compactInFlight: boolean;
  /** Single scheduled drain macrotask handle; never more than one per session. */
  drainTimer: ReturnType<typeof setTimeout> | null;
  /** Monotonic generation; clearing the queue invalidates deferred callbacks. */
  epoch: number;
  /** Set on session_shutdown so no timer can dispatch after teardown. */
  closed: boolean;
}

/**
 * Marker for a tool_execution_start whose event carries no usable call id.
 * A SYMBOL, never a string, so no persisted call id can release it early.
 */
export const UNIDENTIFIED_TOOL_CALL = Symbol("unidentified-tool-call-start");

/** The non-empty call id an event names, or undefined when it names none. */
export function toolCallIdOf(event: any): string | undefined {
  const id = event?.toolCallId;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

/**
 * The pending list is bounded: beyond the cap the NEWEST entry is dropped —
 * at drain time the FIRST-armed entry is the one that fires (first-armed-wins
 * for LLM-class, earliest-cut for slides).
 */
const PENDING_COMPACT_QUEUE_MAX = 8;

export function getBatchSettleState(ctx: any): BatchSettleState {
  const st = getExtensionState<BatchSettleState>(ctx, "context-manager/batch-settle", () => ({
    activeToolCallIds: new Set<string | symbol>(),
    pending: [],
    compactInFlight: false,
    drainTimer: null,
    epoch: 0,
    closed: false,
  }));
  // Tolerate state buckets created before these fields existed (hot reload).
  if (!st.activeToolCallIds) st.activeToolCallIds = new Set<string | symbol>();
  if (!Array.isArray(st.pending)) st.pending = [];
  if (typeof st.compactInFlight !== "boolean") st.compactInFlight = false;
  if (st.drainTimer === undefined) st.drainTimer = null;
  if (typeof st.epoch !== "number") st.epoch = 0;
  if (typeof st.closed !== "boolean") st.closed = false;
  return st;
}

/**
 * Live idle check: `ctx.isIdle()` is authoritative when exposed (`AgentSession`
 * isIdle = !runActive && !compacting). Legacy test contexts without `isIdle`
 * fall back to tool/compaction bookkeeping.
 */
export function isCompactionContextIdle(ctx: any): boolean {
  if (!ctx || (typeof ctx !== "object" && typeof ctx !== "function")) return false;
  try {
    if (typeof ctx.isIdle === "function" && ctx.isIdle() !== true) return false;
  } catch {
    return false;
  }
  return true;
}

/** True only when invoking `ctx.compact()` cannot abort live work or overlap a cycle. */
export function canDispatchCompactionNow(ctx: any, st: BatchSettleState): boolean {
  if (!st || st.closed || st.compactInFlight) return false;
  if (isCompactionActive(ctx)) return false;
  if (st.activeToolCallIds.size > 0) return false;
  return isCompactionContextIdle(ctx);
}

/**
 * Release the call ids a turn's persisted tool results account for. A result
 * with no usable id is ignored: an unmatched active id stays protective.
 * Bookkeeping only — never triggers a drain.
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
 * LLM-class arm must be refused BEFORE it writes its own range/anchor state.
 */
export function hasPendingLlmCompaction(ctx: any): boolean {
  return readPendingCompactions(ctx).some((p) => isLlmClass(p.kind));
}

/** True when a compaction is armed, queued, or in flight in the shared scheduler. */
export function isCompactionScheduledOrPending(ctx: any): boolean {
  try {
    const st = getBatchSettleState(ctx);
    return st.compactInFlight || st.pending.length > 0 || isCompactionActive(ctx);
  } catch {
    return isCompactionActive(ctx);
  }
}

/**
 * One pending-state line for the armed-but-unfired compaction queue. Shared by
 * context_inspect and the heartbeat advisory.
 */
export function formatPendingCompactionsLine(ctx: any): string | null {
  const pending = readPendingCompactions(ctx);
  if (pending.length === 0) return null;
  const newest = pending.reduce((a, b) => (b.armedAt > a.armedAt ? b : a));
  const kinds = [...new Set(pending.map((p) => p.kind))].join("+");
  const armedClock = formatLocalTime(new Date(newest.armedAt));
  return (
    `${kinds} armed ${armedClock} — fires when the run settles and the session is idle; ` +
    `until then live usage reads pre-compaction state`
  );
}

/**
 * Coalesce a multi-entry queue into ONE deterministic slide compaction at the
 * EARLIEST declared boundary. Returns null when no slide or no cut resolves.
 */
function coalesceIntoSlide(ctx: any, queue: PendingCompaction[]): PendingCompaction | null {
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
    const clamped = clampedBoundary(
      branch,
      snapBoundaryOutsideToolBatch(branch, cutIndex),
      "Coalesced slide",
    );
    const snappedIndex = clamped.index;
    const cutEntryId = branch[snappedIndex].id;
    getCmState(ctx).slideMode = {
      active: true,
      cutEntryId,
      keepCount: branch.length - snappedIndex,
      droppedCount: snappedIndex,
      timestamp: Date.now(),
    };
    const slideEntry = queue.find((p) => p.kind === "slide")!;
    return { ...slideEntry, cutEntryId };
  } catch {
    return null;
  }
}

/** Pick ONE entry from the armed queue using first-armed / earliest-slide rules. */
function pickCoalescedEntry(
  ctx: any,
  queue: PendingCompaction[],
): { entry: PendingCompaction; summary: string } {
  const first = queue[0]!;
  let chosen = first;
  let summary = queue.map((p) => p.kind).join(", ");
  if (queue.length > 1) {
    const coalesced = queue.some((p) => p.kind === "slide") ? coalesceIntoSlide(ctx, queue) : null;
    if (coalesced) {
      chosen = coalesced;
      summary = `slide subsuming (${summary})`;
    } else if (queue.some((p) => p.kind === "slide")) {
      chosen = queue.find((p) => p.kind === "slide")!;
      summary = `slide-first (${summary})`;
    } else {
      summary = `first-armed (${summary})`;
    }
    log.info(`[context-compress] ${queue.length} pending compactions coalesced: ${summary}`);
  }
  return { entry: chosen, summary };
}

/**
 * Commit to one `trigger()` under the per-session in-flight latch, re-checking
 * idle and tool state at the moment of invocation. Never throws.
 */
function runGuardedCompaction(ctx: any, st: BatchSettleState, entry: PendingCompaction): boolean {
  if (!canDispatchCompactionNow(ctx, st)) return false;
  st.compactInFlight = true;
  try {
    entry.onDispatch?.();
    const result = (entry.trigger as unknown as () => unknown)();
    Promise.resolve(result)
      .catch(() => undefined)
      .finally(() => {
        st.compactInFlight = false;
      });
  } catch {
    st.compactInFlight = false;
  }
  return true;
}

/**
 * Drain the pending queue at `agent_settled`. Never drains on `turn_end`.
 * When the session is not idle or tools are still active, the queue stays on
 * `pending` for the next settle — no polling timer is armed.
 */
export function firePendingCompactionsIfSettled(ctx: any, st: BatchSettleState): boolean {
  if (!st) return false;
  if (st.drainTimer !== null) {
    clearTimeout(st.drainTimer);
    st.drainTimer = null;
  }
  if (st.pending.length === 0) return false;
  if (!canDispatchCompactionNow(ctx, st)) return false;
  const queue = st.pending;
  const { entry } = pickCoalescedEntry(ctx, queue);
  st.pending = [];
  const fired = runGuardedCompaction(ctx, st, entry);
  if (!fired) {
    // Lost a race before commit: keep the work queued for the next settle.
    if (!st.closed && !st.pending.includes(entry)) st.pending.unshift(entry);
  }
  return fired;
}

/**
 * Schedule the ONE shared drain macrotask (deduplicated by `drainTimer`). The
 * macrotask re-checks idle, active tools, and compaction-active right before
 * invoking `ctx.compact()`; if the session is busy the items stay on `pending`
 * for the next `agent_settled` — never a repeating setTimeout(0) poll.
 */
export function scheduleCompactionDrain(ctx: any): void {
  try {
    const st = getBatchSettleState(ctx);
    if (st.closed || st.drainTimer !== null || st.pending.length === 0) return;
    const timer = setTimeout(() => {
      st.drainTimer = null;
      firePendingCompactionsIfSettled(ctx, st);
    }, 0);
    (timer as { unref?: () => void } | null)?.unref?.();
    st.drainTimer = timer;
  } catch {
    /* state unavailable */
  }
}

/**
 * Enqueue a delayed retry / fail-safe cycle for the shared safe dispatcher.
 * Always queues onto the ONE per-session pending queue and schedules the ONE
 * drain macrotask — never calls ctx.compact() synchronously inside an event
 * handler, and never fires into a non-idle session.
 */
export function requestCompactionWhenIdle(
  ctx: any,
  entry: Omit<PendingCompaction, "armedAt">,
): "dispatched" | "queued" | "pending-exists" | "unavailable" {
  try {
    const st = getBatchSettleState(ctx);
    if (st.closed) return "unavailable";
    if (entry.dedupKey && st.pending.some((p) => p.dedupKey === entry.dedupKey)) {
      scheduleCompactionDrain(ctx);
      return "pending-exists";
    }
    st.pending.push({ ...entry, armedAt: Date.now() });
    if (st.pending.length > PENDING_COMPACT_QUEUE_MAX) {
      st.pending.pop();
      log.warn(
        `[context-compress] Pending queue overflow: dropped newest ${entry.kind} ` +
          `(cap ${PENDING_COMPACT_QUEUE_MAX})`,
      );
    }
    scheduleCompactionDrain(ctx);
    return "queued";
  } catch {
    return "unavailable";
  }
}

/**
 * Drop pending items and invalidate deferred callbacks. Used on branch jumps
 * (`/tree`) so a pre-navigation armed cut never fires on a different branch.
 */
export function clearPendingCompactions(ctx: any): void {
  try {
    const st = getBatchSettleState(ctx);
    st.epoch += 1;
    st.pending = [];
    st.activeToolCallIds.clear();
    if (st.drainTimer !== null) {
      clearTimeout(st.drainTimer);
      st.drainTimer = null;
    }
    getCmState(ctx).slideMode = null;
  } catch {
    /* state unavailable - nothing queued through this store */
  }
}

/** Terminal teardown on session_shutdown: no callback may compact afterwards. */
export function closeCompactionScheduler(ctx: any): void {
  try {
    const st = getBatchSettleState(ctx);
    clearPendingCompactions(ctx);
    st.closed = true;
    st.compactInFlight = false;
    if (st.drainTimer !== null) {
      clearTimeout(st.drainTimer);
      st.drainTimer = null;
    }
  } catch {
    /* state unavailable */
  }
}

/** Outcome hook: a cycle ended, so the in-flight latch is released. */
export function releaseCompactionSchedulerLatch(ctx: any, clearRemainingPending: boolean): void {
  try {
    const st = getBatchSettleState(ctx);
    st.compactInFlight = false;
    if (clearRemainingPending) {
      st.pending = [];
      st.epoch += 1;
      if (st.drainTimer !== null) {
        clearTimeout(st.drainTimer);
        st.drainTimer = null;
      }
    }
  } catch {
    /* state unavailable */
  }
}

/**
 * Bounded deferral for the DEGRADED compaction path (batch-settle bookkeeping
 * unavailable): never a raw setTimeout(0). Kept exported for its contract test.
 */
export const DEGRADED_DEFERRAL_MS = 150;

/** Schedule `trigger` on the bounded degraded deferral (see DEGRADED_DEFERRAL_MS). */
export function scheduleDegradedCompact(trigger: () => void): void {
  const timer = setTimeout(trigger, DEGRADED_DEFERRAL_MS);
  (timer as { unref?: () => void } | null)?.unref?.();
}

/**
 * Arm a one-shot compaction for the `agent_settled` idle drain ONLY. Arming
 * never fires synchronously, even when called from `turn_end` or a heartbeat.
 */
export function scheduleCompactionAtBatchSettle(
  pi: ExtensionAPI,
  ctx: any,
  options: CompactOptions,
  meta: { kind: PendingCompaction["kind"]; cutEntryId?: string; firstKeptEntryId?: string } = {
    kind: "compact",
  },
): "queued" | "pending-exists" {
  void pi;
  const trigger = () => {
    try {
      getState(ctx).autoResumeAfterCompaction = true;
    } catch {
      // Non-fatal - enforcement state unavailable
    }
    return (ctx as any).compact(options);
  };
  try {
    const st = getBatchSettleState(ctx);
    if (st.closed) return "pending-exists";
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
    return "queued";
  } catch {
    scheduleDegradedCompact(() => {
      try {
        if (isCompactionContextIdle(ctx) && !isCompactionActive(ctx)) {
          trigger();
        }
      } catch {
        // Tool already disconnected - non-fatal
      }
    });
    return "queued";
  }
}
