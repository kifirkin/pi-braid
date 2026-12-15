/**
 * Reply reference extraction: reads `reply_to_message` into the envelope's
 * reply context without touching the delivery path.
 */

import type { IncomingReplyContext } from "./types.js";
import { oneLineExcerpt } from "./text-safety.js";

/**
 * Read the reply reference from the update the poller already holds.
 *
 * Never throws and never fetches: an absent, malformed, or partly readable
 * `reply_to_message` degrades the REFERENCE (the id alone, or nothing) and
 * leaves the delivery untouched — this channel's contract is that an owner
 * message is never dropped, and a richer envelope must not weaken it.
 */
export function extractReplyContext(
  message: unknown,
  botId?: number,
): IncomingReplyContext | undefined {
  if (message === null || typeof message !== "object") return undefined;
  const raw = (message as { reply_to_message?: unknown }).reply_to_message;
  if (raw === null || typeof raw !== "object") return undefined;
  const reply = raw as {
    message_id?: unknown;
    from?: unknown;
    text?: unknown;
    caption?: unknown;
  };
  if (
    typeof reply.message_id !== "number" ||
    !Number.isFinite(reply.message_id)
  ) {
    return undefined;
  }
  const from = reply.from;
  const sender =
    from !== null && typeof from === "object"
      ? (from as { id?: unknown; is_bot?: unknown })
      : undefined;
  const excerptText =
    typeof reply.text === "string" && reply.text.trim()
      ? reply.text
      : typeof reply.caption === "string" && reply.caption.trim()
        ? reply.caption
        : undefined;
  const excerpt = excerptText ? oneLineExcerpt(excerptText) : undefined;
  return {
    messageId: reply.message_id,
    author: classifyReplyAuthor(sender, botId),
    ...(excerpt ? { excerpt } : {}),
  };
}

/**
 * Whose message was replied to. Telegram marks bot senders with `is_bot`; our
 * own id, when the caller knows it, is the only positive proof that a bot
 * message was OURS, so a bot that cannot be proven ours reads as "unknown"
 * rather than claiming authorship we cannot verify.
 */
function classifyReplyAuthor(
  sender: { id?: unknown; is_bot?: unknown } | undefined,
  botId: number | undefined,
): IncomingReplyContext["author"] {
  if (!sender || typeof sender.id !== "number") return "unknown";
  if (typeof botId === "number") {
    if (sender.id === botId) return "agent";
    return sender.is_bot === true ? "unknown" : "owner";
  }
  return sender.is_bot === true ? "agent" : "owner";
}
