/**
 * Rich-format / split-to-fit helpers.
 *
 * Telegram caps a text message at 4096 chars. Rich (possibly long) responses
 * need to fit that limit or be split into several sequential messages. This
 * module is pure + unit-testable (no network): `splitLongText` breaks long
 * text on paragraph → line → word boundaries (never mid-word), `splitHtmlText`
 * does the same for HTML bodies while keeping tags whole (a chunk closes the
 * tags it opens and the next chunk reopens them), and `sendMessageChunks`
 * delivers N sequential messages each with a `(i/N)` continuity marker.
 * `isBalancedMarkdown` is a pragmatic guard: Telegram's `Markdown` parse_mode
 * rejects unbalanced emphasis/links, so callers drop parse_mode (fall back to
 * plain text) when the delimiters are imbalanced.
 *
 * Dialect note: Telegram's `Markdown` parse_mode is the LEGACY dialect —
 * `*bold*`, `_italic_`, `` `code` ``, `[t](u)`. The MarkdownV2 delimiter
 * pairs (`**x**` bold, `__x__` underline, `~x~` strikethrough, `||x||`
 * spoiler) have no legacy meaning; left as-is they reach the wire literally.
 * `convertMarkdownV2ToHtml` rewrites the clean single-line shapes to their
 * HTML equivalents (`<b>`, `<u>`, `<s>`, `<tg-spoiler>`) so
 * `resolveDeliveryFormat` can ship them rendered instead of raw.
 */

export {
  TELEGRAM_MAX_TEXT_LENGTH,
  splitHtmlText,
  splitLongText,
  sendMessageChunks,
} from "./format-split.js";
export type { SendChunksOptions, SendChunksResult } from "./format-split.js";
export {
  hasHtmlTags,
  isBalancedMarkdown,
  neutralizeMarkdownMarkers,
  stripHtmlTags,
} from "./format-markdown.js";
export {
  convertMarkdownV2ToHtml,
  resolveDeliveryFormat,
} from "./format-convert.js";
export type {
  ConversionCounts,
  DeliveryFormat,
  MarkdownV2Conversion,
} from "./format-convert.js";
