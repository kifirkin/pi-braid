/**
 * Assemble every provenance fact a message carries once, for every delivery
 * path.
 */

import { extractForwardOrigin, originTimeSource } from "./forward-origin.js";
import {
  chatUsername,
  displayName,
  fieldPresent,
  isRecord,
  isoFromUnixSeconds,
  nameField,
  readId,
  readNested,
  readOriginDate,
  titleField,
  usernameField,
} from "./provenance-fields.js";
import type { IncomingProvenance } from "./types.js";

/**
 * Read every provenance fact the message carries, once, for every delivery
 * path: the forward origin, the arrival clock, the edit time, the bot it came
 * through and the chat it was sent on behalf of. Never throws.
 */
export function readMessageProvenance(message: unknown): IncomingProvenance {
  const raw = isRecord(message) ? message : {};
  const forward = extractForwardOrigin(raw);
  const editedAt = fieldPresent(raw, "edit_date")
    ? readOriginDate(raw.edit_date, "edit_date")
    : {};
  const viaBotRead = readNested(raw, "via_bot", "via_bot");
  const senderChatRead = readNested(raw, "sender_chat", "sender_chat");
  const viaBotId = viaBotRead.value
    ? readId(viaBotRead.value, "id", "via_bot.id")
    : {};
  const senderChatId = senderChatRead.value
    ? readId(senderChatRead.value, "id", "sender_chat.id")
    : {};
  const forwardedAt = isoFromUnixSeconds(raw.date);
  return {
    ...(forwardedAt ? { forwardedAt } : {}),
    ...(forward.origin?.dateIso ? { originDate: forward.origin.dateIso } : {}),
    timeSource: originTimeSource(forward),
    ...(forward.origin ? { origin: forward.origin } : {}),
    ...(forward.originError ? { originError: forward.originError } : {}),
    ...(editedAt.iso ? { editedAt: editedAt.iso } : {}),
    ...(viaBotId.id !== undefined
      ? {
          viaBot: {
            id: viaBotId.id,
            ...(viaBotRead.value
              ? nameField(displayName(viaBotRead.value))
              : {}),
            ...(viaBotRead.value
              ? usernameField(chatUsername(viaBotRead.value))
              : {}),
          },
        }
      : {}),
    ...(senderChatId.id !== undefined
      ? {
          senderChat: {
            id: senderChatId.id,
            ...(senderChatRead.value &&
            typeof senderChatRead.value.type === "string"
              ? { type: senderChatRead.value.type }
              : {}),
            ...titleField(senderChatRead.value),
            ...(senderChatRead.value
              ? usernameField(chatUsername(senderChatRead.value))
              : {}),
          },
        }
      : {}),
  };
}
