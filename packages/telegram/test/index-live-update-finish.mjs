/**
 * Live-update finish path: the Done edit, the final summary send and the
 * trailing-tool-call turn that keeps the indicator open.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import telegramExtension from "../dist/index.js";
import {
  BOT_TOKEN,
  OWNER_CHAT_ID,
  OWNER_ID,
  jsonResponse,
  makeFakeFetch,
  makeUpdate,
  makeUpdatesServer,
  sendMessageResult,
  wire,
} from "./fixtures.mjs";
import { sleep, waitForJson } from "./helpers/poll.mjs";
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

export function registerLiveUpdateFinishTests() {
  test("factory: BRAID_TG_LIVE_UPDATE_ENABLED=1 pins a Working… tracked message on inbound, then finish() edits to Done + sends a final summary", async () => {
    const pi = makeFakePi();
    const liveStateFile = tmpStateFile("live-on");
    const updates = [makeUpdate(13, { text: "run the report" })];
    const updatesHandler = makeUpdatesServer(updates);
    const sent = [];
    const edited = [];
    const fetchFn = makeFakeFetch(async (url, init) => {
      if (url.includes("sendMessage")) {
        const body = JSON.parse(init.body);
        sent.push(body);
        return jsonResponse(sendMessageResult(5000));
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
        BRAID_HOME: freshControlRoot("live-on"),
        BRAID_TG_STATE_FILE: tmpStateFile("live-on-offset"),
        TELEGRAM_STATE_FILE: undefined,
        BRAID_TG_LIVE_UPDATE_ENABLED: "1",
        TELEGRAM_LIVE_UPDATE_ENABLED: undefined,
        BRAID_TG_LIVE_UPDATE_STATE_FILE: liveStateFile,
        TELEGRAM_LIVE_UPDATE_STATE_FILE: undefined,
        BRAID_TG_NOTIFY_ENABLED: undefined,
        TELEGRAM_NOTIFY_ENABLED: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    try {
      // Live-update finish listener registered (notify is off — this is live-update's).
      assert.equal(
        pi.handlers.has("turn_end"),
        true,
        "live-update registers the turn_end finish listener",
      );

      // Inbound owner message → live-update start() sends the tracked message.
      // sent[0] is the boot control keyboard (poller-start seam); sent[1] is the
      // tracked Working… message pinned by live-update.
      await waitForPollerEffect(
        "the tracked message or the delivery never appeared",
        () => sent.length >= 2 && pi.messages.length >= 1,
        3000,
      );
      assert.equal(
        sent.length,
        2,
        "boot control keyboard + tracked Working… message",
      );
      assert.ok(
        sent[0].reply_markup,
        "sent[0] is the control keyboard (reply_markup)",
      );
      assert.equal(sent[1].chat_id, String(OWNER_CHAT_ID));
      assert.equal(sent[1].text, wire(TRACKED_START_TEXT));
      await waitForTrackedRecord(liveStateFile);

      // Steer delivery still intact.
      const [, options] = pi.messages[0];
      assert.equal(options?.deliverAs, "steer");

      // turn_end with a completed answer → finish(): edit tracked → Done, then summary.
      const doneEvent = {
        type: "turn_end",
        turnIndex: 1,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "The report is ready." }],
          stopReason: "stop",
        },
        toolResults: [],
      };
      for (const fn of pi.handlers.get("turn_end") ?? [])
        await fn(doneEvent, undefined);

      assert.equal(edited.length, 1, "tracked message edited once (to Done)");
      assert.equal(edited[0].message_id, 5000);
      assert.equal(edited[0].text, wire(TRACKED_DONE_TEXT));
      assert.equal(
        sent.length,
        3,
        "control keyboard + Working… + final summary",
      );
      assert.equal(
        sent[2].text,
        wire("The report is ready."),
        "raw final answer sent (no craft ctx in test)",
      );
      assert.equal(sent[2].chat_id, String(OWNER_CHAT_ID));

      // Tracked message is done — the state file is cleared after finish.
      assert.deepEqual(JSON.parse(readFileSync(liveStateFile, "utf8")), {
        messageId: 0,
        chatId: 0,
        startedAt: 0,
      });
    } finally {
      pi.emit("session_shutdown");
      await sleep(50);
    }
  });

  test("factory: live-update finish does NOT fire on a trailing-tool-call turn (keeps the tracked message open)", async () => {
    const pi = makeFakePi();
    const liveStateFile = tmpStateFile("live-trailing");
    const updates = [makeUpdate(14, { text: "start investigating" })];
    const updatesHandler = makeUpdatesServer(updates);
    const sent = [];
    const edited = [];
    const fetchFn = makeFakeFetch(async (url, init) => {
      if (url.includes("sendMessage")) {
        sent.push(JSON.parse(init.body));
        return jsonResponse(sendMessageResult(5001));
      }
      if (url.includes("editMessageText")) {
        edited.push(JSON.parse(init.body));
        return jsonResponse({ ok: true, result: { message_id: 5001 } });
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
        BRAID_HOME: freshControlRoot("live-trailing"),
        BRAID_TG_STATE_FILE: tmpStateFile("live-trailing-offset"),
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
        "boot control keyboard + tracked message pinned",
      );
      assert.equal(sent[1].text, wire(TRACKED_START_TEXT));
      await waitForTrackedRecord(liveStateFile);

      const trailingEvent = {
        type: "turn_end",
        turnIndex: 2,
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Let me check the logs." },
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
        "trailing-tool turn does NOT finish the tracked message",
      );
      assert.equal(
        sent.length,
        2,
        "no summary sent (only control keyboard + Working…)",
      );
      // The persisted id comes from start()'s async write; poll for it.
      const persisted = await waitForJson(
        liveStateFile,
        (state) => state.messageId === 5001,
        3000,
      );
      assert.equal(
        persisted.messageId,
        5001,
        "tracked state intact after a toolUse turn → indicator STAYS active (§5b-2)",
      );
    } finally {
      pi.emit("session_shutdown");
      await sleep(50);
    }
  });
}
