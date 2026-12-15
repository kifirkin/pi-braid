/**
 * LIVE-UPDATE tracker assembly: the wire-facing edit and summary primitives
 * (the only Bot API writes for the tracked message) plus the tracker object
 * whose methods drive the runtime and the resolution helpers.
 */

import { clearAgentDeliveredMessage } from "../agent-delivery.js";
import { sendMessageChunks, type SendChunksResult } from "../../format.js";
import {
  noteOwnerMessage,
  noteRefusal,
  noteTrackedAck,
  planOutbound,
} from "../outbound.js";
import { currentIdentityLine } from "../../identity.js";
import { sameChat, totalHeld, trackedStartText } from "./state.js";
import {
  createRuntime,
  type LiveUpdateRuntime,
  type LiveUpdateWire,
} from "./runtime.js";
import {
  finishTracked,
  resolveIndicator,
  reuseTracked,
  terminateTracked,
} from "./resolve.js";
import type {
  LiveUpdateCraftRich,
  LiveUpdateDeps,
  LiveUpdateEndKind,
  LiveUpdateEndOutcome,
  LiveUpdateFinishOutcome,
  LiveUpdateSettleOutcome,
  LiveUpdateStartOutcome,
  LiveUpdateState,
  LiveUpdateTerminateOutcome,
  LiveUpdateTracker,
  LiveUpdateUpdateOutcome,
} from "./types.js";

async function editTracked(
  rt: LiveUpdateRuntime,
  state: LiveUpdateState,
  body: string,
): Promise<boolean> {
  const res = await rt.deps.client.editMessageText(
    rt.deps.token,
    state.chatId,
    state.messageId,
    body,
  );
  if (!res.ok)
    rt.log("warn", `live-update: edit failed (${res.error ?? "unknown"})`);
  return res.ok;
}

/** Deliver the final summary — crafted markdown when fit, else raw text. */
async function deliverSummary(
  rt: LiveUpdateRuntime,
  state: LiveUpdateState,
  resultText: string,
  craftRich?: LiveUpdateCraftRich,
): Promise<SendChunksResult> {
  const trimmed = resultText.trim();
  if (!trimmed) return { ok: true, sent: 0, total: 0, messageIds: [] };
  const summaryChatId = state.chatId ?? rt.chatIdOf();
  const deliver = async (
    text: string,
    detectMarkdown: boolean,
  ): Promise<SendChunksResult> => {
    // A summary is the agent's own deliverable: long-form (`rich`), so the
    // plain cap does not apply, while the HTML check still refuses a body
    // Telegram would reject. Markdown detection is for the CRAFTED body
    // only — the raw fallback keeps the plain transport it always had.
    const planned = planOutbound({
      text,
      rich: true,
      source: "summary",
      ...(detectMarkdown ? { detectMarkdown: true } : {}),
    });
    if (!planned.ok) {
      noteRefusal(planned.refusal.rule);
      rt.log("warn", planned.refusal.error);
      return {
        ok: false,
        sent: 0,
        total: 0,
        messageIds: [],
        error: planned.refusal.error,
      };
    }
    const out = await sendMessageChunks(rt.deps.client, {
      token: rt.deps.token,
      chatId: summaryChatId,
      text: planned.text,
      ...(planned.parseMode ? { parseMode: planned.parseMode } : {}),
    });
    if (out.ok && out.sent > 0) noteOwnerMessage("summary");
    return out;
  };
  if (craftRich) {
    try {
      const crafted = await craftRich(trimmed);
      if (crafted?.crafted && crafted.text?.trim()) {
        return await deliver(crafted.text.trim(), true);
      }
      rt.log(
        "warn",
        "live-update: rich summary crafting produced no usable text — sending raw result",
      );
    } catch (err) {
      rt.log(
        "warn",
        `live-update: rich summary crafting threw (${err instanceof Error ? err.message : String(err)}) — sending raw result`,
      );
    }
  }
  return deliver(trimmed, false);
}

export function createLiveUpdateTracker(
  deps: LiveUpdateDeps,
): LiveUpdateTracker {
  const rt = createRuntime(deps);
  const wire: LiveUpdateWire = {
    editTracked: (state, body) => editTracked(rt, state, body),
    deliverSummary: (state, resultText, craftRich) =>
      deliverSummary(rt, state, resultText, craftRich),
  };

  const tracker: LiveUpdateTracker = {
    async start(): Promise<LiveUpdateStartOutcome> {
      // Fresh work unit → the agent-delivered flag from a prior turn must not
      // leak into it (defensive: the resolver already clears on read).
      clearAgentDeliveredMessage();
      const chatId = rt.chatIdOf();
      if (!chatId) return { started: false, reused: false, reason: "no-chat" };
      const at = rt.now();
      const holderCount = Math.max(rt.active, 1);
      const current = await rt.readRecord();
      if (current?.messageId && sameChat(current.chatId, chatId)) {
        return reuseTracked(rt, wire, current, holderCount, at);
      }
      if (current?.messageId) {
        // The persisted message belongs to a DIFFERENT chat. Reusing it would
        // edit another chat's message; the state file is per owner chat, so
        // this record is foreign and is replaced by this chat's own.
        rt.log(
          "warn",
          `live-update: tracked message ${current.messageId} belongs to another chat — starting this chat's own`,
        );
      }
      if (!rt.limiter.try(at))
        return { started: false, reused: false, reason: "rate-limited" };
      if (rt.tryClaim(at) === "busy") {
        const other = await rt.awaitOtherMessage(chatId);
        if (other?.messageId)
          return reuseTracked(rt, wire, other, holderCount, rt.now());
        return { started: false, reused: false, reason: "claimed" };
      }
      try {
        const body = rt.planTracked(
          trackedStartText(holderCount),
          undefined,
          Math.max(1, rt.maxTextLen - currentIdentityLine().length - 1),
        );
        if (body === undefined)
          return { started: false, reused: false, reason: "refused" };
        const res = await rt.deps.client.sendMessage(
          rt.deps.token,
          chatId,
          body,
        );
        if (!res.ok)
          return {
            started: false,
            reused: false,
            reason: "send-failed",
            error: res.error,
          };
        noteOwnerMessage("tracked");
        noteTrackedAck();
        const messageId = res.messageId ?? 0;
        if (messageId > 0) {
          // Only a real message_id is editable — track + persist it. Without
          // one (shouldn't happen for sendMessage, but defensively) the
          // Working… message still went out; finish() falls back to
          // summary-only.
          const record: LiveUpdateState = {
            messageId,
            chatId,
            startedAt: at,
            text: body,
            identity: currentIdentityLine(),
            holders: {
              [rt.holderId]: { count: holderCount, seenAt: at },
            },
          };
          try {
            await rt.writeRecord(record);
          } catch (error) {
            rt.log(
              "warn",
              `live-update: failed to persist tracked message: ${String(error)}`,
            );
          }
          rt.log(
            "info",
            `live-update: tracked message ${messageId} started in chat ${chatId} (${totalHeld(record.holders)} active)`,
          );
        }
        return {
          started: true,
          reused: false,
          ...(messageId > 0 ? { messageId } : {}),
        };
      } finally {
        rt.releaseClaim();
      }
    },

    async update(text): Promise<LiveUpdateUpdateOutcome> {
      const state = await rt.readRecord();
      if (!state?.messageId)
        return { updated: false, reason: "no-tracked-message" };
      const at = rt.now();
      if (!rt.limiter.try(at))
        return { updated: false, reason: "rate-limited" };
      const body = rt.planTracked(text, state.identity);
      if (body === undefined) return { updated: false, reason: "refused" };
      const ok = await wire.editTracked(state, body);
      // A touch proves this holder is alive; a holder that only ever wrote at
      // begin() would be reaped mid-turn on a long run.
      if (state.holders?.[rt.holderId]) {
        await rt.writeRecord(
          rt.setHolder(state, state.holders[rt.holderId].count, at),
        );
      }
      return ok ? { updated: true } : { updated: false, error: "edit failed" };
    },

    finish(opts): Promise<LiveUpdateFinishOutcome> {
      return finishTracked(rt, wire, opts);
    },

    terminate(): Promise<LiveUpdateTerminateOutcome> {
      return terminateTracked(rt, wire);
    },

    async isActive(): Promise<boolean> {
      const state = await rt.readRecord();
      return Boolean(state?.messageId);
    },

    async getState(): Promise<LiveUpdateState | undefined> {
      const state = await rt.readRecord();
      return state ? { ...state } : undefined;
    },

    async begin(): Promise<LiveUpdateStartOutcome> {
      const wasIdle = rt.active === 0;
      rt.active += 1;
      if (wasIdle) {
        // 0→1: (re)pin the Working… indicator and start a fresh cycle.
        rt.cycle = "active";
        rt.pendingKind = "done";
        rt.lastResultText = "";
        rt.lastCraftRich = undefined;
      }
      // Both branches go through start(): it registers this holder in the
      // shared record, reuses the chat's message when there is one (editing it
      // to the counted line), and sends only when the chat has none.
      return tracker.start();
    },

    async end(
      kind: LiveUpdateEndKind,
      opts?: { resultText?: string; craftRich?: LiveUpdateCraftRich },
    ): Promise<LiveUpdateEndOutcome> {
      if (kind === "done") {
        if (opts?.resultText) rt.lastResultText = opts.resultText;
        if (opts?.craftRich) rt.lastCraftRich = opts.craftRich;
      }
      rt.pendingKind = kind;
      rt.active = Math.max(0, rt.active - 1);
      if (rt.cycle !== "active") return { ended: false, active: rt.active };
      const state = await rt.readRecord();
      if (!state?.messageId) {
        // Nothing pinned (the send failed): nothing to resolve.
        rt.cycle = "resolved";
        await rt.clearTracked();
        return {
          ended: true,
          active: rt.active,
          doneEdited: false,
          summarySent: false,
        };
      }
      const next = rt.setHolder(state, rt.active, rt.now());
      await rt.writeRecord(next);
      const total = totalHeld(next.holders);
      if (total > 0) {
        // Another holder still has work in flight behind the same message.
        return { ended: false, active: rt.active };
      }
      rt.cycle = "resolved";
      const r = await resolveIndicator(rt, wire, tracker, rt.pendingKind, next);
      return {
        ended: true,
        active: rt.active,
        doneEdited: r.doneEdited,
        summarySent: r.summarySent,
        terminalEdited: r.terminalEdited,
        error: r.error,
      };
    },

    activeCount(): number {
      return rt.active;
    },

    async settle(opts?: {
      mayContinue?: boolean;
    }): Promise<LiveUpdateSettleOutcome> {
      if (rt.cycle === "resolved") {
        return {
          resolved: false,
          alreadyResolved: true,
          active: rt.active,
          reason: "already-resolved",
        };
      }
      if (opts?.mayContinue) {
        return {
          resolved: false,
          alreadyResolved: false,
          active: rt.active,
          reason: "might-continue",
        };
      }
      const state = await rt.readRecord();
      const hasTracked = Boolean(state?.messageId);
      if (rt.cycle !== "active" && !hasTracked && rt.active === 0) {
        return {
          resolved: false,
          alreadyResolved: false,
          active: rt.active,
          reason: "no-active-work",
        };
      }
      // Safety-net: the run is idle — force the honest completion so the
      // indicator NEVER freezes at "Working…". An in-flight THIS-SESSION
      // cycle settles with its last unit's outcome (✅ Done by default — the
      // run finished); a resurrected stale pinned message (no active work
      // this session) is a turn that ended without a report → ⏹.
      const wasActive = rt.cycle === "active";
      if (state?.messageId) {
        // Drop this holder's count first, then let the SHARED total decide:
        // a chat still held by another seat keeps its message.
        const next = rt.setHolder(state, 0, rt.now());
        await rt.writeRecord(next);
        if (totalHeld(next.holders) > 0) {
          rt.cycle = "resolved";
          rt.active = 0;
          return {
            resolved: false,
            alreadyResolved: false,
            active: rt.active,
            reason: "other-holders",
          };
        }
      }
      rt.cycle = "resolved";
      rt.active = 0;
      const r = await resolveIndicator(
        rt,
        wire,
        tracker,
        wasActive ? rt.pendingKind : "no-report",
        state,
      );
      return {
        resolved: true,
        alreadyResolved: false,
        active: rt.active,
        reason: "resolved",
        doneEdited: r.doneEdited,
        terminalEdited: r.terminalEdited,
        error: r.error,
      };
    },
  };

  return tracker;
}
