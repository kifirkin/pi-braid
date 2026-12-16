/**
 * Decision buttons protocol — the `dec:<token>:<value>` wire format shared by
 * both halves: the send-side keyboard builder (`prepareDecisionOptions`:
 * rows of `{ label, value }` into a `reply_markup`, with the 64-byte
 * callback_data cap enforced before anything is sent) and the receive-side
 * `parseDecisionCallbackData`, `findDecisionOption`,
 * `findDecisionOptionLabel` and `formatDecisionAnswerText`.
 */
import type { TelegramReplyMarkup, TelegramUpdate } from "./telegram-client.js";

/** callback_data prefix that marks a decision-button tap. */
export const DECISION_CALLBACK_PREFIX = "dec:";
/** Telegram's hard limit for callback_data (bytes, UTF-8). */
export const MAX_CALLBACK_DATA_BYTES = 64;
/** Layout limits: 1-2 rows, at most 4 buttons per row (a compact keyboard). */
export const MAX_DECISION_ROWS = 2;
export const MAX_DECISION_BUTTONS_PER_ROW = 4;
/**
 * Token shape: short, no colons (the second colon separates value), URL-safe
 * characters only. Not a secret — a correlation id, so a guess costs nothing.
 */
const DECISION_TOKEN_RE = /^[A-Za-z0-9_-]{1,16}$/;

/**
 * One button: `label` is what the owner sees, `value` what the agent gets.
 * `recommended` marks the agent's own pick for its row (at most one button
 * per row): the rendered text gains a leading `RECOMMENDED_MARK`, and the
 * answer line says whether the tap took it.
 */
export interface DecisionOption {
  label: string;
  value: string;
  recommended?: boolean;
}

/**
 * Prefix on a recommended button's text and on the answer line for a tap of
 * one. A plain glyph, not an emoji sequence: the mark has to survive
 * Telegram's button rendering. Reading it back off the message markup is how
 * a tap says whether it was the recommended one; `callback_data` has no room
 * for the flag (Telegram caps it at 64 bytes).
 */
const RECOMMENDED_MARK = "\u2713 ";

/** Rows of options (Telegram's inline_keyboard layout). */
export type DecisionOptionRows = DecisionOption[][];

export type DecisionPrepOutcome =
  | { ok: true; token: string; keyboard: TelegramReplyMarkup }
  | { ok: false; error: string };

/**
 * Generate a correlation token for a decision keyboard: up to 8 chars of
 * base36. Callers that pass their own `decisionToken` keep it; this is the
 * fallback and its result is returned to the agent in the tool outcome.
 */
export function generateDecisionToken(): string {
  let token = "";
  while (!DECISION_TOKEN_RE.test(token)) {
    token = Math.random().toString(36).slice(2, 10);
  }
  return token;
}

/** The callback_data a button sends back: `dec:<token>:<value>`. */
export function decisionCallbackData(token: string, value: string): string {
  return `${DECISION_CALLBACK_PREFIX}${token}:${value}`;
}

/**
 * Validate `options` + resolve the token, or explain the refusal. Malformed
 * rows are REJECTED (the caller sends nothing): an explicit param that
 * quietly loses its keyboard would leave the agent believing the owner can
 * tap when they cannot. Pinned by tests.
 */
export function prepareDecisionOptions(
  options: unknown,
  requestedToken?: unknown,
): DecisionPrepOutcome {
  if (options === undefined && requestedToken !== undefined) {
    return {
      ok: false,
      error:
        "telegram_send: `decisionToken` requires `options` — the token is the id the buttons echo back",
    };
  }
  if (
    !Array.isArray(options) ||
    options.length === 0 ||
    options.length > MAX_DECISION_ROWS
  ) {
    return {
      ok: false,
      error: `telegram_send: \`options\` must be 1-${MAX_DECISION_ROWS} rows of buttons`,
    };
  }

  const rows: DecisionOptionRows = [];
  for (const [index, row] of options.entries()) {
    if (
      !Array.isArray(row) ||
      row.length === 0 ||
      row.length > MAX_DECISION_BUTTONS_PER_ROW
    ) {
      return {
        ok: false,
        error: `telegram_send: every \`options\` row must carry 1-${MAX_DECISION_BUTTONS_PER_ROW} buttons`,
      };
    }
    const built: DecisionOption[] = [];
    for (const button of row) {
      const raw = button as {
        label?: unknown;
        value?: unknown;
        recommended?: unknown;
      } | null;
      const label = typeof raw?.label === "string" ? raw.label.trim() : "";
      const value = typeof raw?.value === "string" ? raw.value.trim() : "";
      if (!label || !value) {
        return {
          ok: false,
          error:
            "telegram_send: every `options` button needs a non-empty `label` and `value`",
        };
      }
      if (
        raw?.recommended !== undefined &&
        typeof raw.recommended !== "boolean"
      ) {
        return {
          ok: false,
          error: `telegram_send: \`options\` button ${JSON.stringify(label)} has a non-boolean \`recommended\` (pass true or false)`,
        };
      }
      built.push(
        raw?.recommended === true
          ? { label, value, recommended: true }
          : { label, value },
      );
    }
    // One pick per row: two marks in one row ask the owner to choose between
    // two answers to the same question. Refused before anything is sent, with
    // the row named.
    const recommended = built.filter((button) => button.recommended === true);
    if (recommended.length > 1) {
      return {
        ok: false,
        error: `telegram_send: \`options\` row ${index + 1} marks ${recommended.length} buttons recommended (${recommended.map((button) => JSON.stringify(button.label)).join(", ")}) - at most one per row`,
      };
    }
    rows.push(built);
  }

  let token: string;
  if (requestedToken === undefined) {
    token = generateDecisionToken();
  } else if (
    typeof requestedToken === "string" &&
    DECISION_TOKEN_RE.test(requestedToken.trim())
  ) {
    token = requestedToken.trim();
  } else {
    return {
      ok: false,
      error:
        "telegram_send: `decisionToken` must be 1-16 characters of A-Za-z0-9_- (no colons)",
    };
  }

  // Byte cap: Telegram rejects the whole send when any callback_data is over
  // 64 bytes, so refuse here with the offending value named.
  for (const row of rows) {
    for (const button of row) {
      const data = decisionCallbackData(token, button.value);
      const bytes = Buffer.byteLength(data, "utf8");
      if (bytes > MAX_CALLBACK_DATA_BYTES) {
        return {
          ok: false,
          error: `telegram_send: \`options\` value ${JSON.stringify(button.value)} makes callback_data ${bytes} bytes, over Telegram's ${MAX_CALLBACK_DATA_BYTES}-byte limit`,
        };
      }
    }
  }

  return {
    ok: true,
    token,
    keyboard: {
      inline_keyboard: rows.map((row) =>
        row.map((button) => ({
          text:
            button.recommended === true
              ? `${RECOMMENDED_MARK}${button.label}`
              : button.label,
          callback_data: decisionCallbackData(token, button.value),
        })),
      ),
    },
  };
}

/** Parsed decision callback payload. */
export interface ParsedDecisionCallback {
  token: string;
  /** The button's value; may itself contain colons (only the first splits). */
  value: string;
}

/**
 * Parse `dec:<token>:<value>`; null for anything else. A malformed payload is
 * not a decision tap — the caller keeps its existing callback path (the
 * control handler answers unknown actions with a hint, never a crash).
 */
export function parseDecisionCallbackData(
  data: unknown,
): ParsedDecisionCallback | null {
  if (typeof data !== "string" || !data.startsWith(DECISION_CALLBACK_PREFIX)) {
    return null;
  }
  const rest = data.slice(DECISION_CALLBACK_PREFIX.length);
  const separator = rest.indexOf(":");
  if (separator <= 0) return null;
  const token = rest.slice(0, separator);
  const value = rest.slice(separator + 1);
  if (!DECISION_TOKEN_RE.test(token) || value.length === 0) return null;
  return { token, value };
}

/** What the message markup says about the tapped button. */
export interface DecisionOptionHit {
  /** Button text with the recommendation mark removed. */
  label: string;
  /** True when the button carried the recommendation mark. */
  recommended: boolean;
}

/**
 * Recover the tapped button from the message the keyboard is attached to: the
 * button whose callback_data matches the tap.
 *
 * The recommendation flag is read off the rendered text, not off the callback.
 * `callback_data` is `dec:<token>:<value>` and Telegram's 64-byte cap leaves
 * no room for per-button state, so the message snapshot in the callback is the
 * only place the flag still exists at answer time. It is the same source the
 * label already comes from, which is why recovering one costs nothing extra.
 * Lookup is deliberately tolerant (unknown markup → undefined) so a tap still
 * delivers with the raw value when the markup is unavailable; such a tap makes
 * no recommendation claim.
 */
export function findDecisionOption(
  update: TelegramUpdate,
  callbackData: string,
): DecisionOptionHit | undefined {
  const markup = (
    update.callback_query?.message as { reply_markup?: unknown } | undefined
  )?.reply_markup as { inline_keyboard?: unknown } | undefined;
  const rows = markup?.inline_keyboard;
  if (!Array.isArray(rows)) return undefined;
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    for (const button of row) {
      const candidate = button as { text?: unknown; callback_data?: unknown };
      if (
        candidate?.callback_data !== callbackData ||
        typeof candidate.text !== "string"
      ) {
        continue;
      }
      const text = candidate.text.trim();
      if (!text) continue;
      if (text.startsWith(RECOMMENDED_MARK)) {
        const label = text.slice(RECOMMENDED_MARK.length).trim();
        // A bare mark names nothing; fall back to the value.
        if (!label) return undefined;
        return { label, recommended: true };
      }
      return { label: text, recommended: false };
    }
  }
  return undefined;
}

/**
 * The tapped button's label with the recommendation mark removed; undefined
 * when the markup is unavailable. `findDecisionOption` carries the flag too.
 */
export function findDecisionOptionLabel(
  update: TelegramUpdate,
  callbackData: string,
): string | undefined {
  return findDecisionOption(update, callbackData)?.label;
}

/**
 * The inbound body the agent sees: `[decision] <token> → <label> (<value>)`,
 * with the recommendation mark before the shown option when the tapped button
 * carried it. When the label equals the value (or is unknown) only the value
 * is shown - repeating it would read as two different choices.
 */
export function formatDecisionAnswerText(
  token: string,
  value: string,
  label?: string,
  recommended = false,
): string {
  const shown = label && label !== value ? `${label} (${value})` : value;
  return `[decision] ${token} → ${recommended ? `${RECOMMENDED_MARK}${shown}` : shown}`;
}
