/**
 * Decision-button callback routing through the real poller: dec: taps
 * become decision whispers, control and unknown taps stay control.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";

import telegramExtension from "../dist/index.js";
import {
  BOT_TOKEN,
  OWNER_ID,
  jsonResponse,
  makeCallbackUpdate,
  makeFakeFetch,
  makeUpdatesServer,
  sendMessageResult,
} from "./fixtures.mjs";
import { sleep, waitForJson } from "./helpers/poll.mjs";
import {
  withEnv,
  makeFakePi,
  tmpStateFile,
  waitForPollerEffect,
} from "./index-helpers.mjs";

export function registerCallbackRoutingTests() {
  // ── Decision-button tap routing (callback_query through the real poller) ────
  // A `dec:` tap is acknowledged and delivered to the agent through the SAME
  // inbound path as a text message; control taps and unknown data keep the
  // pause handler's path. These drive the real singleton poller (enabled via
  // telegram_poller), so the routing seam in handleCallbackQuery is exercised
  // end to end, not just unit-stubbed.

  test("callback routing: a dec: tap is answered and delivered as a [decision] whisper message", async () => {
    const pi = makeFakePi();
    const answered = [];
    const decisionData = "dec:tok1:a";
    const replyMarkup = {
      inline_keyboard: [[{ text: "Option A", callback_data: decisionData }]],
    };
    const updates = makeUpdatesServer([
      makeCallbackUpdate(201, decisionData, { replyMarkup }),
    ]);
    const fetchFn = makeFakeFetch(async (url, init) => {
      if (url.includes("getUpdates")) return updates(url, init);
      if (url.includes("answerCallbackQuery")) {
        answered.push(JSON.parse(init.body));
        return jsonResponse({ ok: true, result: true });
      }
      return jsonResponse(sendMessageResult(700));
    });
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_ALLOWED_USERS: String(OWNER_ID),
        TELEGRAM_ALLOWED_USERS: undefined,
        BRAID_TG_CHAT_ID: undefined,
        TELEGRAM_CHAT_ID: undefined,
        BRAID_TG_STATE_FILE: tmpStateFile("dec-routing"),
        TELEGRAM_STATE_FILE: undefined,
        BRAID_TG_POLL_INTERVAL_MS: undefined,
        BRAID_TG_COALESCE_WINDOW_MS: "0",
        TELEGRAM_COALESCE_WINDOW_MS: undefined,
        BRAID_TG_LIVE_UPDATE_ENABLED: "0",
        TELEGRAM_LIVE_UPDATE_ENABLED: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    try {
      const pollerTool = pi.tools.find((t) => t.name === "telegram_poller");
      const r = await pollerTool.execute(
        "id",
        { action: "enable" },
        undefined,
        undefined,
      );
      assert.equal(r.details.running, true, r.details.error ?? "poller state");

      await waitForPollerEffect(
        "the decision message was never delivered",
        () => pi.messages.length >= 1,
        4000,
      );
      const [content, options] = pi.messages[0];
      assert.equal(options?.deliverAs, "steer");
      assert.match(content, /^\[braid-whisper - telegram/);
      assert.ok(
        content.includes("[decision] tok1 → Option A (a)"),
        `decision body expected, got: ${content}`,
      );

      await waitForPollerEffect(
        "the tap was never answered",
        () => answered.length >= 1,
        2000,
      );
      assert.equal(answered[0].callback_query_id, "cq-201");
      assert.equal(answered[0].text, "✓ Option A");
    } finally {
      pi.emit("session_shutdown");
      await sleep(50);
    }
  });

  test("callback routing: a pause tap still hits the pause handler (state persisted, no turn)", async () => {
    const pi = makeFakePi();
    const home = join(
      tmpdir(),
      `tg-pause-home-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    const pauseStateFile = join(
      home,
      ".pi",
      "agent",
      "braid",
      "telegram",
      "pause-state.json",
    );
    const answered = [];
    const updates = makeUpdatesServer([makeCallbackUpdate(211, "pause")]);
    const fetchFn = makeFakeFetch(async (url, init) => {
      if (url.includes("getUpdates")) return updates(url, init);
      if (url.includes("answerCallbackQuery")) {
        answered.push(JSON.parse(init.body));
        return jsonResponse({ ok: true, result: true });
      }
      return jsonResponse(sendMessageResult(701));
    });
    await withEnv(
      {
        HOME: home,
        BRAID_HOME: undefined,
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_ALLOWED_USERS: String(OWNER_ID),
        TELEGRAM_ALLOWED_USERS: undefined,
        BRAID_TG_CHAT_ID: undefined,
        TELEGRAM_CHAT_ID: undefined,
        BRAID_TG_STATE_FILE: tmpStateFile("pause-tap"),
        TELEGRAM_STATE_FILE: undefined,
        BRAID_TG_POLL_INTERVAL_MS: undefined,
        BRAID_TG_COALESCE_WINDOW_MS: "0",
        TELEGRAM_COALESCE_WINDOW_MS: undefined,
        BRAID_TG_LIVE_UPDATE_ENABLED: "0",
        TELEGRAM_LIVE_UPDATE_ENABLED: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    try {
      const pollerTool = pi.tools.find((t) => t.name === "telegram_poller");
      const r = await pollerTool.execute(
        "id",
        { action: "enable" },
        undefined,
        undefined,
      );
      assert.equal(r.details.running, true, r.details.error ?? "poller state");

      // The pause handler persists the flag under the braid root (BRAID_HOME
      // unset → the HOME-scoped braid home) and answers the tap; a control tap
      // never becomes a user message.
      const state = await waitForJson(
        pauseStateFile,
        (parsed) => parsed.paused === true,
        4000,
      );
      assert.equal(state.paused, true);
      await waitForPollerEffect(
        "the tap was never answered",
        () => answered.length >= 1,
        2000,
      );
      assert.match(answered[0].text, /paused/i);
      assert.equal(
        pi.messages.length,
        0,
        "a control tap must not start a turn",
      );
    } finally {
      pi.emit("session_shutdown");
      await sleep(50);
    }
  });

  test("callback routing: unknown callback data is answered by the control handler and does not crash", async () => {
    const pi = makeFakePi();
    const answered = [];
    const updates = makeUpdatesServer([makeCallbackUpdate(221, "nonsense")]);
    const fetchFn = makeFakeFetch(async (url, init) => {
      if (url.includes("getUpdates")) return updates(url, init);
      if (url.includes("answerCallbackQuery")) {
        answered.push(JSON.parse(init.body));
        return jsonResponse({ ok: true, result: true });
      }
      return jsonResponse(sendMessageResult(702));
    });
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_ALLOWED_USERS: String(OWNER_ID),
        TELEGRAM_ALLOWED_USERS: undefined,
        BRAID_TG_CHAT_ID: undefined,
        TELEGRAM_CHAT_ID: undefined,
        BRAID_TG_STATE_FILE: tmpStateFile("unknown-tap"),
        TELEGRAM_STATE_FILE: undefined,
        BRAID_TG_POLL_INTERVAL_MS: undefined,
        BRAID_TG_COALESCE_WINDOW_MS: "0",
        TELEGRAM_COALESCE_WINDOW_MS: undefined,
        BRAID_TG_LIVE_UPDATE_ENABLED: "0",
        TELEGRAM_LIVE_UPDATE_ENABLED: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    try {
      const pollerTool = pi.tools.find((t) => t.name === "telegram_poller");
      const r = await pollerTool.execute(
        "id",
        { action: "enable" },
        undefined,
        undefined,
      );
      assert.equal(r.details.running, true, r.details.error ?? "poller state");

      await waitForPollerEffect(
        "the tap was never answered",
        () => answered.length >= 1,
        4000,
      );
      assert.match(answered[0].text, /Unknown action: nonsense/);
      assert.equal(
        pi.messages.length,
        0,
        "an unknown tap must not become a user message",
      );
    } finally {
      pi.emit("session_shutdown");
      await sleep(50);
    }
  });
}
