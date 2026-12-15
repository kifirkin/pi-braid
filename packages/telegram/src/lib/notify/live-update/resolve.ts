/**
 * Terminal resolution of the LIVE-UPDATE tracked message: re-pinning an
 * existing record, the done/terminal edits, and the separate final summary.
 */

import { currentIdentityLine } from "../../identity.js";
import {
  clearAgentDeliveredMessage,
  wasAgentDeliveredMessage,
} from "../agent-delivery.js";
import type { SendChunksResult } from "../../format.js";
import {
  TRACKED_DONE_TEXT,
  TRACKED_DONE_TEXT_REPORT_SENT,
  TRACKED_TERMINAL_TEXT,
  totalHeld,
  trackedStartText,
} from "./state.js";
import type { LiveUpdateRuntime, LiveUpdateWire } from "./runtime.js";
import type {
  LiveUpdateCraftRich,
  LiveUpdateEndKind,
  LiveUpdateFinishOutcome,
  LiveUpdateStartOutcome,
  LiveUpdateState,
  LiveUpdateTerminateOutcome,
  LiveUpdateTracker,
} from "./types.js";

/** Re-pin an existing message this chat already owns. */
export async function reuseTracked(
  rt: LiveUpdateRuntime,
  wire: LiveUpdateWire,
  state: LiveUpdateState,
  count: number,
  at: number,
): Promise<LiveUpdateStartOutcome> {
  // The label belongs to the record, so a seat touching a record written
  // before labels existed stamps its own line once and keeps it thereafter.
  const line = state.identity ?? currentIdentityLine();
  const next = { ...rt.setHolder(state, count, at), identity: line };
  await rt.writeRecord(next);
  // The visible count is the number of SEATS sharing the chat, not the
  // number of queued units: one seat with three queued messages is still
  // one worker behind one message, and the owner's complaint was two
  // sessions, not two tasks.
  const seats = Object.keys(next.holders ?? {}).length;
  // The label costs room inside the wire cap; keep the status line inside it.
  const room = Math.max(1, rt.maxTextLen - line.length - 1);
  const body = rt.planTracked(trackedStartText(seats), line, room);
  // Re-pin only when the line actually changes: a repeated begin() on the
  // same seat must not edit the message again.
  if (body !== undefined && body !== state.text && rt.limiter.try(at)) {
    const ok = await wire.editTracked(next, body);
    if (ok) await rt.writeRecord({ ...next, text: body });
  }
  return { started: true, reused: true, messageId: next.messageId };
}

/**
 * Resolve the indicator to the honest terminal state for `kind`. Shared by
 * end() (the chat's last unit), finish()/terminate() (direct calls) and
 * settle() (forced). Assumes THIS holder already dropped to zero and no
 * other holder is left.
 */
export async function resolveIndicator(
  rt: LiveUpdateRuntime,
  wire: LiveUpdateWire,
  tracker: LiveUpdateTracker,
  kind: LiveUpdateEndKind,
  state: LiveUpdateState | undefined,
): Promise<{
  doneEdited: boolean;
  summarySent: boolean;
  terminalEdited: boolean;
  error?: string;
}> {
  if (kind === "no-report") {
    const out = await tracker.terminate();
    return {
      doneEdited: false,
      summarySent: false,
      terminalEdited: out.terminalEdited,
      error: out.error,
    };
  }
  // Suppress the auto summary when the agent already delivered an explicit
  // report this turn (telegram_send marked the flag). Read-then-clear here —
  // this is the single boundary both end() and settle() resolve through.
  const suppressSummary = wasAgentDeliveredMessage();
  clearAgentDeliveredMessage();
  if (!state?.messageId) {
    await rt.clearTracked();
    return { doneEdited: false, summarySent: false, terminalEdited: false };
  }
  const doneBody = rt.planTracked(
    suppressSummary ? TRACKED_DONE_TEXT_REPORT_SENT : TRACKED_DONE_TEXT,
    state?.identity,
  );
  const done =
    doneBody !== undefined ? await wire.editTracked(state, doneBody) : false;
  const summary = suppressSummary
    ? null
    : await wire.deliverSummary(state, rt.lastResultText, rt.lastCraftRich);
  await rt.clearTracked();
  const completed = done || (summary ? summarySentOk(summary) : true);
  return {
    doneEdited: done,
    summarySent: summary?.ok ?? false,
    terminalEdited: false,
    ...(completed ? {} : { error: "done-edit and summary send both failed" }),
  };
}

export async function finishTracked(
  rt: LiveUpdateRuntime,
  wire: LiveUpdateWire,
  {
    resultText,
    craftRich,
    suppressSummary = false,
  }: {
    resultText: string;
    craftRich?: LiveUpdateCraftRich;
    suppressSummary?: boolean;
  },
): Promise<LiveUpdateFinishOutcome> {
  const state = await rt.readRecord();
  if (!state?.messageId) {
    // Nothing tracked (the pin never landed): there is no message to edit
    // to ✅, but the report the turn produced is still owed to the owner.
    rt.active = 0;
    rt.cycle = "resolved";
    const summary = suppressSummary
      ? null
      : await wire.deliverSummary(
          { messageId: 0, chatId: rt.chatIdOf(), startedAt: rt.now() },
          resultText,
          craftRich,
        );
    await rt.clearTracked();
    return {
      completed: true,
      doneEdited: false,
      summarySent: summary?.ok ?? false,
      summaryChunks: summary?.total ?? 0,
    };
  }
  // This holder is done: drop its count, then let the SHARED record decide
  // whether the chat's message resolves. Another seat still working keeps
  // the message pinned ("Working…"), which is the whole point of keying it
  // by chat.
  const at = rt.now();
  const released = rt.setHolder(state, 0, at);
  await rt.writeRecord(released);
  rt.active = 0;
  rt.cycle = "resolved";
  const total = totalHeld(released.holders);
  if (total > 0) {
    rt.log(
      "info",
      `live-update: this holder is done; ${total} unit(s) still in flight on this chat — message stays pinned`,
    );
    return {
      completed: false,
      doneEdited: false,
      summarySent: false,
      deferred: true,
    };
  }
  const doneBody = rt.planTracked(
    suppressSummary ? TRACKED_DONE_TEXT_REPORT_SENT : TRACKED_DONE_TEXT,
    state.identity,
  );
  let doneEdited = false;
  if (doneBody !== undefined)
    doneEdited = await wire.editTracked(state, doneBody);
  const summary = suppressSummary
    ? null
    : await wire.deliverSummary(state, resultText, craftRich);
  await rt.clearTracked();
  const completed = doneEdited || (summary ? summarySentOk(summary) : true);
  return {
    completed,
    doneEdited,
    summarySent: summary?.ok ?? false,
    summaryChunks: summary?.total ?? 0,
    ...(completed ? {} : { error: "done-edit and summary send both failed" }),
  };
}

export async function terminateTracked(
  rt: LiveUpdateRuntime,
  wire: LiveUpdateWire,
): Promise<LiveUpdateTerminateOutcome> {
  const state = await rt.readRecord();
  if (!state?.messageId) {
    await rt.clearTracked();
    rt.active = 0;
    return { terminated: true, terminalEdited: false };
  }
  const at = rt.now();
  const released = rt.setHolder(state, 0, at);
  await rt.writeRecord(released);
  rt.active = 0;
  rt.cycle = "resolved";
  const total = totalHeld(released.holders);
  if (total > 0) {
    // A terminal turn on ONE holder is not a terminal turn for the chat:
    // the other seat is still working behind this message.
    return { terminated: false, terminalEdited: false };
  }
  const body = rt.planTracked(TRACKED_TERMINAL_TEXT, state.identity);
  const terminalEdited =
    body !== undefined ? await wire.editTracked(state, body) : false;
  await rt.clearTracked();
  return { terminated: true, terminalEdited };
}

export function summarySentOk(summary: SendChunksResult): boolean {
  return summary.ok && summary.sent > 0;
}
