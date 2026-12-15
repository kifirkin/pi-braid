/**
 * Public types for the LIVE-UPDATE tracked message: the persisted record, the
 * tracker's injected dependencies, its outcomes, and its interface.
 */

import type { TelegramClient } from "../../telegram-client.js";

/** One holder of a chat's tracked message (a process; a reload keeps its id). */
export interface LiveUpdateHolder {
  /** Work units this holder has in flight (its own active counter). */
  count: number;
  /** Last time the holder touched the record — the staleness reap reads this. */
  seenAt: number;
}

/** Persisted shape: the tracked message that survives restarts. */
export interface LiveUpdateState {
  messageId: number;
  chatId: number | string;
  startedAt: number;
  /** The body last pinned in the message (so a repeated begin() is a no-op). */
  text?: string;
  /**
   * The identity line the pinning process attached. The message is keyed by
   * chat, so it outlives the process that sent it: an edit from another seat
   * updates the STATUS and keeps this label rather than relabelling the ack to
   * whoever touched it last. Absent on a record written before labels existed,
   * which the next write fills in from the editing process.
   */
  identity?: string;
  /**
   * Holders sharing this chat's tracked message, keyed by holder id. The
   * message resolves when the LAST holder drops to zero; a holder that stops
   * touching the record for `LIVE_UPDATE_HOLDER_STALE_MS` is reaped (a crashed
   * process must not pin the owner's chat forever). Absent on a pre-holders
   * record, which reads as "one anonymous holder" until the next write.
   */
  holders?: Record<string, LiveUpdateHolder>;
}

export interface LiveUpdateCraftRich {
  (text: string): Promise<{ text: string; crafted: boolean } | null>;
}

export interface LiveUpdateDeps {
  client: Pick<TelegramClient, "sendMessage" | "editMessageText">;
  token: string;
  /**
   * Target chat id, or a resolver (index.ts passes `resolveChatId` so the
   * chat is captured from the first inbound owner message, not at load time).
   */
  chatId: number | string | (() => number | string);
  /** Path to the live-update JSON state file (test-fixture-friendly). */
  stateFile: string;
  /** Clock (injectable for deterministic rate-limit tests). */
  now?(): number;
  /** Max progress edits per window (default 4/min, BRAID_TG_LIVE_UPDATE_MAX_PER_MIN). */
  maxPerWindow?: number;
  windowMs?: number;
  /** Edit/send body cap (Telegram's 4096). */
  maxTextLength?: number;
  /**
   * Holder identity for the shared record. Defaults to a process-wide id, so
   * a reload (a new tracker in the same process) inherits the count it was
   * holding instead of leaking it as a stale holder; fixtures pass distinct
   * ids to model two seats in one process.
   */
  holderId?: string;
  /** Age past which a holder stops counting (default 10 min). */
  holderStaleMs?: number;
  log?: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    ...rest: unknown[]
  ) => void;
}

export interface LiveUpdateStartOutcome {
  started: boolean;
  /** true when an existing tracked message was reused (no new send). */
  reused: boolean;
  messageId?: number;
  reason?: "rate-limited" | "send-failed" | "no-chat" | "claimed" | "refused";
  error?: string;
}

export interface LiveUpdateUpdateOutcome {
  updated: boolean;
  reason?: "rate-limited" | "no-tracked-message" | "refused";
  error?: string;
}

export interface LiveUpdateFinishOutcome {
  completed: boolean;
  doneEdited: boolean;
  /** The separate final summary was delivered. */
  summarySent: boolean;
  /** Number of summary messages sent (split-to-fit; 0 when none). */
  summaryChunks?: number;
  /** Another holder still has work in flight: the chat's message stays pinned
   *  and this holder's completion is recorded in the shared refcount only. */
  deferred?: boolean;
  error?: string;
}

export interface LiveUpdateTerminateOutcome {
  terminated: boolean;
  /** The tracked message was edited to the terminal "no report" state. */
  terminalEdited: boolean;
  error?: string;
}

// Tracker

export interface LiveUpdateTracker {
  /** Send the immediate "Working…" tracked message (or reuse an existing one). */
  start(): Promise<LiveUpdateStartOutcome>;
  /** Edit the tracked message in place (idempotent + rate-limited). */
  update(text: string): Promise<LiveUpdateUpdateOutcome>;
  /**
   * Edit the tracked message to "✅ Done", then deliver a SEPARATE final
   * markdown summary (crafted via `craftRich` when supplied/fit, else the raw
   * `resultText` split-to-fit). Terminal — always attempts its edits.
   */
  finish(opts: {
    resultText: string;
    craftRich?: LiveUpdateCraftRich;
    /** Skip the separate final summary (the agent already delivered its own
     *  report via telegram_send this turn — no duplicate message). The
     *  tracked message is still edited to its done state. */
    suppressSummary?: boolean;
  }): Promise<LiveUpdateFinishOutcome>;
  /**
   * Terminate the tracked message on a terminal non-completed turn (abort /
   * error — there is no report to summarize): edit it to "⏹️ Turn ended
   * without a report" (best-effort) and ALWAYS clear the tracked state + state
   * file so a reload never resurrects a stale "Working…" message. Terminal —
   * non-throwing, mirrors finish()'s always-attempts semantics.
   */
  terminate(): Promise<LiveUpdateTerminateOutcome>;
  /** True while a tracked message is active (in-memory or persisted). */
  isActive(): Promise<boolean>;
  /** Current tracked state (undefined when none). */
  getState(): Promise<LiveUpdateState | undefined>;
  /**
   * ACTIVE-WORK REFCOUNT: the "⚙️ Working…" indicator is gated
   * on real in-flight work, not on a fragile turn_end mapping. Begin()
   * increments — 0→1 pins (or reuses) the tracked message; end() decrements —
   * 1→0 resolves it to the honest terminal state. The indicator completion
   * NEVER depends on the agent calling a finalize tool alone: settle() at an
   * idle/settled boundary force-resolves any still-pinned indicator.
   */
  /** +1 active work unit; on 0→1 pins (or reuses) the tracked Working… message. */
  begin(): Promise<LiveUpdateStartOutcome>;
  /**
   * -1 active work unit; on 1→0 resolves the indicator to the honest terminal
   * state — "done" → ✅ Done + final summary; "no-report" → ⏹.
   */
  end(
    kind: LiveUpdateEndKind,
    opts?: { resultText?: string; craftRich?: LiveUpdateCraftRich },
  ): Promise<LiveUpdateEndOutcome>;
  /** Current active-work counter (synchronous). */
  activeCount(): number;
  /**
   * Never-freeze safety-net. Call at an agent_settled / idle boundary: if the
   * indicator is still pinned while active work is stale/absent (and not
   * marked mayContinue), force the honest terminal state so it ALWAYS resolves
   * — even when the agent ended its turn without calling a finalize path.
   */
  settle(opts?: { mayContinue?: boolean }): Promise<LiveUpdateSettleOutcome>;
}

/** The two honest terminal outcomes a work unit can resolve the indicator to. */
export type LiveUpdateEndKind = "done" | "no-report";

export interface LiveUpdateEndOutcome {
  /** true when this end() resolved the indicator (active counter reached 0). */
  ended: boolean;
  /** Active-work counter after this call. */
  active: number;
  /** Set when ended && the unit was "done": tracked message edited to ✅ Done. */
  doneEdited?: boolean;
  /** Set when ended && the unit was "done": the separate final summary went out. */
  summarySent?: boolean;
  /** Set when ended && the unit was "no-report": the terminal ⏹ edit was made. */
  terminalEdited?: boolean;
  error?: string;
}

export interface LiveUpdateSettleOutcome {
  /** true when the safety-net forced an honest completion (never a freeze). */
  resolved: boolean;
  /** true when the indicator was already resolved (nothing left to force). */
  alreadyResolved: boolean;
  /** Active-work counter (0 after a forced resolve). */
  active: number;
  reason?:
    | "already-resolved"
    | "no-active-work"
    | "might-continue"
    | "other-holders"
    | "resolved";
  doneEdited?: boolean;
  terminalEdited?: boolean;
  error?: string;
}
