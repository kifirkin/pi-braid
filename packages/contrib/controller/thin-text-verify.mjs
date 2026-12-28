// Pure text normalization and conservative match decisions for verifying
// typed text against OCR output on thin-AX surfaces. No OS side effects here;
// capture and OCR execution live in adapters.mjs (createThinTextVerifier).

export function normalizeTypedText(value) {
  return String(value ?? "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
}

const PROMPT_PATTERN =
  /(?:[a-z]:\\[^>\n]{0,80}>|(?:^|\s)[\w.@-]{0,40}[%$#>]\s*(?:\S|$))/iu;

function hasClearScreenText(observed) {
  if (PROMPT_PATTERN.test(observed)) return true;
  const words = observed.match(/[\p{L}]{2,}/gu) ?? [];
  return words.length >= 3;
}

/**
 * Compare OCR text against typed text:
 * "match" | "mismatch" | "inconclusive".
 *
 * Retro pixel fonts and low-DPI canvas glyphs routinely misread OCR (`0`/`O`,
 * `1`/`l`, `rn`/`m`) and line wraps split commands across lines. Reporting a
 * mismatch on weak evidence would false-fail typing that actually succeeded,
 * so only substantial (>=12 normalized chars), clearly readable screen text
 * (prompt marker or >=3 letter words) that lacks the expected text counts as
 * a mismatch; everything else is inconclusive.
 */
export function typedTextMatchLevel(observedText, expectedText) {
  const expected = normalizeTypedText(expectedText);
  const observed = normalizeTypedText(observedText);
  if (!expected || !observed) return "inconclusive";
  if (observed.includes(expected)) return "match";
  if (expected.length > 60) {
    const prefix = expected.slice(0, 25);
    const suffix = expected.slice(-25);
    const prefixAt = observed.indexOf(prefix);
    if (prefixAt !== -1) {
      const suffixAt = observed.indexOf(suffix, prefixAt + prefix.length);
      if (suffixAt !== -1) return "match";
    }
  }
  if (observed.length < 12) return "inconclusive";
  return hasClearScreenText(observed) ? "mismatch" : "inconclusive";
}

export function boundedObservedSnippet(text, maxChars = 200) {
  return String(text ?? "").slice(-Math.max(1, maxChars));
}
