/**
 * telegram_send options wiring: the keyboard rides the wire, the token is echoed
 * in the outcome, and malformed rows or voice requests refuse the send.
 * Registered by decision-buttons.test.mjs.
 */
import assert from "node:assert/strict";

import { runTelegramSend } from "../../dist/lib/tool-logic.js";

import { BOT_TOKEN, OWNER_CHAT_ID, wire } from "../fixtures.mjs";
import { fakeClient } from "./helpers.mjs";

export function registerWiringTests({ test }) {
  // ── telegram_send wiring ────────────────────────────────────────────────────

  test("telegram_send options: the plain path carries the keyboard and echoes the token", async () => {
    const { client, calls } = fakeClient();
    const outcome = await runTelegramSend(
      {
        text: "Pick one",
        options: [[{ label: "Option A", value: "a" }]],
        decisionToken: "tok1",
      },
      { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.equal(outcome.decisionToken, "tok1");
    assert.equal(calls.sendMessage.length, 1);
    assert.equal(calls.sendMessage[0].text, wire("Pick one"));
    assert.deepEqual(calls.sendMessage[0].options.replyMarkup, {
      inline_keyboard: [[{ text: "Option A", callback_data: "dec:tok1:a" }]],
    });
  });

  test("telegram_send options: a generated token is echoed in the outcome and on the buttons", async () => {
    const { client, calls } = fakeClient();
    const outcome = await runTelegramSend(
      { text: "Pick one", options: [[{ label: "A", value: "a" }]] },
      { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.match(outcome.decisionToken, /^[a-z0-9]{1,16}$/);
    assert.equal(
      calls.sendMessage[0].options.replyMarkup.inline_keyboard[0][0]
        .callback_data,
      `dec:${outcome.decisionToken}:a`,
    );
  });

  test("telegram_send options: a recommended button reaches the wire marked, and two in a row are refused", async () => {
    const { client, calls } = fakeClient();
    const outcome = await runTelegramSend(
      {
        text: "Pick one",
        options: [
          [
            { label: "Keep current line", value: "keep" },
            { label: "Bump to minor", value: "minor", recommended: true },
          ],
        ],
        decisionToken: "recw",
      },
      { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.deepEqual(calls.sendMessage[0].options.replyMarkup, {
      inline_keyboard: [
        [
          { text: "Keep current line", callback_data: "dec:recw:keep" },
          { text: "✓ Bump to minor", callback_data: "dec:recw:minor" },
        ],
      ],
    });

    const refused = await runTelegramSend(
      {
        text: "Pick one",
        options: [
          [
            { label: "Yes", value: "yes", recommended: true },
            { label: "No", value: "no", recommended: true },
          ],
        ],
        decisionToken: "recx",
      },
      { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(refused.ok, false);
    assert.match(refused.error, /row 1/);
    assert.equal(calls.sendMessage.length, 1, "the refusal delivered nothing");
  });

  test("telegram_send options: malformed rows refuse the send (nothing delivered)", async () => {
    const { client, calls } = fakeClient();
    for (const options of [
      [],
      [[], []],
      [[{ label: "", value: "a" }]],
      [[{ label: "a", value: "x".repeat(52) }]],
    ]) {
      const outcome = await runTelegramSend(
        { text: "Pick one", options, decisionToken: "abcdefgh" },
        { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
      );
      assert.equal(outcome.ok, false, JSON.stringify(options));
      assert.match(outcome.error, /telegram_send/);
    }
    assert.equal(calls.sendMessage.length, 0);
  });

  test("telegram_send options: the voice path refuses buttons (no silent drop)", async () => {
    const { client, calls } = fakeClient();
    const outcome = await runTelegramSend(
      {
        text: "Pick one",
        voice: true,
        options: [[{ label: "A", value: "a" }]],
      },
      { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /voice path/);
    assert.equal(calls.sendMessage.length, 0);
  });

  test("telegram_send options + rich: the keyboard rides the LAST chunk only", async () => {
    const { client, calls } = fakeClient();
    const outcome = await runTelegramSend(
      {
        // Structure: a body past the cap must carry formatting (the gate
        // refuses a 5000-char wall), and this test is about the keyboard.
        text: "<b>report</b>\n" + "x".repeat(5000),
        rich: true,
        options: [[{ label: "A", value: "a" }]],
        decisionToken: "tok1",
      },
      { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.equal(outcome.chunks, 2);
    assert.equal(outcome.decisionToken, "tok1");
    assert.equal(calls.sendMessage.length, 2);
    assert.equal(
      calls.sendMessage[0].options?.replyMarkup,
      undefined,
      "first chunk carries no keyboard",
    );
    assert.deepEqual(calls.sendMessage[1].options.replyMarkup, {
      inline_keyboard: [[{ text: "A", callback_data: "dec:tok1:a" }]],
    });
  });
}
