/**
 * Tap-handler cases: handleDecisionCallbackQuery acknowledges a dec: tap,
 * formats the delivery, and leaves non-dec data to the control path.
 * Registered by decision-buttons.test.mjs.
 */
import assert from "node:assert/strict";

import { handleDecisionCallbackQuery } from "../../dist/lib/decision-buttons.js";

import { BOT_TOKEN, OWNER_CHAT_ID, OWNER_ID } from "../fixtures.mjs";
import { callbackUpdate, fakeClient } from "./helpers.mjs";

export function registerTapHandlerTests({ test }) {
  // ── tap handler ─────────────────────────────────────────────────────────────

  test("handleDecisionCallbackQuery: a dec: tap is acknowledged (✓ label) and returns the formatted delivery", async () => {
    const { client, calls } = fakeClient();
    const markup = {
      inline_keyboard: [[{ text: "Option A", callback_data: "dec:t1:a" }]],
    };
    const update = callbackUpdate({ data: "dec:t1:a", replyMarkup: markup });
    const outcome = await handleDecisionCallbackQuery(
      { client, token: BOT_TOKEN },
      update,
    );
    assert.equal(outcome.handled, true);
    assert.equal(outcome.answered, true);
    assert.equal(outcome.delivery.text, "[decision] t1 → Option A (a)");
    assert.equal(outcome.delivery.updateId, 7);
    assert.equal(outcome.delivery.messageId, 5001);
    assert.equal(outcome.delivery.fromId, OWNER_ID);
    assert.equal(outcome.delivery.chatId, OWNER_CHAT_ID);
    assert.equal(outcome.delivery.chatType, "private");
    assert.equal(outcome.delivery.receivedAt, 1700000000 * 1000);
    assert.equal(calls.answerCallbackQuery.length, 1);
    assert.equal(calls.answerCallbackQuery[0].id, "cq-1");
    assert.equal(calls.answerCallbackQuery[0].options.text, "✓ Option A");
  });

  test("handleDecisionCallbackQuery: label falls back to the raw value when markup is unavailable", async () => {
    const { client, calls } = fakeClient();
    const outcome = await handleDecisionCallbackQuery(
      { client, token: BOT_TOKEN },
      callbackUpdate({ data: "dec:t2:a" }),
    );
    assert.equal(outcome.handled, true);
    assert.equal(outcome.delivery.text, "[decision] t2 → a");
    assert.equal(calls.answerCallbackQuery[0].options.text, "✓ a");
  });

  test("handleDecisionCallbackQuery: non-dec data falls through unhandled and unanswered (control path owns it)", async () => {
    const { client, calls } = fakeClient();
    for (const data of ["pause", "resume", "status", "nonsense", "dec:tok"]) {
      const outcome = await handleDecisionCallbackQuery(
        { client, token: BOT_TOKEN },
        callbackUpdate({ data }),
      );
      assert.equal(outcome.handled, false, data);
      assert.equal(outcome.answered, false, data);
      assert.equal(outcome.delivery, undefined, data);
    }
    assert.equal(calls.answerCallbackQuery.length, 0);
  });

  test("handleDecisionCallbackQuery: a tap with no message context is acknowledged but not delivered", async () => {
    const { client, calls } = fakeClient();
    const logs = [];
    const outcome = await handleDecisionCallbackQuery(
      { client, token: BOT_TOKEN, log: (...args) => logs.push(args) },
      callbackUpdate({ data: "dec:t3:a", withMessage: false }),
    );
    assert.equal(outcome.handled, true);
    assert.equal(outcome.answered, true);
    assert.equal(outcome.delivery, undefined);
    assert.match(outcome.error, /message context/);
    assert.equal(calls.answerCallbackQuery.length, 1);
    assert.equal(logs.length, 1);
    assert.equal(logs[0][0], "warn");
  });

  test("handleDecisionCallbackQuery: an answerCallbackQuery failure still yields the delivery", async () => {
    const { client } = fakeClient({ answerOk: false });
    const outcome = await handleDecisionCallbackQuery(
      { client, token: BOT_TOKEN },
      callbackUpdate({ data: "dec:t4:a" }),
    );
    assert.equal(outcome.handled, true);
    assert.equal(outcome.answered, false);
    assert.equal(outcome.delivery.text, "[decision] t4 → a");
  });

  test("handleDecisionCallbackQuery: a recommended tap and a plain tap read differently in the answer", async () => {
    const { client, calls } = fakeClient();
    const recommended = await handleDecisionCallbackQuery(
      { client, token: BOT_TOKEN },
      callbackUpdate({
        data: "dec:r1:k",
        id: "cq-r1",
        replyMarkup: {
          inline_keyboard: [
            [{ text: "✓ Keep current line", callback_data: "dec:r1:k" }],
          ],
        },
      }),
    );
    const plain = await handleDecisionCallbackQuery(
      { client, token: BOT_TOKEN },
      callbackUpdate({
        data: "dec:r2:m",
        id: "cq-r2",
        replyMarkup: {
          inline_keyboard: [
            [{ text: "Bump to minor", callback_data: "dec:r2:m" }],
          ],
        },
      }),
    );
    assert.equal(
      recommended.delivery.text,
      "[decision] r1 → ✓ Keep current line (k)",
    );
    assert.equal(plain.delivery.text, "[decision] r2 → Bump to minor (m)");
    assert.equal(recommended.delivery.text.includes("✓"), true);
    assert.equal(plain.delivery.text.includes("✓"), false);
    // The toast names the label once; the mark is not repeated.
    assert.equal(
      calls.answerCallbackQuery[0].options.text,
      "✓ Keep current line",
    );
    assert.equal(calls.answerCallbackQuery[1].options.text, "✓ Bump to minor");
  });

  test("handleDecisionCallbackQuery: no markup means no recommendation claim (the limit, stated)", async () => {
    const { client } = fakeClient();
    const outcome = await handleDecisionCallbackQuery(
      { client, token: BOT_TOKEN },
      callbackUpdate({ data: "dec:r3:k" }),
    );
    assert.equal(outcome.delivery.text, "[decision] r3 → k");
    assert.equal(outcome.delivery.text.includes("✓"), false);
  });
}
