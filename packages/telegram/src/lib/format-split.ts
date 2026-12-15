/**
 * Text splitting and chunked delivery for the Telegram wire: the shared
 * 4096-char cap, boundary splitting (`splitLongText` with its `hardChunk`
 * fallback), tag-aware HTML splitting (`splitHtmlText`), and the sequential
 * `sendMessageChunks` sender that attaches the `(i/N)` continuity markers.
 * The splitting helpers are pure; the sender talks only through the injected
 * client.
 */

import type {
  TelegramClient,
  TelegramReplyMarkup,
  TelegramSendResult,
  ParseMode,
} from "./telegram-client.js";
import { parseTelegramTagAt } from "./html-check.js";

/** Telegram hard cap for a single text message (https://core.telegram.org/bots/api#sendmessage). */
export const TELEGRAM_MAX_TEXT_LENGTH = 4096;

/**
 * Split `text` into chunks each <= `maxLen - reserved` chars, preferring
 * paragraph boundaries (blank-line runs), then line boundaries, then word
 * boundaries, then a hard character cut. Never splits mid-word unless a single
 * word itself exceeds the limit. Empty input → []. `reserved` headroom lets
 * callers append a continuity marker without exceeding the Telegram cap.
 */
export function splitLongText(
  text: string,
  maxLen: number = TELEGRAM_MAX_TEXT_LENGTH,
  reserved: number = 0,
): string[] {
  const limit = maxLen - reserved;
  if (!(limit > 0))
    throw new Error("splitLongText: maxLen must exceed reserved");
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= limit) return [trimmed];

  const chunks: string[] = [];
  let buf = "";
  const flush = (): void => {
    if (buf) {
      chunks.push(buf);
      buf = "";
    }
  };
  for (const para of trimmed.split(/\n\s*\n/)) {
    if (para.length > limit) {
      // A single paragraph exceeds the limit — break it further on its own.
      flush();
      for (const part of hardChunk(para, limit)) chunks.push(part);
      continue;
    }
    if (buf && buf.length + 2 + para.length > limit) flush();
    buf = buf ? `${buf}\n\n${para}` : para;
  }
  flush();
  return chunks;
}

/** Break one unit (still > limit) on line → word → char boundaries. */
function hardChunk(s: string, limit: number): string[] {
  const out: string[] = [];
  let rest = s;
  while (rest.length > 0) {
    if (rest.length <= limit) {
      out.push(rest);
      break;
    }
    // Last newline within the limit keeps line sections whole.
    const nl = rest.lastIndexOf("\n", limit);
    if (nl > 0) {
      out.push(rest.slice(0, nl));
      rest = rest.slice(nl + 1);
      continue;
    }
    const sp = rest.lastIndexOf(" ", limit);
    if (sp > 0) {
      out.push(rest.slice(0, sp));
      rest = rest.slice(sp + 1);
      continue;
    }
    // One word longer than the limit — hard cut (last resort).
    out.push(rest.slice(0, limit));
    rest = rest.slice(limit);
  }
  return out.map((c) => c.trim()).filter((c) => c.length > 0);
}

export interface SendChunksOptions {
  token: string;
  chatId: number | string;
  text: string;
  /** parse_mode applied to every chunk (HTML | Markdown). Optional. */
  parseMode?: ParseMode;
  /** Hard cap per chunk (default Telegram's 4096). */
  maxLen?: number;
  /**
   * Inline keyboard attached to the LAST chunk only (decision buttons). A
   * keyboard on an intermediate chunk would sit above the text that still
   * follows it, i.e. on the wrong message.
   */
  replyMarkup?: TelegramReplyMarkup;
}

export interface SendChunksResult {
  ok: boolean;
  /** Number of messages actually delivered. */
  sent: number;
  /** Number of messages planned (1 when the text fits in one message). */
  total: number;
  messageIds: number[];
  error?: string;
}

/**
 * Split HTML text so every chunk parses on its own, for `parse_mode: "HTML"`.
 * Unlike `splitLongText`, a cut never lands inside a tag or entity: the tags
 * open at a cut are closed at the end of the chunk and reopened at the start
 * of the next one, so a long `<b>…</b>` paragraph stays bold on every message
 * instead of breaking the parse with `<b>…</b` / `>` fragments. Cuts inside
 * text prefer word boundaries and fall back to a hard character cut; a single
 * token longer than the limit (a giant word or tag) is emitted whole — an atom
 * is never split, and `sendMessageChunks` refuses an over-cap HTML chunk
 * instead of trimming inside it.
 */
export function splitHtmlText(
  text: string,
  maxLen: number = TELEGRAM_MAX_TEXT_LENGTH,
  reserved: number = 0,
): string[] {
  const limit = maxLen - reserved;
  if (!(limit > 0))
    throw new Error("splitHtmlText: maxLen must exceed reserved");
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= limit) return [trimmed];

  const chunks: string[] = [];
  const open: string[] = [];
  let buf = "";

  const closersLen = (stack: string[]): number =>
    stack.reduce((n, name) => n + name.length + 3, 0); // "</" + name + ">"
  const closerTags = (stack: string[]): string =>
    stack
      .slice()
      .reverse()
      .map((name) => `</${name}>`)
      .join("");
  const reopenTags = (stack: string[]): string =>
    stack.map((name) => `<${name}>`).join("");
  const hasContent = (): boolean => buf.length > reopenTags(open).length;
  const flush = (): void => {
    chunks.push(buf + closerTags(open));
    buf = reopenTags(open);
  };

  let i = 0;
  while (i < trimmed.length) {
    if (trimmed[i] === "<") {
      const tag = parseTelegramTagAt(trimmed, i);
      if (tag) {
        const raw = trimmed.slice(i, tag.end);
        const nextStack = tag.closing ? open.slice(0, -1) : [...open, tag.name];
        if (
          buf.length + raw.length + closersLen(nextStack) > limit &&
          hasContent()
        ) {
          flush();
        }
        buf += raw;
        if (tag.closing) open.pop();
        else open.push(tag.name);
        i = tag.end;
        continue;
      }
    }
    // Text/entity run up to the next "<".
    const nextLt = trimmed.indexOf("<", i);
    const runEnd = nextLt === -1 ? trimmed.length : nextLt;
    let rest = trimmed.slice(i, runEnd);
    i = runEnd;
    while (rest.length > 0) {
      const room = limit - buf.length - closersLen(open);
      if (room <= 0) {
        if (!hasContent()) {
          // The open-tag overhead alone eats the limit (pathological): emit
          // the rest whole rather than loop.
          buf += rest;
          break;
        }
        flush();
        continue;
      }
      if (rest.length <= room) {
        buf += rest;
        break;
      }
      // Prefer a word boundary, then back off an entity that would be cut.
      let cut = room;
      const space = rest.lastIndexOf(" ", room - 1);
      if (space > 0) cut = space;
      const guarded = backOffEntity(rest, cut);
      if (guarded <= 0) {
        if (hasContent()) {
          flush();
          continue;
        }
        buf += rest;
        break;
      }
      cut = guarded;
      buf += rest.slice(0, cut).trimEnd();
      rest = rest.slice(cut).replace(/^\s+/, "");
      flush();
    }
  }
  chunks.push(buf + closerTags(open));
  return chunks.filter((chunk) => chunk.trim().length > 0);
}

/** HTML entity (named, decimal, hex) at the start of `text`. */
const HTML_ENTITY_AT_START_RE =
  /&(?:[a-zA-Z][a-zA-Z0-9]*|#\d+|#x[0-9a-fA-F]+);/y;

/** If the cut falls inside an entity, return the entity's start index. */
function backOffEntity(text: string, cut: number): number {
  const amp = text.lastIndexOf("&", cut);
  if (amp === -1 || amp >= cut) return cut;
  HTML_ENTITY_AT_START_RE.lastIndex = amp;
  const match = HTML_ENTITY_AT_START_RE.exec(text);
  if (match && amp + match[0].length > cut) return amp;
  return cut;
}

/**
 * Pick the splitter for a wire body: HTML bodies go through `splitHtmlText`
 * (tag-aware, with the `(i/N)` marker's length reserved), everything else
 * keeps `splitLongText`'s paragraph→line→word boundaries. The marker length
 * depends on the chunk count, so the reserved headroom is iterated to a fixed
 * point (at most a couple of rounds; counts stay in the low single digits).
 */
function splitForWire(
  text: string,
  maxLen: number,
  parseMode: ParseMode | undefined,
): string[] {
  if (parseMode !== "HTML") return splitLongText(text, maxLen);
  const trimmed = text.trim();
  if (!trimmed) return [];
  let reserved = "\n\n(1/9)".length;
  let chunks = splitHtmlText(trimmed, maxLen, reserved);
  for (let guard = 0; guard < 4; guard++) {
    const needed = `\n\n(1/${Math.max(chunks.length, 2)})`.length;
    if (needed <= reserved) break;
    reserved = needed;
    chunks = splitHtmlText(trimmed, maxLen, reserved);
  }
  return chunks;
}

/**
 * Send a (possibly very long) text as N sequential messages with a `(i/N)`
 * continuity marker on every chunk when N > 1 (single chunk → no marker).
 * Stops on the first delivery failure. Never throws — failures surface as
 * `{ ok:false, error, sent }`.
 */
export async function sendMessageChunks(
  client: Pick<TelegramClient, "sendMessage">,
  opts: SendChunksOptions,
): Promise<SendChunksResult> {
  const maxLen = opts.maxLen ?? TELEGRAM_MAX_TEXT_LENGTH;
  const chunks = splitForWire(opts.text, maxLen, opts.parseMode);
  if (chunks.length === 0) {
    return { ok: true, sent: 0, total: 0, messageIds: [] };
  }
  // A single token longer than the cap (a giant tag) is emitted whole by the
  // splitter; the safety-net trim below would cut it mid-attribute and ship a
  // body Telegram rejects. Refuse the body before anything is sent instead.
  if (opts.parseMode === "HTML") {
    const over = chunks.findIndex(
      (chunk, index) =>
        chunk.length +
          (chunks.length > 1
            ? `\n\n(${index + 1}/${chunks.length})`.length
            : 0) >
        maxLen,
    );
    if (over !== -1) {
      return {
        ok: false,
        sent: 0,
        total: chunks.length,
        messageIds: [],
        error:
          `HTML chunk ${over + 1}/${chunks.length} is ${chunks[over].length} chars; the cap is ${maxLen} ` +
          `and a tag longer than the cap cannot be split without breaking it. ` +
          `NOTHING was sent — shorten the tag or the body.`,
      };
    }
  }
  if (chunks.length === 1) {
    const res = await client.sendMessage(opts.token, opts.chatId, chunks[0], {
      ...(opts.parseMode ? { parseMode: opts.parseMode } : {}),
      ...(opts.replyMarkup ? { replyMarkup: opts.replyMarkup } : {}),
    });
    if (!res.ok) {
      return { ok: false, sent: 0, total: 1, messageIds: [], error: res.error };
    }
    return {
      ok: true,
      sent: 1,
      total: 1,
      messageIds: res.messageId != null ? [res.messageId] : [],
    };
  }

  const total = chunks.length;
  const messageIds: number[] = [];
  let lastError: string | undefined;
  const sendOne = (
    body: string,
    attachMarkup: boolean,
  ): Promise<TelegramSendResult> =>
    client.sendMessage(opts.token, opts.chatId, body, {
      ...(opts.parseMode ? { parseMode: opts.parseMode } : {}),
      ...(attachMarkup && opts.replyMarkup
        ? { replyMarkup: opts.replyMarkup }
        : {}),
    });

  for (let i = 0; i < total; i++) {
    const marker = `\n\n(${i + 1}/${total})`;
    let body = chunks[i] + marker;
    if (body.length > maxLen) {
      // Safety net for the legacy boundary splitter. HTML bodies never reach
      // it: `sendMessageChunks` refused an over-cap HTML chunk above, and
      // `splitHtmlText` reserves the marker, so a trim here would only cut a
      // closing tag.
      body =
        chunks[i].slice(0, Math.max(0, maxLen - marker.length - 1)).trimEnd() +
        "…" +
        marker;
    }
    const res = await sendOne(body, i === total - 1);
    if (res.ok) {
      if (res.messageId != null) messageIds.push(res.messageId);
    } else {
      lastError = res.error;
      break;
    }
  }
  return {
    ok: lastError === undefined,
    sent: messageIds.length,
    total,
    messageIds,
    ...(lastError !== undefined ? { error: lastError } : {}),
  };
}
