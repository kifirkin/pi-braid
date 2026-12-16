/**
 * The /telegram slash command and the telegram_send, telegram_inbox and
 * telegram_poller tools driven through the extension factory.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import telegramExtension from "../dist/index.js";
import {
  BOT_TOKEN,
  OWNER_CHAT_ID,
  OWNER_ID,
  FOREIGN_ID,
  getUpdatesResult,
  jsonResponse,
  makeFakeFetch,
  makeUpdate,
  makeUpdatesServer,
  wire,
} from "./fixtures.mjs";
import { sleep, waitFor } from "./helpers/poll.mjs";
import {
  withEnv,
  makeFakePi,
  emptyUpdatesFetch,
  tmpStateFile,
  waitForPollerEffect,
} from "./index-helpers.mjs";

export function registerCommandsToolsTests() {
  // ── Item 17 v4 surface: /telegram command + agentic tools ───────────────────

  test("factory: registers the /telegram slash command with enable/send/disable/status verbs", async () => {
    const pi = makeFakePi();
    const fetchFn = emptyUpdatesFetch();
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_POLL_DISABLED: "1",
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_TG_STATE_FILE: tmpStateFile("cmd"),
        TELEGRAM_STATE_FILE: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    assert.equal(pi.commands.length, 1);
    assert.equal(pi.commands[0].name, "telegram");
    assert.equal(typeof pi.commands[0].handler, "function");
    assert.match(pi.commands[0].description, /enable|send/);
  });

  test("factory: no /telegram command when token absent (if-has-token guard)", async () => {
    const pi = makeFakePi();
    const fetchFn = emptyUpdatesFetch();
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: undefined,
        TELEGRAM_BOT_TOKEN: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );
    assert.equal(pi.tools.length, 0);
    assert.equal(pi.commands.length, 0);
  });

  test("/telegram send: delivers plain text verbatim — no [tg-end] marker on outbound", async () => {
    const pi = makeFakePi();
    const sent = [];
    const fetchFn = makeFakeFetch(async (url, init) => {
      if (url.includes("sendMessage")) {
        const body = JSON.parse(init.body);
        sent.push(body.text);
        return jsonResponse({ ok: true, result: { message_id: 101 } });
      }
      return jsonResponse(getUpdatesResult([]));
    });
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_CHAT_ID: String(OWNER_CHAT_ID),
        TELEGRAM_CHAT_ID: undefined,
        BRAID_TG_POLL_DISABLED: "1",
        TELEGRAM_POLL_DISABLED: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    const notifyCalls = [];
    const ctx = { ui: { notify: (m, t) => notifyCalls.push({ m, t }) } };
    await pi.commands[0].handler("send hello owner", ctx);

    assert.equal(sent.length, 1);
    assert.equal(
      sent[0],
      wire("hello owner"),
      "outbound is the identity line plus the raw trimmed text, verbatim",
    );
    assert.ok(
      !sent[0].includes("[tg-end]"),
      `outbound must NOT carry the inbound-only [tg-end] marker, got: ${JSON.stringify(sent[0])}`,
    );
    assert.equal(notifyCalls.length, 1);
    assert.match(notifyCalls[0].m, /Sent to Telegram/);
  });

  test("/telegram enable: starts the singleton poller (getUpdates fires)", async () => {
    const pi = makeFakePi();
    const fetchFn = emptyUpdatesFetch();
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_POLL_DISABLED: undefined,
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_TG_STATE_FILE: tmpStateFile("enable"),
        TELEGRAM_STATE_FILE: undefined,
        BRAID_TG_POLL_INTERVAL_MS: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    // Default-off: nothing yet.
    assert.equal(fetchFn.calls.length, 0);

    const notifyCalls = [];
    const ctx = { ui: { notify: (m, t) => notifyCalls.push({ m, t }) } };
    await pi.commands[0].handler("enable", ctx);

    await waitForPollerEffect(
      "the poller issued no getUpdates",
      () => fetchFn.calls.some((c) => c.url.includes("getUpdates")),
      2000,
    );
    assert.ok(
      fetchFn.calls.some((c) => c.url.includes("getUpdates")),
      "/telegram enable starts the poller",
    );
    assert.equal(notifyCalls.length, 1);
    assert.match(notifyCalls[0].m, /enabled/);

    // Singleton: a second enable is a no-op (no extra poller).
    const before = fetchFn.calls.filter((c) =>
      c.url.includes("getUpdates"),
    ).length;
    await pi.commands[0].handler("enable", ctx);
    await sleep(50);
    const after = fetchFn.calls.filter((c) =>
      c.url.includes("getUpdates"),
    ).length;
    assert.equal(after, before, "second enable must not start a second poller");

    pi.emit("session_shutdown");
    await sleep(50);
  });

  test("telegram_inbox tool: registered and returns pending messages via fetchInbox", async () => {
    const pi = makeFakePi();
    const updates = [
      makeUpdate(1, { text: "owner ping" }),
      makeUpdate(2, {
        from: { id: FOREIGN_ID, is_bot: false },
        text: "foreign ping",
      }),
    ];
    const fetchFn = makeFakeFetch(makeUpdatesServer(updates));
    let result;
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_ALLOWED_USERS: String(OWNER_ID),
        TELEGRAM_ALLOWED_USERS: undefined,
        BRAID_TG_POLL_DISABLED: "1",
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_TG_STATE_FILE: tmpStateFile("inbox"),
        TELEGRAM_STATE_FILE: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
        const inboxTool = pi.tools.find((t) => t.name === "telegram_inbox");
        assert.ok(inboxTool, "telegram_inbox tool registered");
        result = await inboxTool.execute("id", {}, undefined, undefined);
      },
    );
    const text = result.content[0].text;
    assert.match(text, /telegram_inbox: 2 message\(s\)/);
    assert.match(
      text,
      /\[braid-whisper - telegram( @ [^\]]+)?\]/,
      "envelope (with send-time clock) present",
    );
    // Envelope shows provenance; the fromOwner gate lives in the structured details.
    assert.ok(JSON.stringify(result.details).includes('"fromOwner":true'));
    assert.ok(JSON.stringify(result.details).includes('"fromOwner":false'));
  });

  test("telegram_poller tool: enable starts poller, disable stops it, unknown action errors", async () => {
    const pi = makeFakePi();
    const fetchFn = emptyUpdatesFetch();
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_POLL_DISABLED: undefined,
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_TG_STATE_FILE: tmpStateFile("poller-tool"),
        TELEGRAM_STATE_FILE: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    const pollerTool = pi.tools.find((t) => t.name === "telegram_poller");
    assert.ok(pollerTool, "telegram_poller tool registered");

    // Default: not running.
    assert.equal(fetchFn.calls.length, 0);

    // Enable -> poller starts.
    const r1 = await pollerTool.execute(
      "id",
      { action: "enable" },
      undefined,
      undefined,
    );
    assert.equal(r1.details.running, true, r1.details.error ?? "poller state");
    await waitForPollerEffect(
      "the poller issued no getUpdates",
      () => fetchFn.calls.some((c) => c.url.includes("getUpdates")),
      2000,
    );
    assert.ok(fetchFn.calls.some((c) => c.url.includes("getUpdates")));

    // Singleton: enable again is a no-op.
    const r2 = await pollerTool.execute(
      "id",
      { action: "enable" },
      undefined,
      undefined,
    );
    assert.equal(r2.details.running, true, r2.details.error ?? "poller state");

    // Disable -> poller stops.
    const r3 = await pollerTool.execute(
      "id",
      { action: "disable" },
      undefined,
      undefined,
    );
    assert.equal(r3.details.running, false, r3.details.error ?? "poller state");
    assert.equal(r3.details.wasRunning, true);

    // Unknown action -> error.
    const r4 = await pollerTool.execute(
      "id",
      { action: "bogus" },
      undefined,
      undefined,
    );
    assert.equal(r4.details.ok, false);
    assert.match(r4.details.error, /unknown action/);
  });

  test("telegram_poller tool: owner-message delivery uses deliverAs 'steer'", async () => {
    const pi = makeFakePi();
    // Stateful getUpdates server that hands the real poller ONE owner message.
    const fetchFn = makeFakeFetch(makeUpdatesServer([makeUpdate(101)]));
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_ALLOWED_USERS: String(OWNER_ID),
        TELEGRAM_ALLOWED_USERS: undefined,
        BRAID_TG_POLL_DISABLED: undefined,
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_TG_STATE_FILE: tmpStateFile("steer"),
        TELEGRAM_STATE_FILE: undefined,
        BRAID_TG_POLL_INTERVAL_MS: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    const pollerTool = pi.tools.find((t) => t.name === "telegram_poller");
    assert.ok(pollerTool, "telegram_poller tool registered");

    // Enable -> poller starts. The owner message must reach pi.sendUserMessage
    // with deliverAs "steer" (immediate current-turn injection), never the
    // next-task "followUp" (the old ~4-min inbound-lag path).
    const r1 = await pollerTool.execute(
      "id",
      { action: "enable" },
      undefined,
      undefined,
    );
    assert.equal(r1.details.running, true, r1.details.error ?? "poller state");

    await waitFor(() => pi.messages.length >= 1, 3000);
    assert.equal(pi.messages.length, 1, "exactly one owner message delivered");

    const [content, options] = pi.messages[0];
    assert.equal(
      options?.deliverAs,
      "steer",
      "inbound owner message must be delivered as steer, not followUp",
    );
    assert.equal(typeof content, "string");
    assert.match(
      content,
      /^\[braid-whisper - telegram( @ [^\]]+)?\]/,
      "whisper envelope (with send-time clock) preserved",
    );
    assert.ok(
      content.includes("hello from owner"),
      "formatted whisper body carries the owner text",
    );

    pi.emit("session_shutdown");
    await sleep(50);
  });
}
