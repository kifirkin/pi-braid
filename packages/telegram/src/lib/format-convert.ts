/**
 * MarkdownV2-to-HTML conversion (`convertMarkdownV2ToHtml`) and the single
 * delivery-format decision point (`resolveDeliveryFormat`): which parse_mode
 * ships and how the body is neutralized or rewritten for it.
 */

import type { ParseMode } from "./telegram-client.js";
import { checkTelegramHtml, parseTelegramTagAt } from "./html-check.js";
import {
  hasHtmlTags,
  isBalancedMarkdown,
  neutralizeMarkdownMarkers,
  stripHtmlTags,
} from "./format-markdown.js";

/** Per-marker-kind counts produced by `convertMarkdownV2ToHtml`. */
export interface ConversionCounts {
  /** `**x**` → `<b>x</b>` rewrites. */
  bold: number;
  /** `__x__` → `<u>x</u>` rewrites. */
  underline: number;
  /** `~x~` → `<s>x</s>` rewrites. */
  strike: number;
  /** `||x||` → `<tg-spoiler>x</tg-spoiler>` rewrites. */
  spoiler: number;
  /** `` `x` `` → `<code>x</code>` rewrites. */
  code: number;
}

/** Result of `convertMarkdownV2ToHtml`: the rewritten text plus its counts. */
export interface MarkdownV2Conversion {
  text: string;
  converted: ConversionCounts;
}

/** HTML entity reference (named, decimal, hex) — already wire-ready text. */
const HTML_ENTITY_AT_RE = /&(?:[a-zA-Z][a-zA-Z0-9]*|#\d+|#x[0-9a-fA-F]+);/y;

/** Escape the three characters Telegram's HTML parser reserves. */
function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Zero counts: the conversion was refused, nothing was rewritten. */
function zeroCounts(): ConversionCounts {
  return { bold: 0, underline: 0, strike: 0, spoiler: 0, code: 0 };
}

/**
 * Replace every tag-shaped token and HTML entity of `text` with a placeholder
 * produced by `protect`, so the escaping and emphasis passes leave them alone.
 * Tag-shaped means `parseTelegramTagAt` found the closing `>`: an unclosed or
 * unrecognizable `<` stays literal text and is escaped with the rest.
 */
function protectWireTokens(
  text: string,
  slot: string,
  protect: (raw: string) => string,
): string {
  const out: string[] = [];
  let copied = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "<") {
      const tag = parseTelegramTagAt(text, i);
      if (tag) {
        out.push(text.slice(copied, i), protect(text.slice(i, tag.end)));
        i = tag.end;
        copied = i;
        continue;
      }
      i++;
      continue;
    }
    if (ch === "&") {
      HTML_ENTITY_AT_RE.lastIndex = i;
      const match = HTML_ENTITY_AT_RE.exec(text);
      if (match) {
        out.push(text.slice(copied, i), protect(match[0]));
        i += match[0].length;
        copied = i;
        continue;
      }
    }
    i++;
  }
  out.push(text.slice(copied));
  return out.join("");
}

/**
 * Pick a character absent from `text` to delimit internal placeholders. The
 * slot references are then unforgeable: a U+E000..U+E003 sequence written by
 * the author stays their characters instead of being read as a slot.
 */
function pickPlaceholderChar(text: string): string {
  const used = new Set(text);
  for (let code = 0xe000; code <= 0xf8ff; code++) {
    const ch = String.fromCharCode(code);
    if (!used.has(ch)) return ch;
  }
  return "\uE000";
}

/**
 * Rewrite MarkdownV2-style emphasis that Telegram's legacy `Markdown`
 * parse_mode does not understand into its HTML equivalent: `**x**` →
 * `<b>x</b>`, `__x__` → `<u>x</u>`, `~x~` → `<s>x</s>` and `||x||` →
 * `<tg-spoiler>x</tg-spoiler>`, plus paired backticks → `<code>x</code>`.
 * Left as-is those shapes reach the wire literally under legacy Markdown and
 * plain text.
 *
 * Only clean single-line pairs convert: delimiter runs (`~~x~~`), spaced/
 * operator forms (`cd ~ && ls ~`, `x || y || z`), word-adjacent `__`
 * (`snake__case__name`) and pairs whose inner text spans a newline or a code
 * span stay literal. Pairs may wrap arbitrarily long text: a length cap on the
 * inner text would leave a long bolded paragraph shipping raw `**`.
 *
 * The result is validated against Telegram's HTML parser before it is
 * returned. A conversion whose output would not parse — crossing delimiter
 * pairs (`__a ~b__ c~` would become `<u>a <s>b</u> c</s>`), an unbalanced or
 * attribute-broken author tag, an interleaved tag pair — is refused: the
 * original text comes back with zero counts, the caller's unconverted path
 * stays in charge and the body ships as authored. `renderedCap` refuses a
 * conversion whose result would cross a caller-imposed wire cap (the plain
 * send path passes the configured `sendMaxChars`), so converted bodies never
 * silently ship over the owner's cap.
 *
 * Inside an accepted conversion the output is safe for Telegram's HTML
 * parser: text outside tags, entities and code spans has `&`, `<` and `>`
 * escaped (a stray `<` is fatal to Telegram), authors' tags and entities stay
 * wire-ready, and code-span content is escaped inside `<code>`. The caller
 * decides when to deliver the result: see `resolveDeliveryFormat`.
 */
export function convertMarkdownV2ToHtml(
  text: string,
  opts: { renderedCap?: number } = {},
): MarkdownV2Conversion {
  const slot = pickPlaceholderChar(text);
  const codeSpans: string[] = [];
  // Protect code spans first: their content must stay literal for the
  // emphasis passes below (a `**x**` example inside `code` is not bold).
  let out = text.replace(/`([^`\n]+)`/g, (_m, inner: string) => {
    codeSpans.push(inner);
    return `${slot}c${codeSpans.length - 1}${slot}`;
  });
  // Protect author HTML (every tag-shaped token, Telegram's tag set or not)
  // and entities so the escaping pass leaves them wire-ready. A tag the
  // validation below refuses takes the whole conversion down with it.
  const protectedParts: string[] = [];
  out = protectWireTokens(out, slot, (raw: string) => {
    protectedParts.push(raw);
    return `${slot}p${protectedParts.length - 1}${slot}`;
  });
  out = escapeHtmlText(out);
  let bold = 0;
  out = out.replace(/\*\*([^*\n]+)\*\*/g, (_m, inner: string) => {
    bold++;
    return `<b>${inner}</b>`;
  });
  let underline = 0;
  // Boundary guards mirror `neutralizeMarkdownMarkers`: a word-adjacent
  // `__` (snake__case__name) is an identifier, not emphasis.
  out = out.replace(
    /(^|[\s([{*`>])__([^_\n]+?)__(?=[\s.,;:!?)\]}<]|$)/g,
    (_m, pre: string, inner: string) => {
      underline++;
      return `${pre}<u>${inner}</u>`;
    },
  );
  let strike = 0;
  // MarkdownV2 strikethrough is a SINGLE-tilde pair, and a `~` adjacent to
  // another `~` (GFM `~~x~~`) is no MarkdownV2 delimiter: the guards exclude
  // tilde runs, so `~~x~~` stays whole instead of being half-rewritten into
  // `~<s>x</s>~`. Whitespace at an inner edge marks prose (`cd ~ && ls ~`),
  // not formatting, and stays literal.
  out = out.replace(
    /(^|[\s([{*`>])~(?!~)([^\s~](?:[^~\n]*[^\s~])?)~(?!~)(?=[\s.,;:!?)\]}<]|$)/g,
    (_m, pre: string, inner: string) => {
      strike++;
      return `${pre}<s>${inner}</s>`;
    },
  );
  let spoiler = 0;
  // `||` is MarkdownV2's spoiler delimiter and also the logical-OR operator in
  // prose and shell; the inner-edge rule keeps `x || y || z` literal.
  out = out.replace(
    /(^|[\s([{*`>])\|\|([^\s|](?:[^|\n]*[^\s|])?)\|\|(?=[\s.,;:!?)\]}<]|$)/g,
    (_m, pre: string, inner: string) => {
      spoiler++;
      return `${pre}<tg-spoiler>${inner}</tg-spoiler>`;
    },
  );
  // Restore in ONE pass: a restored value is never rescanned, so a protected
  // attribute value cannot be re-read as a code-slot reference, an author's
  // slot-shaped characters stay their characters, and an unknown slot is
  // returned verbatim instead of being deleted.
  const slotRe = new RegExp(`${slot}([cp])(\\d+)${slot}`, "g");
  out = out.replace(slotRe, (_m, kind: string, index: string) => {
    const i = Number(index);
    if (kind === "c") {
      const inner = codeSpans[i];
      return inner !== undefined ? `<code>${escapeHtmlText(inner)}</code>` : _m;
    }
    const part = protectedParts[i];
    return part !== undefined ? part : _m;
  });
  const counts: ConversionCounts = {
    bold,
    underline,
    strike,
    spoiler,
    code: codeSpans.length,
  };
  // Refuse instead of emitting wire text Telegram rejects: the caller's
  // unconverted path then delivers the body as authored (Markdown/plain) or
  // strips the author's tags for a Markdown request.
  if (opts.renderedCap !== undefined && out.length > opts.renderedCap) {
    return { text, converted: zeroCounts() };
  }
  if (!checkTelegramHtml(out).ok) {
    return { text, converted: zeroCounts() };
  }
  return { text: out, converted: counts };
}

/** Result of `resolveDeliveryFormat`: which parse_mode ships + the body for it. */
export interface DeliveryFormat {
  /** parse_mode to ship (undefined = plain text). */
  parseMode: ParseMode | undefined;
  /** Body transformed (neutralized) so it renders cleanly in `parseMode`. */
  text: string;
  /** True when an explicit Markdown request falls back to plain text (unbalanced). */
  downgraded?: boolean;
  /**
   * Per-kind counts when MarkdownV2-style markers were rewritten to HTML and
   * the message ships as HTML (so the caller can report what happened).
   */
  converted?: ConversionCounts;
}

/**
 * Single decision point for "which parse_mode ships + how the body is
 * sanitized to it". The caller's explicit mode wins; with no request,
 * a body containing raw HTML tags auto-selects HTML (so `<b>` renders instead
 * of leaking); otherwise the body ships as-is plain — preserving the legacy
 * default. Cross-mode tokens are neutralized so no markup meant for the other
 * mode reaches the wire raw:
 *   - MarkdownV2 delimiter pairs present (`**x**` bold, `__x__` underline,
 *     `~x~` strikethrough, `||x||` spoiler) in a clean single-line shape:
 *     converted to HTML and shipped as HTML whatever was requested — under
 *     legacy Markdown or plain those shapes would show literally. Runs
 *     (`~~x~~`), spaced/operator forms (`x ~ y ~ z`), word-adjacent `__` and
 *     pairs whose conversion would cross or unbalance tags stay literal, and
 *     the conversion reports zero counts (see `convertMarkdownV2ToHtml`).
 *   - HTML requested/auto-selected: Markdown markers stripped, HTML kept live.
 *   - Markdown requested + raw HTML present: tags stripped to inner text, then
 *     the Markdown balance guard still applies (unbalanced → plain + downgraded).
 *   - Markdown requested + no HTML: balance guard only (legacy safeParseMode).
 *
 * `detectMarkdown` (the live-update crafted-summary path) opts a NO-REQUEST
 * body into active Markdown detection:
 * raw HTML → HTML (markers neutralized); balanced Markdown → Markdown;
 * anything else → plain. Without it the no-request default stays plain — the
 * two behaviors differ only on a marker-free/balanced no-request body.
 *
 * `renderedCap` is the wire cap the caller's mode accepts: a conversion whose
 * result would exceed it is refused (the body ships as authored) so tag
 * overhead never pushes a body past a configured `sendMaxChars`.
 */
export function resolveDeliveryFormat(
  requested: ParseMode | undefined,
  text: string,
  detectMarkdown: boolean = false,
  renderedCap?: number,
): DeliveryFormat {
  // MarkdownV2 delimiter pairs (`**x**` bold, `__x__` underline, `~x~`
  // strikethrough, `||x||` spoiler) are not legacy Markdown: left as-is they
  // would reach the wire literally under BOTH Markdown (legacy) and plain.
  // Rewrite them to HTML and ship HTML, whatever was requested, so the body
  // renders the way its author meant; any other legacy markers are then
  // neutralized and raw tags the author already wrote stay live, so a mixed
  // body ends up fully HTML with no raw Markdown left. A conversion that would
  // not parse (crossing pairs, unbalanced author tags) or that would cross the
  // caller's cap reports zero counts and is skipped.
  const conv = convertMarkdownV2ToHtml(
    text,
    renderedCap !== undefined ? { renderedCap } : {},
  );
  const counts = conv.converted;
  const converted =
    counts.bold + counts.underline + counts.strike + counts.spoiler > 0
      ? counts
      : undefined;
  if (converted) {
    return {
      parseMode: "HTML",
      text: neutralizeMarkdownMarkers(conv.text),
      converted,
    };
  }

  const html = hasHtmlTags(text);
  if (requested === "HTML" || (requested === undefined && html)) {
    return { parseMode: "HTML", text: neutralizeMarkdownMarkers(text) };
  }
  if (requested === "Markdown") {
    if (html) {
      const stripped = stripHtmlTags(text);
      if (isBalancedMarkdown(stripped)) {
        return { parseMode: "Markdown", text: stripped };
      }
      return { parseMode: undefined, text: stripped, downgraded: true };
    }
    if (!isBalancedMarkdown(text)) {
      return { parseMode: undefined, text, downgraded: true };
    }
    return { parseMode: "Markdown", text };
  }
  // No explicit request and no HTML. Legacy no-request default is plain;
  // when `detectMarkdown` is set, actively pick up balanced Markdown so a
  // crafted body never leaks raw markup under the wrong transport.
  if (detectMarkdown && isBalancedMarkdown(text)) {
    return { parseMode: "Markdown", text };
  }
  return { parseMode: undefined, text };
}
