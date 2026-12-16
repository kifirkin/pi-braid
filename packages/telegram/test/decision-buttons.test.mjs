/**
 * decision-buttons.test.mjs — the `dec:<token>:<value>` protocol and its two
 * halves: the send-side build (prepareDecisionOptions -> inline_keyboard,
 * 64-byte callback_data cap, token rules), the receive-side parse/label/format,
 * the tap handler against a stubbed client (single-use taps: the first tap of
 * a token delivers and strips the keyboard, every later tap is acknowledged
 * only), and the telegram_send `options` wiring (markup on the wire, token
 * echoed in the outcome, malformed rows refusing the send). NO network.
 */
import { test } from "node:test";

import { registerSendTests } from "./decision-buttons/tests-send.mjs";
import { registerReceiveTests } from "./decision-buttons/tests-receive.mjs";
import { registerTapHandlerTests } from "./decision-buttons/tests-tap-handler.mjs";
import { registerSingleUseTests } from "./decision-buttons/tests-single-use.mjs";
import { registerWiringTests } from "./decision-buttons/tests-wiring.mjs";
import { registerMultiQuestionTests } from "./decision-buttons/tests-multi-question.mjs";

registerSendTests({ test });
registerReceiveTests({ test });
registerTapHandlerTests({ test });
registerSingleUseTests({ test });
registerWiringTests({ test });
registerMultiQuestionTests({ test });
