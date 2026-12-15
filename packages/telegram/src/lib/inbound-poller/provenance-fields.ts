/**
 * Low-level readers for Bot API fields: presence, ids, dates, names, and the
 * t.me link reconstructed from origin ids.
 */

import { oneLineName } from "./text-safety.js";
import type { ForwardOriginRead, IncomingForwardOrigin } from "./types.js";

/** Arrays and null are not records here: the Bot API sends JSON objects. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * A field is present when it carries a value. `null` counts as absent: the Bot
 * API omits optional fields rather than nulling them, so a null is a
 * serializer's spelling of "absent", not a broken value.
 */
export function fieldPresent(
  holder: Record<string, unknown>,
  key: string,
): boolean {
  return holder[key] !== undefined && holder[key] !== null;
}

/** Unix seconds to ISO 8601, or undefined when the value cannot BE a date. */
export function isoFromUnixSeconds(seconds: unknown): string | undefined {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) {
    return undefined;
  }
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** A present date field: ISO when readable, otherwise the reason it is not. */
export function readOriginDate(
  value: unknown,
  label: string,
): { iso?: string; error?: string } {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return { error: `${label} is not a number (${typeof value})` };
  }
  const iso = isoFromUnixSeconds(value);
  if (!iso) return { error: `${label} is out of range (${value})` };
  return { iso };
}

/**
 * A chat, message or user id. A value that is PRESENT but is not an id is a
 * broken origin rather than an absent fact: swallowing it would silently cost
 * the link, and a lost link is invisible while a reported one is checkable.
 */
export function readId(
  holder: Record<string, unknown>,
  key: string,
  label: string,
): { id?: number; error?: string } {
  if (!fieldPresent(holder, key)) return {};
  const value = holder[key];
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value === 0
  ) {
    return { error: `${label} is not an id (${typeof value})` };
  }
  return { id: value };
}

/** A nested object field: absent is fine, present-but-not-an-object is a broken origin. */
export function readNested(
  holder: Record<string, unknown>,
  key: string,
  label: string,
): { value?: Record<string, unknown>; error?: string } {
  if (!fieldPresent(holder, key)) return {};
  const value = holder[key];
  if (!isRecord(value)) return { error: `${label} is not an object` };
  return { value };
}

/** A signature string: absent is fine, another type is a broken origin. */
export function readSignature(
  holder: Record<string, unknown>,
  key: string,
  label: string,
): { signature?: string; error?: string } {
  if (!fieldPresent(holder, key)) return {};
  const value = holder[key];
  if (typeof value !== "string") return { error: `${label} is not a string` };
  return { signature: oneLineName(value) };
}

/** Chat title, then first/last name, then username: the best name the object carries. */
export function displayName(
  source: Record<string, unknown>,
): string | undefined {
  if (typeof source.title === "string" && source.title.trim()) {
    return source.title;
  }
  const first = typeof source.first_name === "string" ? source.first_name : "";
  const last = typeof source.last_name === "string" ? source.last_name : "";
  const full = `${first} ${last}`.trim();
  if (full) return full;
  if (typeof source.username === "string" && source.username.trim()) {
    return source.username;
  }
  return undefined;
}

/** A chat's public username, when it has one (a private channel has none). */
export function chatUsername(
  source: Record<string, unknown>,
): string | undefined {
  const value = source.username;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replace(/^@/, "");
  return trimmed || undefined;
}

/** Bot API channel/supergroup ids are -(10^12 + raw); a plain group id is not. */
const CHANNEL_ID_OFFSET = 1_000_000_000_000;
const CHANNEL_ID_MIN = -(CHANNEL_ID_OFFSET + 1);

/**
 * The t.me link for an origin, reconstructed from ids only.
 *
 * Two cases, stated. A public username gives `https://t.me/<username>/<id>`,
 * the form Telegram uses for public chats. A channel-range chat id gives
 * `https://t.me/c/<internal>/<id>`, where `<internal>` is the MTProto channel
 * id `-botApiId - 1000000000000` (the Bot API id with its `-100` prefix
 * stripped). That is the private message-link form, and it is why a private
 * channel's post still has an address even though its Chat carries no
 * username. Anything else returns NOTHING: an origin with no username and no
 * channel id has no address, and a guessed link is worse than none because it
 * looks checkable. A /c/ link opens only for someone already inside that chat,
 * so even a correct link names the origin rather than making it readable.
 */
export function forwardOriginLink(
  origin: Pick<IncomingForwardOrigin, "username" | "chatId" | "messageId">,
): string | undefined {
  const messageId = origin.messageId;
  if (typeof messageId !== "number" || !Number.isSafeInteger(messageId)) {
    return undefined;
  }
  if (messageId <= 0) return undefined;
  if (origin.username) {
    const username = origin.username.replace(/^@/, "");
    if (username) {
      return `https://t.me/${encodeURIComponent(username)}/${messageId}`;
    }
  }
  const chatId = origin.chatId;
  if (typeof chatId !== "number" || !Number.isSafeInteger(chatId)) {
    return undefined;
  }
  if (chatId > CHANNEL_ID_MIN) return undefined;
  const internal = -chatId - CHANNEL_ID_OFFSET;
  if (!Number.isSafeInteger(internal) || internal <= 0) return undefined;
  return `https://t.me/c/${internal}/${messageId}`;
}

/** Attach the reconstructed link, when the origin carries the ids for one. */
export function withLink(origin: IncomingForwardOrigin): ForwardOriginRead {
  const link = forwardOriginLink(origin);
  return { origin: link ? { ...origin, link } : origin };
}

/** Spread-ready name field: absent when there is no name, never an empty string. */
export function nameField(name: string | undefined): { name?: string } {
  const clean = oneLineName(name);
  return clean ? { name: clean } : {};
}

/** Spread-ready username field: absent when the chat has none. */
export function usernameField(username: string | undefined): {
  username?: string;
} {
  return username ? { username } : {};
}

/** Spread-ready title field for a chat that sent on its own behalf. */
export function titleField(source: Record<string, unknown> | undefined): {
  title?: string;
} {
  const title = oneLineName(source ? displayName(source) : undefined);
  return title ? { title } : {};
}
