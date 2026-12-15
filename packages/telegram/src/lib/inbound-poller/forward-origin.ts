/**
 * Forward-origin reading: the Bot API 7.0 `forward_origin` shape and the
 * pre-7.0 `forward_*` fields, plus the clock classification they imply.
 */

import {
  chatUsername,
  displayName,
  fieldPresent,
  isRecord,
  nameField,
  readId,
  readNested,
  readOriginDate,
  readSignature,
  usernameField,
  withLink,
} from "./provenance-fields.js";
import { oneLineName } from "./text-safety.js";
import type { ForwardOriginRead, IncomingTimeSource } from "./types.js";

/**
 * Read the forward origin from the update the poller already holds.
 *
 * Never throws, never fetches: the same contract as extractReplyContext, one
 * field over. A forward that cannot be read costs the ORIGIN, recorded in
 * `originError` with the field that failed, and never the message: the seat
 * may lose the provenance of one message but must never lose the message.
 *
 * Malformed is narrower than it sounds. A field Telegram OMITS stays absent
 * (an omission is not a defect, and nothing is guessed to fill it), while a
 * field that is PRESENT with the wrong type, or a `type` naming no known
 * kind, makes the whole origin unreadable rather than half-invented. A
 * half-read origin is the one failure mode worth refusing: it would present a
 * guess with the same confidence as a fact.
 *
 * `forward_origin` wins whenever it is present. The legacy fields are read
 * only when it is absent, because Telegram sends one shape or the other and a
 * broken modern field must not be silently replaced by a shape that may
 * disagree with it.
 */
export function extractForwardOrigin(message: unknown): ForwardOriginRead {
  if (!isRecord(message)) return {};
  if (fieldPresent(message, "forward_origin")) {
    return readModernOrigin(message.forward_origin);
  }
  return readLegacyOrigin(message);
}

/** `forward_origin` (Bot API 7.0+): a MessageOrigin discriminated by `type`. */
function readModernOrigin(raw: unknown): ForwardOriginRead {
  if (!isRecord(raw)) return { originError: "forward_origin is not an object" };
  const type = raw.type;
  if (typeof type !== "string" || !type) {
    return { originError: "forward_origin carries no type" };
  }
  const date = fieldPresent(raw, "date")
    ? readOriginDate(raw.date, "forward_origin.date")
    : {};
  if (date.error) return { originError: date.error };
  const signature = readSignature(
    raw,
    "author_signature",
    "forward_origin.author_signature",
  );
  if (signature.error) return { originError: signature.error };

  switch (type) {
    case "user": {
      const sender = readNested(
        raw,
        "sender_user",
        "forward_origin.sender_user",
      );
      if (sender.error) return { originError: sender.error };
      const userId = sender.value
        ? readId(sender.value, "id", "forward_origin.sender_user.id")
        : {};
      if (userId.error) return { originError: userId.error };
      return withLink({
        kind: "user",
        ...(userId.id !== undefined ? { userId: userId.id } : {}),
        ...(sender.value ? nameField(displayName(sender.value)) : {}),
        ...(date.iso ? { dateIso: date.iso } : {}),
      });
    }
    case "hidden_user": {
      if (
        fieldPresent(raw, "sender_user_name") &&
        typeof raw.sender_user_name !== "string"
      ) {
        return {
          originError: "forward_origin.sender_user_name is not a string",
        };
      }
      // The one kind with NO id anywhere: Telegram withholds the sender, so
      // the origin carries a name and nothing a link could be built from.
      return withLink({
        kind: "hidden_user",
        ...nameField(
          typeof raw.sender_user_name === "string"
            ? raw.sender_user_name
            : undefined,
        ),
        ...(date.iso ? { dateIso: date.iso } : {}),
      });
    }
    case "chat": {
      const sender = readNested(
        raw,
        "sender_chat",
        "forward_origin.sender_chat",
      );
      if (sender.error) return { originError: sender.error };
      const chatId = sender.value
        ? readId(sender.value, "id", "forward_origin.sender_chat.id")
        : {};
      if (chatId.error) return { originError: chatId.error };
      return withLink({
        kind: "chat",
        ...(chatId.id !== undefined ? { chatId: chatId.id } : {}),
        ...(sender.value ? nameField(displayName(sender.value)) : {}),
        ...(sender.value ? usernameField(chatUsername(sender.value)) : {}),
        ...(signature.signature ? { signature: signature.signature } : {}),
        ...(date.iso ? { dateIso: date.iso } : {}),
      });
    }
    case "channel": {
      const chat = readNested(raw, "chat", "forward_origin.chat");
      if (chat.error) return { originError: chat.error };
      const chatId = chat.value
        ? readId(chat.value, "id", "forward_origin.chat.id")
        : {};
      if (chatId.error) return { originError: chatId.error };
      const messageId = readId(raw, "message_id", "forward_origin.message_id");
      if (messageId.error) return { originError: messageId.error };
      return withLink({
        kind: "channel",
        ...(chatId.id !== undefined ? { chatId: chatId.id } : {}),
        ...(chat.value ? nameField(displayName(chat.value)) : {}),
        ...(chat.value ? usernameField(chatUsername(chat.value)) : {}),
        ...(signature.signature ? { signature: signature.signature } : {}),
        ...(date.iso ? { dateIso: date.iso } : {}),
        ...(messageId.id !== undefined ? { messageId: messageId.id } : {}),
      });
    }
    default:
      return {
        originError: `forward_origin.type "${oneLineName(type) ?? type}" is not a known origin kind`,
      };
  }
}

/**
 * The pre-7.0 shape, still sent by updates that outlived the field's removal:
 * `forward_from` (a user), `forward_from_chat` + `forward_from_message_id`
 * (chat or channel), `forward_sender_name` (the sender hid their account),
 * with `forward_date` and `forward_signature` alongside. Everything read here
 * is marked `legacy`, so a consumer can tell a reconstruction from a field
 * Telegram still documents.
 */
function readLegacyOrigin(message: Record<string, unknown>): ForwardOriginRead {
  const user = readNested(message, "forward_from", "forward_from");
  if (user.error) return { originError: user.error };
  const chat = readNested(message, "forward_from_chat", "forward_from_chat");
  if (chat.error) return { originError: chat.error };
  const date = fieldPresent(message, "forward_date")
    ? readOriginDate(message.forward_date, "forward_date")
    : {};
  if (date.error) return { originError: date.error };
  const messageId = readId(
    message,
    "forward_from_message_id",
    "forward_from_message_id",
  );
  if (messageId.error) return { originError: messageId.error };
  const signature = readSignature(
    message,
    "forward_signature",
    "forward_signature",
  );
  if (signature.error) return { originError: signature.error };

  if (user.value) {
    const userId = readId(user.value, "id", "forward_from.id");
    if (userId.error) return { originError: userId.error };
    return withLink({
      kind: "user",
      legacy: true,
      ...(userId.id !== undefined ? { userId: userId.id } : {}),
      ...nameField(displayName(user.value)),
      ...(date.iso ? { dateIso: date.iso } : {}),
    });
  }

  if (chat.value) {
    const chatId = readId(chat.value, "id", "forward_from_chat.id");
    if (chatId.error) return { originError: chatId.error };
    const kind = chat.value.type === "channel" ? "channel" : "chat";
    return withLink({
      kind,
      legacy: true,
      ...(chatId.id !== undefined ? { chatId: chatId.id } : {}),
      ...nameField(displayName(chat.value)),
      ...usernameField(chatUsername(chat.value)),
      ...(signature.signature ? { signature: signature.signature } : {}),
      ...(date.iso ? { dateIso: date.iso } : {}),
      ...(messageId.id !== undefined ? { messageId: messageId.id } : {}),
    });
  }

  if (fieldPresent(message, "forward_sender_name")) {
    if (typeof message.forward_sender_name !== "string") {
      return { originError: "forward_sender_name is not a string" };
    }
    return withLink({
      kind: "hidden_user",
      legacy: true,
      ...nameField(message.forward_sender_name),
      ...(date.iso ? { dateIso: date.iso } : {}),
    });
  }

  return {};
}

/**
 * Which clock a consumer holding a timestamp of this message is holding.
 * See IncomingTimeSource for why the three cases are distinct.
 */
export function originTimeSource(read: ForwardOriginRead): IncomingTimeSource {
  if (read.origin?.dateIso) return "origin";
  if (read.origin || read.originError) return "forwarded";
  return "manual";
}
