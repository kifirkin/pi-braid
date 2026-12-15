/**
 * Update acceptance policy: allow-list matching and the per-update verdict.
 */

import { hasDocument } from "../document.js";
import { hasPhoto } from "../photo.js";
import type { TelegramUpdate } from "../telegram-client.js";
import { hasVoice } from "../voice.js";
import type { MessageVerdict } from "./types.js";

// Pure acceptance logic (unit-tested directly)

/**
 * Classify a single update against the allow-list + bootstrap policy.
 * Returns the reason-independent verdict used by test assertions.
 */
export function classifyUpdate(
  update: TelegramUpdate,
  allowedUsers: Array<number | string>,
  allowListEmptyAndBootstrapping: boolean,
): MessageVerdict {
  const message = update.message;
  if (!message) return "non_message";
  if (!message.chat || message.chat.type !== "private") return "non_private";
  const text = typeof message.text === "string" ? message.text.trim() : "";
  // Photo/voice/document messages (non-empty `photo` / usable `voice` or
  // `document`, optional caption) classify by sender like text — no
  // `message.text` is required for a media message.
  if (
    !text &&
    !hasPhoto(message) &&
    !hasVoice(message) &&
    !hasDocument(message)
  )
    return "non_text";
  const from = message.from;
  if (!from || typeof from.id !== "number") return "foreign";
  if (isAllowed(from, allowedUsers)) return "owner";
  if (allowListEmptyAndBootstrapping) return "bootstrap";
  return "foreign";
}

/**
 * True when the sender (id or @username string) is in the allow-list.
 * Mirrors agent-zero `_is_allowed` for plain numeric-username entries.
 */
export function isAllowed(
  from: { id: number; username?: string },
  allowedUsers: Array<number | string>,
): boolean {
  for (const entry of allowedUsers) {
    const s = String(entry).trim();
    if (s.startsWith("@")) {
      if (from.username && `@${from.username}` === s) return true;
    } else if (/^\d+$/.test(s)) {
      if (Number(s) === from.id) return true;
    } else if (
      from.username &&
      from.username.toLowerCase() === s.toLowerCase()
    ) {
      return true;
    }
  }
  return false;
}
