/**
 * Stubbed Telegram clients and long-form fixture text shared by the
 * tool-logic test cases. NO network.
 */
import { DEFAULT_SEND_MAX_CHARS } from "../dist/lib/telegram-settings.js";

// Default plain-path cap (4096 = braid.telegram.sendMaxChars fallback).
export const N = DEFAULT_SEND_MAX_CHARS;

export function fakeClient({ onSendMessage, onSendVoiceNote } = {}) {
  const calls = { sendMessage: [], sendVoiceNote: [] };
  const state = { ignore: false };
  return {
    calls,
    get ignore() {
      return state.ignore;
    },
    set ignore(v) {
      state.ignore = v;
    },
    client: {
      sendMessage: async (token, chatId, text) => {
        calls.sendMessage.push({ token, chatId, text });
        if (onSendMessage) return onSendMessage({ token, chatId, text });
        if (state.ignore) return { ok: false, error: "injected failure" };
        return { ok: true, messageId: 42 };
      },
      sendVoiceNote: async (token, chatId, ogg, caption) => {
        calls.sendVoiceNote.push({ token, chatId, ogg, caption });
        if (onSendVoiceNote)
          return onSendVoiceNote({ token, chatId, ogg, caption });
        return { ok: true, messageId: 77 };
      },
    },
  };
}

/** Recording client that captures the 4th arg (options) — used for parse_mode assertions. */
export function recordingClient() {
  const calls = [];
  let seq = 100;
  return {
    calls,
    client: {
      sendMessage: async (token, chatId, text, options = {}) => {
        calls.push({ kind: "send", token, chatId, text, options });
        return { ok: true, messageId: ++seq };
      },
      sendVoiceNote: async (token, chatId, ogg, caption, options = {}) => {
        calls.push({ kind: "voice", token, chatId, ogg, caption, options });
        return { ok: true, messageId: 77 };
      },
    },
  };
}

/** A long report as an agent would format it: one bulleted line per point. */
export function longRichText() {
  return Array.from(
    { length: 200 },
    (_, i) => `- line ${i} ` + "z".repeat(30),
  ).join("\n");
}
