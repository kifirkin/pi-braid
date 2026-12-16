/**
 * Poller default-off/opt-in behavior and the control-keyboard placement
 * at the poller-start seam.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";

import telegramExtension from "../dist/index.js";
import {
  BOT_TOKEN,
  OWNER_CHAT_ID,
  getUpdatesResult,
  jsonResponse,
  makeFakeFetch,
  makeUpdate,
  makeUpdatesServer,
  sendMessageResult,
} from "./fixtures.mjs";
import { sleep } from "./helpers/poll.mjs";
import {
  CONTROL_RUNNING_TEXT,
  CONTROL_PAUSED_TEXT,
} from "../dist/lib/pause-control.js";
import {
  withEnv,
  makeFakePi,
  emptyUpdatesFetch,
  tmpStateFile,
  freshControlRoot,
  waitForPollerEffect,
} from "./index-helpers.mjs";

export function registerPollerControlTests() {
  test("poller default-off: BRAID_TG_POLL_DISABLED set + token present => poller NOT started, all 3 tools still registered", async () => {
    const stateFile = tmpStateFile("disabled");
    const fetchFn = emptyUpdatesFetch();
    const pi = makeFakePi();
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_POLL_DISABLED: "1",
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_TG_STATE_FILE: stateFile,
        TELEGRAM_STATE_FILE: undefined,
        BRAID_TG_POLL_INTERVAL_MS: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    // All 3 tools registered: telegram_send, telegram_inbox, telegram_poller.
    assert.equal(pi.tools.length, 3);
    const names = pi.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "telegram_inbox",
      "telegram_poller",
      "telegram_send",
    ]);

    // Give any wrongly-started poller a chance to fire — there must be none.
    await sleep(120);
    assert.equal(fetchFn.calls.length, 0, "no getUpdates / no network calls");
    assert.equal(existsSync(stateFile), false, "no state file created");
    assert.ok(
      (pi.handlers.get("session_shutdown") ?? []).length >= 2,
      "shutdown has sink clearer + poller cleanup handlers",
    );
  });

  test("poller default-off: no flags + token present => poller NOT started (default-off), all 3 tools registered", async () => {
    const stateFile = tmpStateFile("default");
    const fetchFn = emptyUpdatesFetch();
    const pi = makeFakePi();
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_POLL_DISABLED: undefined,
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_TG_POLL_ENABLED: undefined,
        TELEGRAM_POLL_ENABLED: undefined,
        BRAID_TG_STATE_FILE: stateFile,
        TELEGRAM_STATE_FILE: undefined,
        BRAID_TG_POLL_INTERVAL_MS: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    assert.equal(pi.tools.length, 3);
    const names = pi.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "telegram_inbox",
      "telegram_poller",
      "telegram_send",
    ]);

    // Default-off: poller must NOT auto-start.
    await sleep(120);
    assert.equal(
      fetchFn.calls.length,
      0,
      "no getUpdates / default-off poller never fires",
    );
    assert.equal(
      existsSync(stateFile),
      false,
      "no state file created without a poll",
    );
  });

  test("poller opt-in: BRAID_TG_POLL_ENABLED=1 + token present => poller starts (explicit opt-in restores legacy behavior)", async () => {
    const fetchFn = emptyUpdatesFetch();
    const pi = makeFakePi();
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_POLL_ENABLED: "1",
        TELEGRAM_POLL_ENABLED: undefined,
        BRAID_TG_POLL_DISABLED: undefined,
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_TG_STATE_FILE: undefined,
        TELEGRAM_STATE_FILE: undefined,
        BRAID_TG_POLL_INTERVAL_MS: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    assert.equal(pi.tools.length, 3);
    assert.ok(pi.tools.some((t) => t.name === "telegram_send"));

    // Poller starts with explicit opt-in.
    await waitForPollerEffect(
      "the poller issued no getUpdates",
      () => fetchFn.calls.some((c) => c.url.includes("getUpdates")),
      2000,
    );
    assert.ok(
      fetchFn.calls.some((c) => c.url.includes("getUpdates")),
      "inbound long-poll engaged via explicit opt-in",
    );

    // Stop the loop so no lingering timer keeps the test process alive.
    pi.emit("session_shutdown");
    await sleep(50);
  });

  test("poller opt-in: TELEGRAM_POLL_ENABLED alias also starts the poller", async () => {
    const fetchFn = emptyUpdatesFetch();
    const pi = makeFakePi();
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_POLL_ENABLED: undefined,
        TELEGRAM_POLL_ENABLED: "1",
        BRAID_TG_POLL_DISABLED: undefined,
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_TG_STATE_FILE: undefined,
        TELEGRAM_STATE_FILE: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    assert.equal(pi.tools.length, 3);
    await waitForPollerEffect(
      "the poller issued no getUpdates",
      () => fetchFn.calls.some((c) => c.url.includes("getUpdates")),
      2000,
    );
    assert.ok(fetchFn.calls.some((c) => c.url.includes("getUpdates")));
    pi.emit("session_shutdown");
    await sleep(50);
  });

  // ── Control-keyboard placement at the poller-start seam ────────────────────
  // sendControlKeyboard is wired into the lifecycle: every poller start (env
  // auto-start at boot, /telegram enable, telegram_poller enable) reads the
  // pause flag and places the ⏸/▶️/📊 control in the owner chat. When the owner
  // chat is unknown at start (no chat-id env, no allow-list — pure first-message
  // bootstrap) placement is DEFERRED to the first owner message (one-shot).
  // These tests prove the seam actually fires with the correct chatId + a
  // keyboard whose state reflects the persisted pause flag.

  test("poller auto-start: control keyboard placed in the owner chat at boot (correct chatId + pause state)", async () => {
    const pi = makeFakePi();
    const sent = [];
    const fetchFn = makeFakeFetch(async (url, init) => {
      if (url.includes("sendMessage")) {
        sent.push(JSON.parse(init.body));
        return jsonResponse(sendMessageResult(600));
      }
      return jsonResponse(getUpdatesResult([]));
    });
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_CHAT_ID: String(OWNER_CHAT_ID),
        TELEGRAM_CHAT_ID: undefined,
        BRAID_TG_POLL_ENABLED: "1",
        TELEGRAM_POLL_ENABLED: undefined,
        BRAID_TG_POLL_DISABLED: undefined,
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_TG_LIVE_UPDATE_ENABLED: "0",
        TELEGRAM_LIVE_UPDATE_ENABLED: undefined,
        BRAID_HOME: freshControlRoot("boot"),
        BRAID_TG_STATE_FILE: tmpStateFile("ctrlkb-boot"),
        TELEGRAM_STATE_FILE: undefined,
        BRAID_TG_NOTIFY_ENABLED: undefined,
        TELEGRAM_NOTIFY_ENABLED: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    try {
      // Boot placement fires as part of the poller start — exactly one sendMessage
      // with the control keyboard (live-update off: nothing else sends).
      await waitForPollerEffect(
        "the control keyboard was never placed",
        () => sent.length >= 1,
        2000,
      );
      assert.equal(
        sent.length,
        1,
        "exactly one control keyboard placed at boot",
      );
      const body = sent[0];
      // BRAID_TG_CHAT_ID is an env string, so the placed chat_id arrives as a string.
      assert.equal(
        String(body.chat_id),
        String(OWNER_CHAT_ID),
        "control keyboard goes to the owner chat",
      );
      assert.ok(
        body.text === CONTROL_RUNNING_TEXT || body.text === CONTROL_PAUSED_TEXT,
        `status line reflects the persisted pause flag, got: ${JSON.stringify(body.text)}`,
      );
      assert.ok(
        body.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data,
        "keyboard with a control button attached",
      );
      assert.ok(
        ["pause", "resume"].includes(
          body.reply_markup.inline_keyboard[0][0].callback_data,
        ),
        "primary button is the state-changing action (⏸ Pause or ▶ Resume)",
      );
    } finally {
      pi.emit("session_shutdown");
      await sleep(50);
    }
  });

  test("/telegram enable ALSO places the control keyboard (the poller-start seam is shared)", async () => {
    const pi = makeFakePi();
    const sent = [];
    const fetchFn = makeFakeFetch(async (url, init) => {
      if (url.includes("sendMessage")) {
        sent.push(JSON.parse(init.body));
        return jsonResponse(sendMessageResult(601));
      }
      return jsonResponse(getUpdatesResult([]));
    });
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_CHAT_ID: String(OWNER_CHAT_ID),
        TELEGRAM_CHAT_ID: undefined,
        BRAID_TG_POLL_DISABLED: undefined,
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_TG_POLL_ENABLED: undefined,
        TELEGRAM_POLL_ENABLED: undefined,
        BRAID_TG_LIVE_UPDATE_ENABLED: "0",
        TELEGRAM_LIVE_UPDATE_ENABLED: undefined,
        BRAID_HOME: freshControlRoot("enable"),
        BRAID_TG_STATE_FILE: tmpStateFile("ctrlkb-enable"),
        TELEGRAM_STATE_FILE: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    try {
      // Default-off: no poller, no placement yet.
      await sleep(120);
      assert.equal(sent.length, 0, "no placement before the poller starts");

      const notifyCalls = [];
      const ctx = { ui: { notify: (m, t) => notifyCalls.push({ m, t }) } };
      await pi.commands[0].handler("enable", ctx);

      await waitForPollerEffect(
        "the control keyboard was never placed",
        () => sent.length >= 1,
        2000,
      );
      assert.equal(
        sent.length,
        1,
        "/telegram enable places the control keyboard once",
      );
      assert.equal(String(sent[0].chat_id), String(OWNER_CHAT_ID));
      assert.ok(
        sent[0].reply_markup,
        "keyboard attached on the /telegram enable placement",
      );

      // Singleton: second enable does NOT re-place (no new poller started).
      const before = sent.length;
      await pi.commands[0].handler("enable", ctx);
      await sleep(50);
      assert.equal(
        sent.length,
        before,
        "no duplicate placement for a no-op re-enable",
      );
    } finally {
      pi.emit("session_shutdown");
      await sleep(50);
    }
  });

  test("poller start with unknown owner chat defers the control keyboard to the first owner message (bootstrap, one-shot)", async () => {
    const pi = makeFakePi();
    // No BRAID_TG_CHAT_ID and no allow-list ⇒ resolveChatId() is 0 at start → the
    // placement is deferred; the first owner message captures the chat and fires it.
    // Start EMPTY so the boot-defer assertion is deterministic (no owner message
    // can race in during the initial window); the owner message is pushed later.
    const updatesHandler = makeUpdatesServer([]);
    const sent = [];
    const fetchFn = makeFakeFetch(async (url, init) => {
      if (url.includes("sendMessage")) {
        sent.push(JSON.parse(init.body));
        return jsonResponse(sendMessageResult(602));
      }
      return updatesHandler(url);
    });
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_CHAT_ID: undefined,
        TELEGRAM_CHAT_ID: undefined,
        BRAID_TG_ALLOWED_USERS: undefined,
        TELEGRAM_ALLOWED_USERS: undefined,
        BRAID_TG_POLL_ENABLED: "1",
        TELEGRAM_POLL_ENABLED: undefined,
        BRAID_TG_COALESCE_WINDOW_MS: "30",
        TELEGRAM_COALESCE_WINDOW_MS: undefined,
        BRAID_TG_POLL_DISABLED: undefined,
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_TG_LIVE_UPDATE_ENABLED: "0",
        TELEGRAM_LIVE_UPDATE_ENABLED: undefined,
        BRAID_HOME: freshControlRoot("defer"),
        BRAID_TG_STATE_FILE: tmpStateFile("ctrlkb-defer"),
        TELEGRAM_STATE_FILE: undefined,
        BRAID_TG_POLL_INTERVAL_MS: "200",
        TELEGRAM_POLL_INTERVAL_MS: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    try {
      // Boot: the poller started with an UNKNOWN owner chat → deferred, nothing sent.
      await sleep(120); // let several poll cycles run with an empty queue
      assert.equal(
        sent.length,
        0,
        "deferred at boot — nothing sent before the owner chat is known",
      );

      // First owner message → ownerChatId captured → deferred placement fires.
      updatesHandler.queue.push(makeUpdate(200, { text: "first dm" }));
      await waitForPollerEffect(
        "the first owner message was never delivered",
        () => pi.messages.length >= 1 && sent.length >= 1,
        3000,
      );
      assert.equal(
        sent.length,
        1,
        "deferred control keyboard placed on the first owner message",
      );
      // The bootstrapped chat id comes from message.chatId (a number).
      assert.equal(
        String(sent[0].chat_id),
        String(OWNER_CHAT_ID),
        "placed into the bootstrapped owner chat",
      );
      assert.ok(
        sent[0].text === CONTROL_RUNNING_TEXT ||
          sent[0].text === CONTROL_PAUSED_TEXT,
        "deferred placement reflects the persisted pause flag",
      );
      assert.ok(
        sent[0].reply_markup,
        "keyboard attached on the deferred placement",
      );

      // Second owner message → NOT re-placed (one-shot guard).
      updatesHandler.queue.push(makeUpdate(201, { text: "second dm" }));
      await waitForPollerEffect(
        "the second owner message was never delivered",
        () => pi.messages.length >= 2,
        3000,
      );
      await sleep(80);
      assert.equal(
        sent.length,
        1,
        "no duplicate keyboard after the first owner message",
      );
    } finally {
      pi.emit("session_shutdown");
      await sleep(50);
    }
  });
}
