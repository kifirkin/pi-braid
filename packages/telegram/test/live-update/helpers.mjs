/**
 * Shared fixtures for live-update.test.mjs and its parts: the per-case state
 * file path and the recording client stub. Exports only; asserts nothing.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function tmpStateFile(label) {
  const dir = mkdtempSync(join(tmpdir(), `tg-live-${label}-`));
  return { dir, stateFile: join(dir, "telegram-live-update.json") };
}

export function makeStub() {
  const sends = [];
  const edits = [];
  let seq = 1000;
  const client = {
    sendMessage: async (token, chatId, text, options = {}) => {
      sends.push({ token, chatId, text, options });
      return { ok: true, messageId: ++seq };
    },
    editMessageText: async (token, chatId, messageId, text, options = {}) => {
      edits.push({ token, chatId, messageId, text, options });
      return { ok: true, messageId };
    },
  };
  return { sends, edits, client };
}
