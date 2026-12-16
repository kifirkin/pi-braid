/**
 * Shared fixtures for the decision-buttons test parts: the stub Telegram
 * client that records answerCallbackQuery, editMessageReplyMarkup and
 * sendMessage calls in order, and the callback_query update builder.
 */
import { OWNER_CHAT_ID, OWNER_ID } from "../fixtures.mjs";

/**
 * Stub client recording answerCallbackQuery + editMessageReplyMarkup +
 * sendMessage calls and their order. `editRejects` makes the keyboard edit
 * reject (a thrown failure, not an ok:false) so the handler's tolerance of
 * both failure shapes is pinned.
 */
export function fakeClient({
  answerOk = true,
  editOk = true,
  editRejects = false,
} = {}) {
  const calls = {
    answerCallbackQuery: [],
    editMessageReplyMarkup: [],
    sendMessage: [],
    order: [],
  };
  const client = {
    answerCallbackQuery: async (token, id, options) => {
      calls.order.push("answer");
      calls.answerCallbackQuery.push({ token, id, options });
      return answerOk ? { ok: true } : { ok: false, error: "injected" };
    },
    editMessageReplyMarkup: async (token, chatId, messageId, options) => {
      calls.order.push("edit");
      calls.editMessageReplyMarkup.push({ token, chatId, messageId, options });
      if (editRejects) throw new Error("injected rejection");
      return editOk ? { ok: true } : { ok: false, error: "injected" };
    },
    sendMessage: async (token, chatId, text, options) => {
      calls.sendMessage.push({ token, chatId, text, options });
      return { ok: true, messageId: 42 };
    },
    sendVoiceNote: async () => ({ ok: true, messageId: 77 }),
  };
  return { client, calls };
}

/** Build a callback_query update, optionally carrying the tapped message + markup. */
export function callbackUpdate({
  data,
  id = "cq-1",
  updateId = 7,
  withMessage = true,
  replyMarkup,
} = {}) {
  return {
    update_id: updateId,
    callback_query: {
      id,
      from: { id: OWNER_ID, username: "owner", first_name: "Owner" },
      message: withMessage
        ? {
            message_id: 5001,
            chat: { id: OWNER_CHAT_ID, type: "private" },
            date: 1700000000,
            ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
          }
        : undefined,
      data,
    },
  };
}
