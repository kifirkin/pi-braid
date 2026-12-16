/**
 * Receive-half cases: parsing dec:<token>:<value> callback data, recovering the
 * option label from the message markup, and formatting the decision answer.
 * Registered by decision-buttons.test.mjs.
 */
import assert from "node:assert/strict";

import {
  decisionCallbackData,
  parseDecisionCallbackData,
  findDecisionOption,
  findDecisionOptionLabel,
  formatDecisionAnswerText,
} from "../../dist/lib/decision-buttons.js";

import { callbackUpdate } from "./helpers.mjs";

export function registerReceiveTests({ test }) {
  // ── receive half: parse / label / format ────────────────────────────────────

  test("parseDecisionCallbackData: round-trips token + value (value may contain colons)", () => {
    assert.deepEqual(
      parseDecisionCallbackData(decisionCallbackData("t1", "a:b")),
      {
        token: "t1",
        value: "a:b",
      },
    );
  });

  test("parseDecisionCallbackData: null for other prefixes and malformed dec payloads", () => {
    for (const data of [
      "pause",
      "resume",
      "status",
      "nonsense",
      "",
      "dec:",
      "dec:tok",
      "dec:tok:",
      "dec::x",
      "dec:with:colon:ok", // valid actually — token "with" is fine
    ]) {
      const parsed = parseDecisionCallbackData(data);
      if (data === "dec:with:colon:ok") {
        assert.deepEqual(parsed, { token: "with", value: "colon:ok" });
      } else {
        assert.equal(parsed, null, JSON.stringify(data));
      }
    }
    assert.equal(parseDecisionCallbackData(undefined), null);
    assert.equal(parseDecisionCallbackData(42), null);
  });

  test("findDecisionOptionLabel: matching button text is recovered, trimmed, tolerant of missing markup", () => {
    const markup = {
      inline_keyboard: [
        [{ text: "  Option A ", callback_data: "dec:t:a" }],
        [{ text: "Option B", callback_data: "dec:t:b" }],
      ],
    };
    const update = callbackUpdate({ data: "dec:t:a", replyMarkup: markup });
    assert.equal(findDecisionOptionLabel(update, "dec:t:a"), "Option A");
    assert.equal(findDecisionOptionLabel(update, "dec:t:missing"), undefined);
    assert.equal(
      findDecisionOptionLabel(callbackUpdate({ data: "dec:t:a" }), "dec:t:a"),
      undefined,
    );
  });

  test("formatDecisionAnswerText: label + value, value-only, and no duplicate when label === value", () => {
    assert.equal(
      formatDecisionAnswerText("t1", "a", "Option A"),
      "[decision] t1 → Option A (a)",
    );
    assert.equal(formatDecisionAnswerText("t1", "a"), "[decision] t1 → a");
    assert.equal(formatDecisionAnswerText("t1", "a", "a"), "[decision] t1 → a");
  });

  test("findDecisionOption: a marked button reports recommended and yields the bare label", () => {
    const markup = {
      inline_keyboard: [
        [
          { text: "✓ Keep current line", callback_data: "dec:t:k" },
          { text: "Bump to minor", callback_data: "dec:t:m" },
        ],
      ],
    };
    const tapped = callbackUpdate({ data: "dec:t:k", replyMarkup: markup });
    assert.deepEqual(findDecisionOption(tapped, "dec:t:k"), {
      label: "Keep current line",
      recommended: true,
    });
    assert.deepEqual(findDecisionOption(tapped, "dec:t:m"), {
      label: "Bump to minor",
      recommended: false,
    });
    assert.equal(findDecisionOption(tapped, "dec:t:missing"), undefined);
    assert.equal(
      findDecisionOption(callbackUpdate({ data: "dec:t:k" }), "dec:t:k"),
      undefined,
    );
  });

  test("formatDecisionAnswerText: the recommendation mark appears once, before the shown option", () => {
    assert.equal(
      formatDecisionAnswerText("t1", "a", "Option A", true),
      "[decision] t1 → ✓ Option A (a)",
    );
    assert.equal(
      formatDecisionAnswerText("t1", "a", "a", true),
      "[decision] t1 → ✓ a",
    );
    assert.equal(
      formatDecisionAnswerText("t1", "a", "Option A", false),
      "[decision] t1 → Option A (a)",
    );
    // The stray glyph is Telegram-only: the answer text never carries two.
    assert.equal(
      formatDecisionAnswerText("t1", "a", "Option A", true).split("✓").length,
      2,
    );
  });
}
