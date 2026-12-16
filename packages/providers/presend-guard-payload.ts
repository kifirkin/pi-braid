/**
 * Payload sizing and candidate stubbing for the pre-send payload guard: the
 * char estimate over message content, the serialized-byte measurement and its
 * thresholds, the stub text, and the oversized-string collection and stubbing
 * the shrink pass drives.
 */

/**
 * Estimate the char size of one message content (string or block array).
 * Text blocks count their text; image_url blocks count their URL string
 * (base64 data URLs dominate real 413 bodies); unknown shapes fall back to
 * their JSON length.
 */
export function estimateMessageContentChars(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) {
    if (content == null) return 0;
    try {
      return JSON.stringify(content).length;
    } catch {
      return 0;
    }
  }
  let total = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as {
      type?: string;
      text?: unknown;
      image_url?: { url?: unknown };
      data?: unknown;
    };
    if (b.type === "text" && typeof b.text === "string") total += b.text.length;
    else if (b.type === "image_url" && typeof b.image_url?.url === "string")
      total += b.image_url.url.length;
    else if (b.type === "image" && typeof b.data === "string")
      total += b.data.length;
    else if (b.type != null) {
      try {
        total += JSON.stringify(block).length;
      } catch {
        /* unserializable block — ignore */
      }
    }
  }
  return total;
}

/** Estimate the whole payload's char size (messages array; JSON fallback). */
export function estimatePayloadChars(payload: unknown): number {
  if (!payload || typeof payload !== "object") return 0;
  const messages = (payload as Record<string, unknown>).messages;
  if (!Array.isArray(messages)) {
    try {
      return JSON.stringify(payload).length;
    } catch {
      return 0;
    }
  }
  let total = 0;
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    total += estimateMessageContentChars(
      (msg as Record<string, unknown>).content,
    );
  }
  return total;
}

/** The byte arm: a 413 measures SERIALIZED BYTES, so a body far inside the
 *  token budget can still be refused, and the token arm can never fire for it.
 *  It acts only against a cap the operator declared — inventing a byte number
 *  would shrink legitimate large-window requests, a worse failure than a loud
 *  413. Below this share of the cap the char estimate is trusted: a char is
 *  one UTF-16 unit while the UTF-8 byte count of the same text is at least as
 *  large, so the estimate is a lower bound and no serialization is spent. */
export const BYTE_MEASURE_FRACTION = 0.6;

/** Byte-arm candidate floor. The token arm's 256KB floor leaves every mid-size
 *  tool result in place, and a megabyte of 20-100KB results is exactly the
 *  body a transport refuses. */
export const BYTE_SHRINK_MIN_CHARS = 8_192;

/** A payload's size on the wire, and whether it was serialized to find it. */
export interface PayloadSize {
  bytes: number;
  measured: boolean;
}

/** Measure a payload in bytes. Above `exactAbove` the payload is serialized
 *  once and its UTF-8 JSON length used; below it the char estimate stands as a
 *  lower bound and no serialization is spent. */
export function measurePayloadBytes(
  payload: unknown,
  estChars: number,
  exactAbove: number,
): PayloadSize {
  if (!(estChars > exactAbove)) return { bytes: estChars, measured: false };
  try {
    const json = JSON.stringify(payload);
    if (typeof json !== "string") return { bytes: estChars, measured: false };
    return { bytes: Buffer.byteLength(json, "utf8"), measured: true };
  } catch {
    return { bytes: estChars, measured: false };
  }
}

/** Build the stub text for one shrunk string (brief format, ~500 char head). */
export function buildPresendStub(
  label: string,
  bytes: number,
  path: string,
  text: string,
): string {
  let stub = `[offloaded: ${label} result, ${bytes} bytes — flushed to disk: ${path}]`;
  const head = text.slice(0, 500);
  if (head) stub += `\n[first ${head.length} chars: ${head}]`;
  return stub;
}

/** One oversized string found in a request message. */
interface OversizedString {
  messageIndex: number;
  blockIndex: number; // -1 → the whole content is this string
  text: string;
  kind: "text" | "image-url";
}

/** Strings of at least `floorChars` in the messages, largest first. */
export function collectOversizedStrings(
  messages: unknown[],
  floorChars: number,
): OversizedString[] {
  const found: OversizedString[] = [];
  messages.forEach((msg, messageIndex) => {
    if (!msg || typeof msg !== "object") return;
    const content = (msg as Record<string, unknown>).content;
    if (typeof content === "string") {
      if (content.length >= floorChars && !content.startsWith("[offloaded:")) {
        found.push({
          messageIndex,
          blockIndex: -1,
          text: content,
          kind: "text",
        });
      }
    } else if (Array.isArray(content)) {
      (content as unknown[]).forEach((block, blockIndex) => {
        if (!block || typeof block !== "object") return;
        const b = block as {
          type?: string;
          text?: unknown;
          image_url?: { url?: unknown };
        };
        if (
          b.type === "text" &&
          typeof b.text === "string" &&
          b.text.length >= floorChars
        ) {
          found.push({ messageIndex, blockIndex, text: b.text, kind: "text" });
        } else if (
          b.type === "image_url" &&
          typeof b.image_url?.url === "string" &&
          b.image_url.url.length >= floorChars
        ) {
          found.push({
            messageIndex,
            blockIndex,
            text: b.image_url.url,
            kind: "image-url",
          });
        }
      });
    }
  });
  found.sort((a, b) => b.text.length - a.text.length);
  return found;
}

/** Apply one stub to a cloned message at (messageIndex, blockIndex). */
export function stubMessage(
  messages: unknown[],
  cand: OversizedString,
  stub: string,
): void {
  const original = messages[cand.messageIndex] as
    | Record<string, unknown>
    | undefined;
  if (!original || typeof original !== "object") return;
  if (cand.blockIndex === -1) {
    messages[cand.messageIndex] = { ...original, content: stub };
    return;
  }
  const content = original.content;
  if (!Array.isArray(content)) return;
  const blocks = [...(content as unknown[])];
  const block = blocks[cand.blockIndex];
  if (!block || typeof block !== "object") return;
  // A base64 image block is REPLACED (type + body change); a text block keeps
  // its other fields (toolCallId-adjacent metadata never rides on blocks).
  blocks[cand.blockIndex] =
    cand.kind === "text"
      ? { ...(block as object), text: stub }
      : { type: "text", text: stub };
  messages[cand.messageIndex] = { ...original, content: blocks };
}
