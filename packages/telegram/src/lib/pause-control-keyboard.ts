/**
 * Pause-control keyboard: the control message and its inline keyboard.
 *
 * A sibling part of the pause-control module (`./pause-control.ts` is the
 * entry and re-exports this surface). Owns the callback vocabulary
 * (`pause`/`resume`/`status`), the two body texts, the keyboard builder, the
 * shared body renderer `controlBody`, and `sendControlKeyboard`.
 *
 * `controlBody` is exported for the sibling placement and tap parts, the
 * other two writers of the control; the entry does not re-export it.
 */

import type { TelegramClient, TelegramReplyMarkup } from "./telegram-client.js";

// Callback actions (button callback_data)

export const CALLBACK_PAUSE = "pause";
export const CALLBACK_RESUME = "resume";
export const CALLBACK_STATUS = "status";

/** Control-message body shown while the agent is running. */
export const CONTROL_RUNNING_TEXT =
  "▶ Agent is running — inbound flows normally.";
/** Control-message body shown while the agent is paused. */
export const CONTROL_PAUSED_TEXT = "⏸ Agent is paused — inbound will be held.";

/**
 * Build the control keyboard for the given state: running shows ⏸ Pause +
 * 📊 Status; paused shows ▶ Resume + 📊 Status (the action that changes the
 * current state is always the primary button).
 */
export function buildControlKeyboard(paused: boolean): TelegramReplyMarkup {
  return {
    inline_keyboard: [
      [
        paused
          ? { text: "▶ Resume", callback_data: CALLBACK_RESUME }
          : { text: "⏸ Pause", callback_data: CALLBACK_PAUSE },
        { text: "📊 Status", callback_data: CALLBACK_STATUS },
      ],
    ],
  };
}

/**
 * The body the pause flag implies, for all three writers of the control (the
 * placement post, the placement edit, the tap edit). One renderer keeps them
 * from disagreeing: a restart while paused and a tap while paused must show
 * the same sentence and the same primary button.
 */
export function controlBody(paused: boolean): {
  text: string;
  replyMarkup: TelegramReplyMarkup;
} {
  return {
    text: paused ? CONTROL_PAUSED_TEXT : CONTROL_RUNNING_TEXT,
    replyMarkup: buildControlKeyboard(paused),
  };
}

export interface SendControlKeyboardResult {
  ok: boolean;
  messageId?: number;
  error?: string;
}

/**
 * Send the control message (status line + inline keyboard) to a chat. The
 * orchestrator/agent can call this to place the control in a chat; the
 * keyboard is then kept in sync by handlePauseCallbackQuery's edit.
 */
export async function sendControlKeyboard(
  client: Pick<TelegramClient, "sendMessage">,
  token: string,
  chatId: number | string,
  paused: boolean,
): Promise<SendControlKeyboardResult> {
  const body = controlBody(paused);
  const res = await client.sendMessage(token, chatId, body.text, {
    replyMarkup: body.replyMarkup,
  });
  return res.ok
    ? { ok: true, messageId: res.messageId }
    : { ok: false, error: res.error };
}
