/**
 * Per-tracker runtime for the LIVE-UPDATE tracked message: the injectable
 * deps, the shared-record read/write helpers, the cross-process send claim,
 * and the mutable counters behind one tracker instance. One runtime object is
 * created per createLiveUpdateTracker call.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { SlidingWindowLimiter } from "../rate-limit.js";
import { planOutbound, noteRefusal } from "../outbound.js";
import {
  TELEGRAM_MAX_TEXT_LENGTH,
  type SendChunksResult,
} from "../../format.js";
import {
  CLAIM_POLL_MS,
  DEFAULT_LIVE_UPDATE_MAX_PER_MIN,
  DEFAULT_LIVE_UPDATE_WINDOW_MS,
  LIVE_UPDATE_CLAIM_STALE_MS,
  LIVE_UPDATE_HOLDER_STALE_MS,
  clearLiveState,
  clipText,
  liveClaimPath,
  loadLiveState,
  processHolderId,
  pruneHolders,
  readClaim,
  saveLiveState,
  sameChat,
} from "./state.js";
import type {
  LiveUpdateCraftRich,
  LiveUpdateDeps,
  LiveUpdateEndKind,
  LiveUpdateState,
} from "./types.js";

/** The tracker module's Bot API writes, injected into the resolution helpers. */
export interface LiveUpdateWire {
  editTracked(state: LiveUpdateState, body: string): Promise<boolean>;
  deliverSummary(
    state: LiveUpdateState,
    resultText: string,
    craftRich?: LiveUpdateCraftRich,
  ): Promise<SendChunksResult>;
}

export interface LiveUpdateRuntime {
  deps: LiveUpdateDeps;
  limiter: SlidingWindowLimiter;
  maxTextLen: number;
  now(): number;
  log: NonNullable<LiveUpdateDeps["log"]>;
  chatIdOf(): number | string;
  holderId: string;
  staleMs: number;
  active: number;
  cycle: "none" | "active" | "resolved";
  pendingKind: LiveUpdateEndKind;
  lastResultText: string;
  lastCraftRich: LiveUpdateCraftRich | undefined;
  readRecord(): Promise<LiveUpdateState | undefined>;
  writeRecord(state: LiveUpdateState): Promise<void>;
  setHolder(state: LiveUpdateState, count: number, at: number): LiveUpdateState;
  claimPath(): string;
  tryClaim(at: number): "held" | "busy";
  releaseClaim(): void;
  awaitOtherMessage(
    chatId: number | string,
  ): Promise<LiveUpdateState | undefined>;
  planTracked(
    text: string,
    identity?: string,
    maxBodyLen?: number,
  ): string | undefined;
  clearTracked(): Promise<void>;
}

export function createRuntime(deps: LiveUpdateDeps): LiveUpdateRuntime {
  const limiter = new SlidingWindowLimiter({
    maxPerWindow: deps.maxPerWindow ?? DEFAULT_LIVE_UPDATE_MAX_PER_MIN,
    windowMs: deps.windowMs ?? DEFAULT_LIVE_UPDATE_WINDOW_MS,
  });
  const maxTextLen = deps.maxTextLength ?? TELEGRAM_MAX_TEXT_LENGTH;
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? (() => {});
  const chatIdOf = (): number | string =>
    typeof deps.chatId === "function"
      ? (deps.chatId as () => number | string)()
      : (deps.chatId as number | string);
  const holderId = deps.holderId ?? processHolderId();
  const staleMs = deps.holderStaleMs ?? LIVE_UPDATE_HOLDER_STALE_MS;

  // This holder's in-flight units. The SHARED record's `holders` map is the
  // authority for "does the chat's message still have work behind it"; this
  // counter only decides what THIS holder writes into it.
  const rt: LiveUpdateRuntime = {
    deps,
    limiter,
    maxTextLen,
    now,
    log,
    chatIdOf,
    holderId,
    staleMs,
    active: 0,
    cycle: "none",
    pendingKind: "done",
    lastResultText: "",
    lastCraftRich: undefined,

    /**
     * Fresh read of the shared record. There is no per-instance latch: another
     * holder's write (a second seat pinning the chat's message, a reload's
     * leftover count) must be visible on the next decision, or two processes
     * each send "their" ack and the chat gets two.
     */
    async readRecord(): Promise<LiveUpdateState | undefined> {
      const state = await loadLiveState(deps.stateFile);
      if (!state) return undefined;
      const { kept, dropped } = pruneHolders(state.holders, rt.now(), staleMs);
      if (dropped.length > 0) {
        rt.log(
          "warn",
          `live-update: reaped ${dropped.length} stale holder(s) on the tracked message`,
        );
      }
      return { ...state, holders: kept };
    },

    async writeRecord(state: LiveUpdateState): Promise<void> {
      const holders =
        state.holders && Object.keys(state.holders).length > 0
          ? state.holders
          : undefined;
      await saveLiveState(deps.stateFile, {
        messageId: state.messageId,
        chatId: state.chatId,
        startedAt: state.startedAt,
        ...(state.text ? { text: state.text } : {}),
        ...(state.identity ? { identity: state.identity } : {}),
        ...(holders ? { holders } : {}),
      });
    },

    /** Set this holder's count (deleting the row at zero). */
    setHolder(
      state: LiveUpdateState,
      count: number,
      at: number,
    ): LiveUpdateState {
      const holders = { ...(state.holders ?? {}) };
      if (count > 0) holders[holderId] = { count, seenAt: at };
      else delete holders[holderId];
      return { ...state, holders };
    },

    claimPath(): string {
      return liveClaimPath(deps.stateFile);
    },

    tryClaim(at: number): "held" | "busy" {
      const path = rt.claimPath();
      const write = (): boolean => {
        try {
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, JSON.stringify({ holderId, at }), {
            flag: "wx",
          });
          return true;
        } catch {
          return false;
        }
      };
      if (write()) return "held";
      const claim = readClaim(path);
      if (claim?.holderId === holderId) return "held";
      const displaced =
        claim === undefined || at - claim.at > LIVE_UPDATE_CLAIM_STALE_MS;
      if (!displaced) return "busy";
      // A claim left by a process that died mid-send (or an unreadable one) is
      // displaced: the record it claimed to write either never landed or is
      // stale, and a permanent claim would wedge every later start().
      try {
        rmSync(path, { force: true });
      } catch {
        return "busy";
      }
      return write() ? "held" : "busy";
    },

    releaseClaim(): void {
      try {
        rmSync(rt.claimPath(), { force: true });
      } catch {
        // best-effort: a stale claim is displaced by the next holder
      }
    },

    /**
     * Wait (bounded) for another holder's in-flight send to land its message
     * id. The alternative is a second send: the exact duplicate the owner
     * reported.
     */
    async awaitOtherMessage(
      chatId: number | string,
    ): Promise<LiveUpdateState | undefined> {
      for (let attempt = 0; attempt < 6; attempt++) {
        const doc = await rt.readRecord();
        if (doc?.messageId && sameChat(doc.chatId, chatId)) return doc;
        await new Promise((resolve) => setTimeout(resolve, CLAIM_POLL_MS));
      }
      return undefined;
    },

    /**
     * Plan a tracked body; a refusal is logged and counted, never sent. The
     * label is the record's (the process that pinned the message), so an edit
     * never relabels a chat-level ack; a record from before labels existed
     * gets this process's line on its next write.
     */
    planTracked(
      text: string,
      identity?: string,
      maxBodyLen: number = rt.maxTextLen,
    ): string | undefined {
      const planned = planOutbound({
        text: clipText(text, maxBodyLen),
        source: "tracked",
        ...(identity ? { identityLine: identity } : {}),
      });
      if (!planned.ok) {
        noteRefusal(planned.refusal.rule);
        rt.log("warn", planned.refusal.error);
        return undefined;
      }
      return planned.text;
    },

    async clearTracked(): Promise<void> {
      await clearLiveState(deps.stateFile);
    },
  };

  return rt;
}
