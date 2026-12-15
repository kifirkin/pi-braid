/**
 * Transport-mode guards and neutralization: `isBalancedMarkdown` for
 * Telegram's legacy `Markdown` parse_mode, `hasHtmlTags` / `stripHtmlTags`
 * for raw HTML bodies, and `neutralizeMarkdownMarkers` for stripping paired
 * Markdown markers outside code/pre spans.
 */

import { TELEGRAM_HTML_TAGS, parseTelegramTagAt } from "./html-check.js";

/**
 * Pragmatic guard for Telegram's `Markdown` parse_mode, which rejects messages
 * with unbalanced emphasis/backtick/link delimiters. Returns false when the
 * paired-delimiter counts are odd — callers then deliver plain text instead of
 * surfacing a Telegram API error. Heuristic, not a full parser; balanced
 * counts are the common case (bold/code are even-counted anyway).
 *
 * NOTE: this predicate answers only "would Telegram accept this as Markdown?"
 * — it intentionally says `true` for a raw-HTML body (no Markdown markers to
 * be unbalanced). Mode selection for delivery MUST combine it with
 * `hasHtmlTags` (see `resolveDeliveryFormat`) so an HTML body is shipped as
 * HTML (or its tags neutralized) rather than leaking raw tags under Markdown.
 */
export function isBalancedMarkdown(text: string): boolean {
  if (!text) return true;
  const count = (ch: string): number => text.split(ch).length - 1;
  // **bold** openers/closers must pair: even count of "**" tokens. A lone
  // "**" (e.g. "**bold" missing its close) IS unbalanced in Telegram.
  const boldOpeners = text.split("**").length - 1;
  if (boldOpeners % 2 !== 0) return false;
  // After removing `**` pairs, any leftover single `*` is unbalanced (Telegram
  // also accepts *single-star* emphasis — two stars, i.e. even, is fine).
  const singleStars = text.replace(/\*\*/g, "").split("*").length - 1;
  return (
    singleStars % 2 === 0 &&
    count("_") % 2 === 0 &&
    count("`") % 2 === 0 &&
    count("[") === count("]")
  );
}

// `parse_mode` only picks the TRANSPORT format — it does not transform the
// text. A body carrying the OTHER mode's markup reaches the wire raw under the
// wrong parse_mode (`<b>` shown literally in Markdown mode, `**bold**` shown
// literally in HTML mode). These helpers neutralize the other mode's tokens so
// the intended content renders cleanly; the delivery decision point is
// `resolveDeliveryFormat`.

/** Raw HTML tag anywhere in the text (`<b>`, `</i>`, `<a href=…>`, case-insensitive). */
// Tag recognition is quote-aware (`parseTelegramTagAt`): a `>` inside a quoted
// attribute value is part of the tag, so `<a href="a>b">` is one token and is
// removed whole rather than truncated at the first `>`.

/** True when the text contains a tag Telegram's HTML parser accepts.
 *
 * Tag-shaped is not enough: auto-selecting HTML for a body carrying `<n>` or
 * `<b/>` makes Telegram reject the whole message ("Unsupported start tag"),
 * while as a plain body the same characters reach the reader literally. Only
 * a token whose name is in Telegram's tag set and whose syntax the parser
 * accepts is a signal the body was authored as HTML.
 */
export function hasHtmlTags(text: string): boolean {
  return findTagToken(text) !== null;
}

/** First tag-shaped token Telegram would accept, or null. */
function findTagToken(text: string): { start: number; end: number } | null {
  let i = text.indexOf("<");
  while (i !== -1) {
    const tag = parseTelegramTagAt(text, i);
    if (tag && tag.error === undefined && TELEGRAM_HTML_TAGS.has(tag.name)) {
      return { start: i, end: tag.end };
    }
    i = text.indexOf("<", i + 1);
  }
  return null;
}

/**
 * Neutralize raw HTML tags from text about to be delivered under a NON-HTML
 * (Markdown/plain) parse_mode, so no `<b>`/`</i>` etc. leaks to the wire.
 * `<br>` becomes a newline; the inner content of every other tag is kept
 * (tags are removed, never escaped — Telegram's Markdown/plain modes do not
 * decode HTML entities, so escaping would leak the raw markup anyway).
 */
export function stripHtmlTags(text: string): string {
  const withBreaks = text.replace(/<br\s*\/?>/gi, "\n");
  const out: string[] = [];
  let copied = 0;
  let i = withBreaks.indexOf("<");
  while (i !== -1) {
    const tag = parseTelegramTagAt(withBreaks, i);
    if (tag) {
      out.push(withBreaks.slice(copied, i));
      copied = tag.end;
      i = withBreaks.indexOf("<", tag.end);
    } else {
      i = withBreaks.indexOf("<", i + 1);
    }
  }
  out.push(withBreaks.slice(copied));
  return out.join("");
}

/**
 * Neutralize PAIRED Telegram-Markdown markers from text about to be delivered
 * under HTML (or plain) parse_mode: `**bold**`→`bold`, `_italic_`→`italic`,
 * `` `code` ``→`code`, `[label](url)`→`label`. Only balanced pairs are
 * stripped; a lone `*`/`_`/backtick (math, globs, `snake_case` identifiers) is
 * left untouched — the function never invents structure the author did not
 * write. Telegram Markdown v1 has no heading/list syntax, so `#` and `-` are
 * literal in every mode and need no handling here.
 *
 * Code and pre spans are exempt: their content is literal on the wire, so a
 * `**x**` example inside `<code>` is content, not emphasis (this runs after
 * the conversion, whose code spans are already `<code>`-wrapped).
 */
export function neutralizeMarkdownMarkers(text: string): string {
  const spans = text.split(
    /((?:<code(?:\s[^>]*)?>[\s\S]*?<\/code>|<pre(?:\s[^>]*)?>[\s\S]*?<\/pre>))/gi,
  );
  return spans
    .map((part, i) => (i % 2 === 1 ? part : neutralizeOutsideSpans(part)))
    .join("");
}

/** The marker-stripping rules, applied to a stretch without code/pre spans. */
function neutralizeOutsideSpans(text: string): string {
  return text
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\*\*([^*\n]{1,200})\*\*/g, "$1")
    .replace(/(^|[\s([{*`>])_([^_\n]{1,60}?)_(?=[\s.,;:!?)\]}<]|$)/g, "$1$2")
    .replace(/\[([^\]\n]+)\]\(([^()\s]{1,200})\)/g, "$1");
}
