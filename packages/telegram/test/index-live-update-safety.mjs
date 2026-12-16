/**
 * Never-freeze safety net: the agent_settled boundary resolves a pinned
 * indicator, and two inbound messages share one refcounted Working message.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import telegramExtension from "../dist/index.js";
import {
  BOT_TOKEN,
  OWNER_CHAT_ID,
  OWNER_ID,
  getUpdatesResult,
  jsonResponse,
  makeFakeFetch,
  makeUpdate,
  makeUpdatesServer,
  sendMessageResult,
  wire,
} from "./fixtures.mjs";
import { sleep, waitFor, waitForJson } from "./helpers/poll.mjs";
import {
  TRACKED_START_TEXT,
  TRACKED_DONE_TEXT,
} from "../dist/lib/notify/live-update.js";
import {
  withEnv,
  makeFakePi,
  tmpStateFile,
  freshControlRoot,
  waitForPollerEffect,
  waitForTrackedRecord,
} from "./index-helpers.mjs";

export function registerLiveUpdateSafetyTests() {
  // ── NEVER-freeze safety-net (owner report: "⚙️ Working…" froze) ─────────────
  // The indicator is gated on an ACTIVE-WORK refcount and, when the run settles
  // idle with the indicator still pinned (the agent ended its turn WITHOUT a
  // clean completion mapping / finalize path), the agent_settled boundary force-
  // resolves it to an honest terminal state. Prove the freeze: pre-fix, the
  // agent_settled handler only flushes queued inbound — a pinned Working… after
  // a toolUse turn-end is never completed.

  test("factory: indicator NEVER freezes — inbound pinned, no completion event, agent_settled forces ✅ Done (owner report)", async () => {
    const pi = makeFakePi();
    const liveStateFile = tmpStateFile("live-settle");
    const updates = [makeUpdate(30, { text: "do the long thing" })];
    const updatesHandler = makeUpdatesServer(updates);
    const sent = [];
    const edited = [];
    const fetchFn = makeFakeFetch(async (url, init) => {
      if (url.includes("sendMessage")) {
        sent.push(JSON.parse(init.body));
        return jsonResponse(sendMessageResult(9002));
      }
      if (url.includes("editMessageText")) {
        const body = JSON.parse(init.body);
        edited.push(body);
        return jsonResponse({
          ok: true,
          result: { message_id: body.message_id },
        });
      }
      return updatesHandler(url);
    });
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_CHAT_ID: String(OWNER_CHAT_ID),
        TELEGRAM_CHAT_ID: undefined,
        BRAID_TG_ALLOWED_USERS: String(OWNER_ID),
        TELEGRAM_ALLOWED_USERS: undefined,
        BRAID_TG_POLL_ENABLED: "1",
        TELEGRAM_POLL_ENABLED: undefined,
        BRAID_TG_COALESCE_WINDOW_MS: "30",
        TELEGRAM_COALESCE_WINDOW_MS: undefined,
        BRAID_TG_POLL_DISABLED: undefined,
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_HOME: freshControlRoot("live-settle"),
        BRAID_TG_STATE_FILE: tmpStateFile("live-settle-offset"),
        TELEGRAM_STATE_FILE: undefined,
        BRAID_TG_LIVE_UPDATE_ENABLED: "1",
        TELEGRAM_LIVE_UPDATE_ENABLED: undefined,
        BRAID_TG_LIVE_UPDATE_STATE_FILE: liveStateFile,
        TELEGRAM_LIVE_UPDATE_STATE_FILE: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    try {
      // sent[0] = boot control keyboard (poller-start seam); sent[1] = tracked Working….
      await waitForPollerEffect(
        "the control message + tracked indicator never appeared",
        () => sent.length >= 2,
        3000,
      );
      assert.equal(
        sent.length,
        2,
        "boot control keyboard + tracked Working… pinned",
      );
      assert.ok(sent[0].reply_markup, "sent[0] is the control keyboard");
      assert.equal(sent[1].text, wire(TRACKED_START_TEXT));
      await waitForTrackedRecord(liveStateFile);

      // The agent's turn ends WITHOUT a clean completion mapping: a toolUse turn
      // (work would continue) is the last event, no completed-answer turn_end
      // ever fires. Pre-fix: the indicator is frozen at Working….
      const trailingEvent = {
        type: "turn_end",
        turnIndex: 1,
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "let me check" },
            { type: "toolCall", id: "t1", name: "grep", arguments: {} },
          ],
          stopReason: "toolUse",
        },
        toolResults: [],
      };
      for (const fn of pi.handlers.get("turn_end") ?? [])
        await fn(trailingEvent, undefined);
      assert.equal(
        edited.length,
        0,
        "pre-fix: toolUse alone never completes the indicator",
      );
      // start()'s write may still be in flight — poll for the pinned id.
      const pinnedState = await waitForJson(
        liveStateFile,
        (state) => state.messageId === 9002,
        3000,
      );
      assert.equal(
        pinnedState.messageId,
        9002,
        "pre-fix: pinned message still active (frozen at Working…)",
      );

      // The run settles idle (no queued inbound, no continuation) — the
      // safety-net must force the honest completion.
      for (const fn of pi.handlers.get("agent_settled") ?? []) fn();
      await waitFor(() => edited.length >= 1, 3000);

      assert.equal(
        edited.length,
        1,
        "settled boundary forced the done-edit — NEVER freezes",
      );
      assert.equal(edited[0].message_id, 9002);
      assert.equal(
        edited[0].text,
        wire(TRACKED_DONE_TEXT),
        "forced to ✅ Done, not left at Working…",
      );
      // settle()'s forced resolve edits first, then clears the state file —
      // poll until the clear lands instead of reading between the two.
      const clearedState = await waitForJson(
        liveStateFile,
        (state) =>
          state.messageId === 0 && state.chatId === 0 && state.startedAt === 0,
        3000,
      );
      assert.deepEqual(
        clearedState,
        { messageId: 0, chatId: 0, startedAt: 0 },
        "state cleared after the forced resolve — no resurrectable Working…",
      );
    } finally {
      pi.emit("session_shutdown");
      await sleep(50);
    }
  });

  test("factory: two inbound messages → ONE Working tracked message, resolved only after BOTH units complete (refcount)", async () => {
    const pi = makeFakePi();
    const liveStateFile = tmpStateFile("live-refcount");
    let releaseSecond = false;
    const sent = [];
    const edited = [];
    let seq = 6000;
    const firstMsg = makeUpdate(40, { text: "first task" });
    const fetchFn = makeFakeFetch(async (url, init) => {
      if (url.includes("sendMessage")) {
        sent.push(JSON.parse(init.body));
        return jsonResponse(sendMessageResult(++seq));
      }
      if (url.includes("editMessageText")) {
        const body = JSON.parse(init.body);
        edited.push(body);
        return jsonResponse({
          ok: true,
          result: { message_id: body.message_id },
        });
      }
      // getUpdates: message 40, then 41 once released (offset-aware).
      const batch = [firstMsg];
      if (releaseSecond) batch.push(makeUpdate(41, { text: "second task" }));
      const offset = Number(new URL(url).searchParams.get("offset") ?? 0);
      const available = batch
        .filter((u) => u.update_id >= offset)
        .sort((a, b) => a.update_id - b.update_id);
      return jsonResponse(getUpdatesResult(available));
    });
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_CHAT_ID: String(OWNER_CHAT_ID),
        TELEGRAM_CHAT_ID: undefined,
        BRAID_TG_ALLOWED_USERS: String(OWNER_ID),
        TELEGRAM_ALLOWED_USERS: undefined,
        BRAID_TG_POLL_ENABLED: "1",
        TELEGRAM_POLL_ENABLED: undefined,
        BRAID_TG_COALESCE_WINDOW_MS: "30",
        TELEGRAM_COALESCE_WINDOW_MS: undefined,
        BRAID_TG_POLL_DISABLED: undefined,
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_HOME: freshControlRoot("live-refcount"),
        BRAID_TG_STATE_FILE: tmpStateFile("live-refcount-offset"),
        TELEGRAM_STATE_FILE: undefined,
        BRAID_TG_LIVE_UPDATE_ENABLED: "1",
        TELEGRAM_LIVE_UPDATE_ENABLED: undefined,
        BRAID_TG_LIVE_UPDATE_STATE_FILE: liveStateFile,
        TELEGRAM_LIVE_UPDATE_STATE_FILE: undefined,
        BRAID_TG_POLL_INTERVAL_MS: "200",
        TELEGRAM_POLL_INTERVAL_MS: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    try {
      // sent[0] = boot control keyboard (poller-start seam); sent[1] = the single Working….
      await waitForPollerEffect(
        "the control message + tracked indicator never appeared",
        () => sent.length >= 2,
        3000,
      );
      assert.equal(
        sent.length,
        2,
        "boot control keyboard + ONE Working… pinned for the first inbound",
      );
      assert.ok(sent[0].reply_markup, "sent[0] is the control keyboard");
      assert.equal(sent[1].text, wire(TRACKED_START_TEXT));
      // start() persists the tracked id asynchronously after the send lands.
      const persisted = await waitForJson(
        liveStateFile,
        (state) => state.messageId === 6002,
        3000,
      );
      assert.equal(persisted.messageId, 6002);

      // Second inbound arrives while the first is still active → it reuses the
      // SAME pinned message (no duplicate Working…); the refcount is now 2.
      releaseSecond = true;
      await waitForPollerEffect(
        "the second owner message was never delivered",
        () => pi.messages.length >= 2,
        3000,
      );
      await sleep(50); // let the reuse-path begin() settle through the poller

      // First unit completes → one of two down — the indicator MUST stay active.
      const doneEvent1 = {
        type: "turn_end",
        turnIndex: 1,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "first done" }],
          stopReason: "stop",
        },
        toolResults: [],
      };
      for (const fn of pi.handlers.get("turn_end") ?? [])
        await fn(doneEvent1, undefined);
      assert.equal(
        edited.length,
        0,
        "one of two units still active → indicator stays Working…",
      );
      assert.equal(
        JSON.parse(readFileSync(liveStateFile, "utf8")).messageId,
        6002,
        "not resolved while a second unit is in flight",
      );

      // Second unit completes → last one → 1→0 resolves to ✅ Done + summary.
      const doneEvent2 = {
        type: "turn_end",
        turnIndex: 2,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "second done" }],
          stopReason: "stop",
        },
        toolResults: [],
      };
      for (const fn of pi.handlers.get("turn_end") ?? [])
        await fn(doneEvent2, undefined);

      assert.equal(edited.length, 1, "resolved only after BOTH units complete");
      assert.equal(edited[0].text, wire(TRACKED_DONE_TEXT));
      assert.equal(
        sent.length,
        3,
        "control keyboard + Working… (1 send) + final summary — no duplicate Working…",
      );
      assert.equal(
        sent[2].text,
        wire("second done"),
        "last completed unit's answer is the summary",
      );
      assert.deepEqual(
        JSON.parse(readFileSync(liveStateFile, "utf8")),
        { messageId: 0, chatId: 0, startedAt: 0 },
        "state cleared after the refcount reached 0",
      );
    } finally {
      pi.emit("session_shutdown");
      await sleep(50);
    }
  });
}
