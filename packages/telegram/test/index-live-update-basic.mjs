/**
 * Live-update flags, the opt-out path and the default-on turn_end
 * listener with the tracked Working message.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import telegramExtension, {
  env,
  ENV_LIVE_UPDATE_ENABLED,
  ENV_LIVE_UPDATE_MAX_PER_MIN,
  ENV_LIVE_UPDATE_STATE_FILE,
} from "../dist/index.js";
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
import { TRACKED_START_TEXT } from "../dist/lib/notify/live-update.js";
import {
  withEnv,
  makeFakePi,
  tmpStateFile,
  freshControlRoot,
  waitForPollerEffect,
} from "./index-helpers.mjs";

export function registerLiveUpdateBasicTests() {
  // ── Live-update tracked message ─────────────────────────────────────────────

  test("env alias: live-update flags resolve (BRAID_TG_LIVE_UPDATE_* canonical, TELEGRAM_* fallback)", () => {
    withEnv(
      {
        BRAID_TG_LIVE_UPDATE_ENABLED: undefined,
        TELEGRAM_LIVE_UPDATE_ENABLED: "1",
      },
      () => {
        assert.equal(env(ENV_LIVE_UPDATE_ENABLED), "1"); // alias fallback
      },
    );
    withEnv(
      {
        BRAID_TG_LIVE_UPDATE_ENABLED: "1",
        TELEGRAM_LIVE_UPDATE_ENABLED: undefined,
      },
      () => {
        assert.equal(env(ENV_LIVE_UPDATE_ENABLED), "1");
      },
    );
    withEnv(
      {
        BRAID_TG_LIVE_UPDATE_ENABLED: "true",
        TELEGRAM_LIVE_UPDATE_ENABLED: "1",
      },
      () => {
        assert.equal(env(ENV_LIVE_UPDATE_ENABLED), "true"); // canonical trumps alias
      },
    );
    withEnv(
      {
        BRAID_TG_LIVE_UPDATE_ENABLED: undefined,
        TELEGRAM_LIVE_UPDATE_ENABLED: undefined,
      },
      () => {
        assert.equal(env(ENV_LIVE_UPDATE_ENABLED), undefined);
      },
    );
    withEnv(
      {
        BRAID_TG_LIVE_UPDATE_MAX_PER_MIN: "2",
        TELEGRAM_LIVE_UPDATE_MAX_PER_MIN: "9",
      },
      () => {
        assert.equal(env(ENV_LIVE_UPDATE_MAX_PER_MIN), "2");
      },
    );
    withEnv(
      {
        BRAID_TG_LIVE_UPDATE_MAX_PER_MIN: undefined,
        TELEGRAM_LIVE_UPDATE_MAX_PER_MIN: "9",
      },
      () => {
        assert.equal(env(ENV_LIVE_UPDATE_MAX_PER_MIN), "9");
      },
    );
    withEnv(
      {
        BRAID_TG_LIVE_UPDATE_STATE_FILE: "/tmp/x.json",
        TELEGRAM_LIVE_UPDATE_STATE_FILE: undefined,
      },
      () => {
        assert.equal(env(ENV_LIVE_UPDATE_STATE_FILE), "/tmp/x.json");
      },
    );
  });

  test("factory: BRAID_TG_LIVE_UPDATE_ENABLED=0 disables live-update — no turn_end finish listener, inbound owner messages do NOT pin a tracked message", async () => {
    const pi = makeFakePi();
    const updates = [makeUpdate(12, { text: "do the thing" })];
    const updatesHandler = makeUpdatesServer(updates);
    const sent = [];
    const fetchFn = makeFakeFetch(async (url, init) => {
      if (url.includes("sendMessage")) {
        sent.push(JSON.parse(init.body));
        return jsonResponse(sendMessageResult(1));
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
        BRAID_HOME: freshControlRoot("live-off"),
        BRAID_TG_STATE_FILE: tmpStateFile("live-off"),
        TELEGRAM_STATE_FILE: undefined,
        BRAID_TG_LIVE_UPDATE_ENABLED: "0",
        TELEGRAM_LIVE_UPDATE_ENABLED: undefined,
        BRAID_TG_NOTIFY_ENABLED: undefined,
        TELEGRAM_NOTIFY_ENABLED: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    try {
      await waitForPollerEffect(
        "the owner message was never delivered",
        () => pi.messages.length >= 1,
        3000,
      );
      assert.equal(
        pi.messages.length,
        1,
        "owner message still delivered normally",
      );
      // Live-update off: the ONLY outbound is the boot control-keyboard placement
      // (poller-start seam) — there must be no tracked Working… send.
      assert.equal(
        sent.length,
        1,
        "one send — the boot control keyboard, nothing else",
      );
      assert.ok(
        sent[0].reply_markup,
        "that send carries the control keyboard (reply_markup)",
      );
      assert.notEqual(
        sent[0].text,
        TRACKED_START_TEXT,
        "no tracked message when live-update is disabled (=0)",
      );
      assert.equal(
        pi.handlers.has("turn_end"),
        false,
        "no turn_end listener (live-update off + notify off)",
      );
    } finally {
      pi.emit("session_shutdown");
      await sleep(50);
    }
  });

  test("factory: live-update default-ON — no flags => turn_end finish listener registered + inbound owner message pins a tracked message", async () => {
    const pi = makeFakePi();
    const liveStateFile = tmpStateFile("live-default-on");
    const updates = [makeUpdate(19, { text: "default on" })];
    const updatesHandler = makeUpdatesServer(updates);
    const sent = [];
    const fetchFn = makeFakeFetch(async (url, init) => {
      if (url.includes("sendMessage")) {
        const body = JSON.parse(init.body);
        sent.push(body);
        return jsonResponse(sendMessageResult(9001));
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
        BRAID_HOME: freshControlRoot("live-default-on"),
        BRAID_TG_STATE_FILE: tmpStateFile("live-default-on-offset"),
        TELEGRAM_STATE_FILE: undefined,
        BRAID_TG_LIVE_UPDATE_ENABLED: undefined,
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
      // Default-on: the live-update turn_end finish listener is registered even
      // with NO env flags (notify stays off — this listener is live-update's).
      assert.equal(
        pi.handlers.has("turn_end"),
        true,
        "live-update default-on registers the turn_end finish listener",
      );

      // Inbound owner message → live-update start() sends the tracked message.
      // sent[0] is the boot control-keyboard placement (poller-start seam);
      // sent[1] is the tracked Working… message pinned by live-update.
      await waitForPollerEffect(
        "the tracked message or the delivery never appeared",
        () => sent.length >= 2 && pi.messages.length >= 1,
        3000,
      );
      assert.equal(
        sent.length,
        2,
        "boot control keyboard + exactly one tracked Working… message",
      );
      assert.ok(
        sent[0].reply_markup,
        "sent[0] is the control keyboard (reply_markup attached)",
      );
      assert.equal(sent[1].text, wire(TRACKED_START_TEXT));
      assert.equal(sent[1].chat_id, String(OWNER_CHAT_ID));
      // start() persists the tracked id asynchronously after the send lands;
      // poll the file rather than read it once (a mid-write read throws).
      const persisted = await waitForJson(
        liveStateFile,
        (state) => state.messageId === 9001,
        3000,
      );
      assert.equal(
        persisted.messageId,
        9001,
        "tracked message persisted by default",
      );
    } finally {
      pi.emit("session_shutdown");
      await sleep(50);
    }
  });
}
