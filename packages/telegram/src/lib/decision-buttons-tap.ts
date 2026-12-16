/**
 * Decision buttons tap handling — `handleDecisionCallbackQuery` answers the
 * tap (toast), shrinks the keyboard of the answered row while keeping open
 * rows, and returns the delivery payload (an `IncomingOwnerMessage` the
 * caller hands to the same inbound path as a text message). Also holds the
 * module's single mutable state: the bounded map of answered decision tokens
 * (each button is single-use per question).
 */
import type { IncomingOwnerMessage } from "./inbound-poller.js";
import type {
  TelegramClient,
  TelegramMessage,
  TelegramReplyMarkup,
  TelegramUpdate,
} from "./telegram-client.js";
import {
  findDecisionOption,
  formatDecisionAnswerText,
  parseDecisionCallbackData,
} from "./decision-buttons-protocol.js";

export interface DecisionCallbackDeps {
  client: Pick<
    TelegramClient,
    "answerCallbackQuery" | "editMessageReplyMarkup"
  >;
  /** Bot token (the client's auth), not the decision token. */
  token: string;
  log?: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    ...rest: unknown[]
  ) => void;
}

export interface DecisionCallbackOutcome {
  /** True when the tap WAS a well-formed decision payload. */
  handled: boolean;
  /** answerCallbackQuery succeeded (the tap was acknowledged). */
  answered: boolean;
  /** Present when the tap is deliverable — hand to the inbound delivery path. */
  delivery?: IncomingOwnerMessage;
  error?: string;
}

/** What one answered button of a decision token carried. */
interface AnsweredDecision {
  value: string;
  /** The tapped button's label, when the message markup was recoverable. */
  label?: string;
  /** Epoch ms of the answering tap (token insertion order for eviction). */
  at: number;
}

/** Answers of one token, keyed by button value (insertion order = tap order). */
type TokenAnswers = Map<string, AnsweredDecision>;

/**
 * Answered decision tokens, oldest first. Each button is single-use within its
 * question: the first tap of a value answers that question for this process's
 * lifetime; a later tap of the same value is acknowledged but not delivered.
 * A token with several rows can therefore be answered several times (once per
 * row) — the keyboard keeps the rows still open (see
 * `updateDecisionKeyboard`). Process-global by design — one question asked
 * once is answered once, across handler invocations.
 *
 * Bounded so a long-lived process cannot grow the map without limit: the most
 * recent tokens are kept and the oldest evicted; an evicted token is treated
 * as unanswered (its next tap delivers).
 */
const ANSWERED_DECISIONS = new Map<string, TokenAnswers>();

/** Answered tokens remembered before the oldest is evicted. */
const MAX_ANSWERED_DECISIONS = 64;

/** Remember the answer to `value` under `token`, evicting the oldest token. */
function rememberAnsweredDecision(
  token: string,
  value: string,
  label?: string,
): TokenAnswers {
  let answers = ANSWERED_DECISIONS.get(token);
  if (!answers) {
    answers = new Map();
    ANSWERED_DECISIONS.set(token, answers);
  }
  answers.set(value, {
    value,
    ...(label ? { label } : {}),
    at: Date.now(),
  });
  while (ANSWERED_DECISIONS.size > MAX_ANSWERED_DECISIONS) {
    const oldest = ANSWERED_DECISIONS.keys().next().value;
    if (oldest === undefined) break;
    ANSWERED_DECISIONS.delete(oldest);
  }
  return answers;
}

/** Inline keyboard rows of a message, or undefined when it carries none. */
function inlineRows(
  message: TelegramMessage | undefined,
): TelegramReplyMarkup["inline_keyboard"] | undefined {
  const markup = message?.reply_markup as
    | { inline_keyboard?: unknown }
    | undefined;
  const rows = markup?.inline_keyboard;
  if (!Array.isArray(rows)) return undefined;
  return rows.filter(
    (row): row is Array<{ text: string; callback_data: string }> =>
      Array.isArray(row),
  );
}

/** Values of one row that belong to `token`. */
function rowValues(row: unknown[], token: string): string[] {
  const values: string[] = [];
  for (const button of row) {
    const parsed = parseDecisionCallbackData(
      (button as { callback_data?: unknown } | null)?.callback_data,
    );
    if (parsed && parsed.token === token) values.push(parsed.value);
  }
  return values;
}

/**
 * Is the tapped button on a question that is still open? A row is open while
 * any of its buttons is unanswered; a button that is not on the keyboard any
 * more (or a message with no markup, where nothing can be looked up) is not a
 * new question — with no markup a first tap still delivers.
 */
function tappedRowIsOpen(
  message: TelegramMessage | undefined,
  token: string,
  callbackData: string,
  answers: TokenAnswers,
): boolean {
  const rows = inlineRows(message);
  if (rows === undefined) return true;
  const row = rows.find((candidate) =>
    candidate.some(
      (button) =>
        (button as { callback_data?: unknown } | null)?.callback_data ===
        callbackData,
    ),
  );
  if (!row) return false;
  const values = rowValues(row, token);
  return values.length > 0 && values.some((value) => !answers.has(value));
}

/**
 * Shrink the tapped message's keyboard in place: the answered row (the row
 * carrying the tapped button) is dropped and the open questions stay.
 * Telegram does not update the markup itself, so without this edit the whole
 * keyboard would collapse client-side after the first tap and the remaining
 * questions of a multi-row message would become unanswerable (the F9 finding).
 * Rows that were fully answered earlier (a stale markup still carrying them)
 * are dropped too; foreign rows are left alone. Best-effort: an ok:false result
 * or a thrown edit is swallowed — the answer is delivered either way. The
 * first tap's failure is logged as a warn (the owner may still see the
 * keyboard), the repeat path's as debug (the question is already answered
 * either way).
 */
async function updateDecisionKeyboard(
  deps: DecisionCallbackDeps,
  message: TelegramMessage,
  token: string,
  answers: TokenAnswers,
  tappedData: string,
  bestEffort = false,
): Promise<void> {
  const rows = inlineRows(message);
  if (!rows || rows.length === 0) return;
  const kept = rows.filter((row) => {
    // The row of the tapped button is the question just answered.
    if (row.some((button) => button?.callback_data === tappedData))
      return false;
    const values = rowValues(row, token);
    // Foreign rows (not ours) are left alone; ours are kept while open.
    return values.length === 0 || values.some((value) => !answers.has(value));
  });
  if (kept.length === rows.length) return; // nothing to shrink
  let failure: string | undefined;
  try {
    const result = await deps.client.editMessageReplyMarkup(
      deps.token,
      message.chat.id,
      message.message_id,
      { replyMarkup: { inline_keyboard: kept } },
    );
    if (!result.ok) failure = result.error ?? "unknown error";
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  if (failure === undefined) return;
  const detail = `keyboard update failed for message ${message.message_id}: ${failure}`;
  if (bestEffort) {
    deps.log?.("debug", `telegram decision: repeat-tap ${detail}`);
    return;
  }
  deps.log?.(
    "warn",
    `telegram decision: ${detail} — delivering the first answer anyway`,
  );
}

/**
 * Acknowledge a repeat tap: name the answered value (or the token's oldest
 * answer when the tapped value was never delivered), re-shrink the keyboard
 * when the tapped message still carries answered rows, deliver nothing.
 */
async function answerRepeatTap(
  deps: DecisionCallbackDeps,
  callbackQueryId: string,
  message: TelegramMessage | undefined,
  token: string,
  answers: TokenAnswers,
  tappedValue: string,
  tappedData: string,
): Promise<DecisionCallbackOutcome> {
  const named = answers.get(tappedValue) ?? answers.values().next().value;
  const answer = await deps.client.answerCallbackQuery(
    deps.token,
    callbackQueryId,
    {
      text: `already answered: ${named?.label ?? named?.value ?? tappedValue}`,
    },
  );
  if (message) {
    await updateDecisionKeyboard(
      deps,
      message,
      token,
      answers,
      tappedData,
      true,
    );
  }
  return { handled: true, answered: answer.ok };
}

/**
 * Handle one decision-button tap: acknowledge it (toast with the label) and
 * return the message to deliver. Never throws; a non-decision payload comes
 * back `handled: false` with nothing answered, so the caller's control path
 * stays byte-for-byte in charge of pause/resume/status/unknown.
 *
 * Single-use per QUESTION: the first tap of a value is recorded BEFORE any
 * network call (two racing taps cannot both pass the record check), then
 * acknowledged and the answered row is dropped from the keyboard while the
 * open rows stay. A later tap of an answered value — or of a button that is no
 * longer on the keyboard — is acknowledged with the answer named and delivers
 * nothing; a later tap of a still-open row of the same token delivers, so a
 * two-question message can be answered twice (F9).
 *
 * Delivery is NOT done here: the caller owns it (index.ts hands the payload
 * to the same coalescing + steer handoff a text message takes).
 */
export async function handleDecisionCallbackQuery(
  deps: DecisionCallbackDeps,
  update: TelegramUpdate,
): Promise<DecisionCallbackOutcome> {
  const callbackQuery = update.callback_query;
  const parsed = parseDecisionCallbackData(callbackQuery?.data);
  if (!callbackQuery?.id || !parsed) {
    return { handled: false, answered: false };
  }

  const priorAnswers = ANSWERED_DECISIONS.get(parsed.token);
  if (
    priorAnswers &&
    (priorAnswers.has(parsed.value) ||
      !tappedRowIsOpen(
        callbackQuery.message,
        parsed.token,
        callbackQuery.data ?? "",
        priorAnswers,
      ))
  ) {
    return answerRepeatTap(
      deps,
      callbackQuery.id,
      callbackQuery.message,
      parsed.token,
      priorAnswers,
      parsed.value,
      callbackQuery.data ?? "",
    );
  }

  const tapped = findDecisionOption(update, callbackQuery.data ?? "");
  const label = tapped?.label;
  const shown = label ?? parsed.value;
  // Record before the first network call: a racing duplicate of this tap sees
  // the value answered and takes the repeat path instead of a second delivery.
  const answers = rememberAnsweredDecision(parsed.token, parsed.value, label);

  const answer = await deps.client.answerCallbackQuery(
    deps.token,
    callbackQuery.id,
    { text: `✓ ${shown}` },
  );

  const message = callbackQuery.message;
  const from = callbackQuery.from;
  if (!message || typeof from?.id !== "number") {
    deps.log?.(
      "warn",
      `telegram decision: tap ${callbackQuery.id} has no usable message context — acknowledged, not delivered`,
    );
    return {
      handled: true,
      answered: answer.ok,
      error: "no message context for delivery",
    };
  }

  await updateDecisionKeyboard(
    deps,
    message,
    parsed.token,
    answers,
    callbackQuery.data ?? "",
  );

  const delivery: IncomingOwnerMessage = {
    updateId: update.update_id,
    messageId: message.message_id,
    fromId: from.id,
    ...(from.username ? { username: from.username } : {}),
    ...(from.first_name ? { firstName: from.first_name } : {}),
    chatId: message.chat.id,
    chatType: message.chat.type ?? "private",
    text: formatDecisionAnswerText(
      parsed.token,
      parsed.value,
      label,
      tapped?.recommended === true,
    ),
    // A tap is the owner acting now: nothing was forwarded, so the delivery
    // says "manual" and inherits no publication clock from anywhere.
    timeSource: "manual",
    receivedAt:
      typeof message.date === "number" ? message.date * 1000 : Date.now(),
  };
  return { handled: true, answered: answer.ok, delivery };
}
