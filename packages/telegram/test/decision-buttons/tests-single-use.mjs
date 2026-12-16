/**
 * Single-use tap semantics: the first tap delivers and strips the answered
 * rows, later taps are acknowledged only, and the answered set stays bounded.
 * Registered by decision-buttons.test.mjs.
 */
import assert from "node:assert/strict";

import { handleDecisionCallbackQuery } from "../../dist/lib/decision-buttons.js";

import { BOT_TOKEN, OWNER_CHAT_ID } from "../fixtures.mjs";
import { callbackUpdate, fakeClient } from "./helpers.mjs";

export function registerSingleUseTests({ test }) {
  // ── single-use tap semantics ────────────────────────────────────────────────

  test("single-use: the first tap delivers and strips the keyboard (answer before edit)", async () => {
    const { client, calls } = fakeClient();
    const markup = {
      inline_keyboard: [[{ text: "Option A", callback_data: "dec:n1:a" }]],
    };
    const outcome = await handleDecisionCallbackQuery(
      { client, token: BOT_TOKEN },
      callbackUpdate({ data: "dec:n1:a", id: "cq-n1", replyMarkup: markup }),
    );
    assert.equal(outcome.handled, true);
    assert.equal(outcome.answered, true);
    assert.equal(outcome.delivery.text, "[decision] n1 → Option A (a)");
    assert.deepEqual(calls.order, ["answer", "edit"]);
    assert.equal(calls.editMessageReplyMarkup.length, 1);
    assert.deepEqual(calls.editMessageReplyMarkup[0], {
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      messageId: 5001,
      options: { replyMarkup: { inline_keyboard: [] } },
    });
  });

  test("single-use: a second tap of the same token is answered but never delivered", async () => {
    const { client, calls } = fakeClient();
    const markup = {
      inline_keyboard: [[{ text: "Option A", callback_data: "dec:n2:a" }]],
    };
    const first = await handleDecisionCallbackQuery(
      { client, token: BOT_TOKEN },
      callbackUpdate({ data: "dec:n2:a", id: "cq-n2-1", replyMarkup: markup }),
    );
    assert.equal(first.delivery.text, "[decision] n2 → Option A (a)");
    const second = await handleDecisionCallbackQuery(
      { client, token: BOT_TOKEN },
      callbackUpdate({ data: "dec:n2:a", id: "cq-n2-2", replyMarkup: markup }),
    );
    assert.equal(second.handled, true);
    assert.equal(second.answered, true);
    assert.equal(second.delivery, undefined);
    assert.equal(calls.answerCallbackQuery.length, 2);
    assert.equal(calls.answerCallbackQuery[1].id, "cq-n2-2");
    assert.equal(
      calls.answerCallbackQuery[1].options.text,
      "already answered: Option A",
    );
    // The repeat re-strips the keyboard the tapped message still carries.
    assert.equal(calls.editMessageReplyMarkup.length, 2);
    assert.deepEqual(calls.editMessageReplyMarkup[1].options, {
      replyMarkup: { inline_keyboard: [] },
    });
  });

  test("single-use: a second tap with a DIFFERENT value on the same token is still suppressed", async () => {
    const { client, calls } = fakeClient();
    const markup = {
      inline_keyboard: [[{ text: "Option A", callback_data: "dec:n3:a" }]],
    };
    await handleDecisionCallbackQuery(
      { client, token: BOT_TOKEN },
      callbackUpdate({ data: "dec:n3:a", id: "cq-n3-1", replyMarkup: markup }),
    );
    const second = await handleDecisionCallbackQuery(
      { client, token: BOT_TOKEN },
      callbackUpdate({ data: "dec:n3:b", id: "cq-n3-2", replyMarkup: markup }),
    );
    assert.equal(second.handled, true);
    assert.equal(second.answered, true);
    assert.equal(second.delivery, undefined);
    // The toast names the FIRST answer, not the one just tapped.
    assert.equal(
      calls.answerCallbackQuery[1].options.text,
      "already answered: Option A",
    );
    assert.equal(calls.editMessageReplyMarkup.length, 2);
  });

  test("single-use: an editMessageReplyMarkup failure blocks neither the first delivery nor the suppression", async () => {
    for (const mode of ["rejected", "ok-false"]) {
      const { client } = fakeClient(
        mode === "rejected" ? { editRejects: true } : { editOk: false },
      );
      const token = mode === "rejected" ? "n4" : "n5";
      const markup = {
        inline_keyboard: [
          [{ text: "Option A", callback_data: `dec:${token}:a` }],
        ],
      };
      const logs = [];
      const first = await handleDecisionCallbackQuery(
        { client, token: BOT_TOKEN, log: (...args) => logs.push(args) },
        callbackUpdate({
          data: `dec:${token}:a`,
          id: `cq-${token}-1`,
          replyMarkup: markup,
        }),
      );
      assert.equal(first.delivery.text, `[decision] ${token} → Option A (a)`);
      assert.equal(logs.length, 1);
      assert.equal(logs[0][0], "warn");
      const second = await handleDecisionCallbackQuery(
        { client, token: BOT_TOKEN, log: (...args) => logs.push(args) },
        callbackUpdate({
          data: `dec:${token}:a`,
          id: `cq-${token}-2`,
          replyMarkup: markup,
        }),
      );
      assert.equal(second.answered, true);
      assert.equal(second.delivery, undefined);
    }
  });

  test("single-use: different tokens are independent (both first taps deliver)", async () => {
    const { client } = fakeClient();
    const first = await handleDecisionCallbackQuery(
      { client, token: BOT_TOKEN },
      callbackUpdate({ data: "dec:n6:a", id: "cq-n6" }),
    );
    const other = await handleDecisionCallbackQuery(
      { client, token: BOT_TOKEN },
      callbackUpdate({ data: "dec:n7:b", id: "cq-n7" }),
    );
    assert.equal(first.delivery.text, "[decision] n6 → a");
    assert.equal(other.delivery.text, "[decision] n7 → b");
  });

  test("single-use: the answered set is bounded at 64 tokens; the oldest is evicted", async () => {
    const { client } = fakeClient();
    for (let i = 0; i < 65; i++) {
      const outcome = await handleDecisionCallbackQuery(
        { client, token: BOT_TOKEN },
        callbackUpdate({ data: `dec:b${i}:v`, id: `cq-b${i}` }),
      );
      assert.equal(outcome.delivery.text, `[decision] b${i} → v`);
    }
    // The most recent answer is still remembered...
    const recent = await handleDecisionCallbackQuery(
      { client, token: BOT_TOKEN },
      callbackUpdate({ data: "dec:b64:v", id: "cq-b64-again" }),
    );
    assert.equal(recent.delivery, undefined);
    // ...while the oldest (b0) was evicted and answers again.
    const evicted = await handleDecisionCallbackQuery(
      { client, token: BOT_TOKEN },
      callbackUpdate({ data: "dec:b0:v", id: "cq-b0-again" }),
    );
    assert.equal(evicted.delivery.text, "[decision] b0 → v");
  });

  test("single-use: two racing taps of one token deliver exactly once", async () => {
    const { client } = fakeClient();
    const [a, b] = await Promise.all([
      handleDecisionCallbackQuery(
        { client, token: BOT_TOKEN },
        callbackUpdate({ data: "dec:n8:a", id: "cq-n8-1" }),
      ),
      handleDecisionCallbackQuery(
        { client, token: BOT_TOKEN },
        callbackUpdate({ data: "dec:n8:a", id: "cq-n8-2" }),
      ),
    ]);
    const delivered = [a, b].filter(
      (outcome) => outcome.delivery !== undefined,
    );
    assert.equal(delivered.length, 1);
  });
}
