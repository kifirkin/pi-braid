/**
 * Decision buttons — inline keyboards that carry the owner's choice back to
 * the agent as a normal inbound message.
 *
 * The module is split into two sibling parts and re-exported here; this path
 * stays the public entry:
 *  - `decision-buttons-protocol.ts` holds both protocol halves so a format
 *    change lands in one file:
 *    - send: `prepareDecisionOptions` turns rows of `{ label, value }` into a
 *      `reply_markup` whose buttons carry `dec:<token>:<value>` callback_data.
 *      The token is a short opaque correlation id (echoed back on the tap and
 *      in the tool result), so the agent can match a tap to the question it
 *      asked. Telegram caps callback_data at 64 bytes — enforced before
 *      anything is sent.
 *    - receive: `parseDecisionCallbackData` recognizes the prefix,
 *      `findDecisionOption` recovers the tapped button's label and its
 *      recommendation from the message markup, and
 *      `formatDecisionAnswerText` builds the inbound body.
 *  - `decision-buttons-tap.ts` holds `handleDecisionCallbackQuery`, which
 *    answers the tap (toast) and returns the delivery payload (an
 *    `IncomingOwnerMessage` the caller hands to the same inbound path as a
 *    text message). Each ROW of a keyboard is one question: answering it
 *    drops that row from the message and keeps the unanswered rows (Telegram
 *    shows the updated markup in place), a later tap of an answered row is
 *    acknowledged only, and a later tap of a still-open row delivers
 *    normally. Control callbacks (`pause`/`resume`/`status`) fail the prefix
 *    check and keep their own handler's path.
 *
 * Placement: this is the telegram package's domain protocol (its prefix, its
 * token, its tap format). Nothing generic knows the `dec:` vocabulary; the
 * tool/params layer treats options as rows of {label, value} and asks this
 * module for the wire shape.
 */

export {
  DECISION_CALLBACK_PREFIX,
  MAX_CALLBACK_DATA_BYTES,
  MAX_DECISION_ROWS,
  MAX_DECISION_BUTTONS_PER_ROW,
  generateDecisionToken,
  decisionCallbackData,
  prepareDecisionOptions,
  parseDecisionCallbackData,
  findDecisionOption,
  findDecisionOptionLabel,
  formatDecisionAnswerText,
} from "./decision-buttons-protocol.js";
export type {
  DecisionOption,
  DecisionOptionRows,
  DecisionPrepOutcome,
  ParsedDecisionCallback,
  DecisionOptionHit,
} from "./decision-buttons-protocol.js";

export { handleDecisionCallbackQuery } from "./decision-buttons-tap.js";
export type {
  DecisionCallbackDeps,
  DecisionCallbackOutcome,
} from "./decision-buttons-tap.js";
