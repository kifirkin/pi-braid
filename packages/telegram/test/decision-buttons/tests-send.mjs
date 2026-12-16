/**
 * Send-half cases for the `dec:<token>:<value>` protocol: prepareDecisionOptions
 * builds inline_keyboard rows under the 64-byte callback_data cap and the
 * recommendation marker rules. Registered by decision-buttons.test.mjs.
 */
import assert from "node:assert/strict";

import {
  MAX_CALLBACK_DATA_BYTES,
  prepareDecisionOptions,
} from "../../dist/lib/decision-buttons.js";

export function registerSendTests({ test }) {
  // ── send half: prepareDecisionOptions ───────────────────────────────────────

  test("prepareDecisionOptions: rows become inline_keyboard with dec:<token>:<value> callback_data", () => {
    const prepared = prepareDecisionOptions(
      [
        [
          { label: "Option A", value: "a" },
          { label: "Option B", value: "b" },
        ],
        [{ label: "Other", value: "other" }],
      ],
      "tok1",
    );
    assert.equal(prepared.ok, true);
    assert.equal(prepared.token, "tok1");
    assert.deepEqual(prepared.keyboard, {
      inline_keyboard: [
        [
          { text: "Option A", callback_data: "dec:tok1:a" },
          { text: "Option B", callback_data: "dec:tok1:b" },
        ],
        [{ text: "Other", callback_data: "dec:tok1:other" }],
      ],
    });
  });

  test("prepareDecisionOptions: labels/values are trimmed before building", () => {
    const prepared = prepareDecisionOptions(
      [[{ label: "  Yes  ", value: "  y " }]],
      "t",
    );
    assert.equal(prepared.ok, true);
    assert.deepEqual(prepared.keyboard.inline_keyboard[0][0], {
      text: "Yes",
      callback_data: "dec:t:y",
    });
  });

  test("prepareDecisionOptions: a token is generated when none is passed and used on every button", () => {
    const one = prepareDecisionOptions([[{ label: "A", value: "a" }]]);
    assert.equal(one.ok, true);
    assert.match(one.token, /^[a-z0-9]{1,16}$/);
    assert.equal(
      one.keyboard.inline_keyboard[0][0].callback_data,
      `dec:${one.token}:a`,
    );
    // Two independent calls must not collide in practice (generator smoke).
    const two = prepareDecisionOptions([[{ label: "A", value: "a" }]]);
    assert.equal(two.ok, true);
    assert.match(two.token, /^[a-z0-9]{1,16}$/);
  });

  test("prepareDecisionOptions: malformed rows are refused (nothing is sent)", () => {
    const bad = [
      undefined,
      [],
      [[], []],
      [
        [{ label: "a", value: "a" }],
        [{ label: "b", value: "b" }],
        [{ label: "c", value: "c" }],
      ],
      [
        [
          { label: "a", value: "a" },
          { label: "b", value: "b" },
          { label: "c", value: "c" },
          { label: "d", value: "d" },
          { label: "e", value: "e" },
        ],
      ],
      [{ label: "", value: "a" }],
      [{ label: "  ", value: "a" }],
      [{ label: "a", value: "" }],
      [{ label: "a" }],
      [{ label: 1, value: "a" }],
      [{ label: "a", value: 2 }],
      ["not-a-button"],
    ];
    for (const options of bad) {
      const prepared = prepareDecisionOptions(options, "t");
      assert.equal(prepared.ok, false, JSON.stringify(options));
      assert.match(prepared.error, /options/);
    }
  });

  test("prepareDecisionOptions: tokens must be 1-16 chars of A-Za-z0-9_- (no colons)", () => {
    const options = [[{ label: "A", value: "a" }]];
    for (const token of ["", "with:colon", "x".repeat(17), 7, "ä".repeat(4)]) {
      const prepared = prepareDecisionOptions(options, token);
      assert.equal(prepared.ok, false, JSON.stringify(token));
      assert.match(prepared.error, /decisionToken/);
    }
  });

  test("prepareDecisionOptions: decisionToken without options is refused", () => {
    const prepared = prepareDecisionOptions(undefined, "tok1");
    assert.equal(prepared.ok, false);
    assert.match(prepared.error, /requires `options`/);
  });

  test("prepareDecisionOptions: callback_data is capped at Telegram's 64 bytes", () => {
    const token = "abcdefgh"; // 8 chars; "dec:" + token + ":" = 13 bytes fixed
    const fits = prepareDecisionOptions(
      [[{ label: "A", value: "x".repeat(51) }]],
      token,
    );
    assert.equal(fits.ok, true);
    assert.equal(
      Buffer.byteLength(
        fits.keyboard.inline_keyboard[0][0].callback_data,
        "utf8",
      ),
      MAX_CALLBACK_DATA_BYTES,
    );
    const over = prepareDecisionOptions(
      [[{ label: "A", value: "x".repeat(52) }]],
      token,
    );
    assert.equal(over.ok, false);
    assert.match(over.error, /64-byte limit/);
    // Bytes, not chars: a 26-char two-byte value is already 52 bytes.
    const multibyte = prepareDecisionOptions(
      [[{ label: "A", value: "ä".repeat(26) }]],
      token,
    );
    assert.equal(multibyte.ok, false);
    assert.match(multibyte.error, /64-byte limit/);
  });

  // ── send half: the recommendation marker ────────────────────────────────

  test("recommended: one marker, on the marked button only (four buttons)", () => {
    const prepared = prepareDecisionOptions(
      [
        [
          { label: "Keep current line", value: "keep" },
          { label: "Bump to minor", value: "minor", recommended: true },
          { label: "Bump to patch", value: "patch" },
          { label: "Skip", value: "skip" },
        ],
      ],
      "rec1",
    );
    assert.equal(prepared.ok, true);
    const buttons = prepared.keyboard.inline_keyboard.flat();
    assert.equal(buttons.length, 4);
    const marked = buttons.filter((button) => button.text.startsWith("✓ "));
    assert.equal(marked.length, 1, "the mark renders exactly once");
    assert.deepEqual(marked[0], {
      text: "✓ Bump to minor",
      callback_data: "dec:rec1:minor",
    });
    assert.deepEqual(
      buttons
        .filter((button) => button !== marked[0])
        .map((button) => button.text),
      ["Keep current line", "Bump to patch", "Skip"],
    );
    // The glyph occurs once in the whole keyboard, and the callback payload
    // carries none of it: the flag has to be recovered at answer time.
    assert.equal(
      buttons
        .map((button) => button.text)
        .join("")
        .split("✓").length - 1,
      1,
    );
    for (const button of buttons) {
      assert.equal(button.callback_data.startsWith("dec:rec1:"), true);
      assert.equal(button.callback_data.includes("✓"), false);
    }
  });

  test("recommended: two marked buttons in one row are refused, naming the row and both labels", () => {
    const prepared = prepareDecisionOptions(
      [
        [
          { label: "Deploy now", value: "deploy", recommended: true },
          { label: "Roll back", value: "rollback", recommended: true },
        ],
      ],
      "rec2",
    );
    assert.equal(prepared.ok, false);
    assert.equal(prepared.keyboard, undefined, "no keyboard is produced");
    assert.match(prepared.error, /row 1/);
    assert.match(prepared.error, /Deploy now/);
    assert.match(prepared.error, /Roll back/);
    assert.match(prepared.error, /at most one per row/);

    // The row index is the position in `options`, counted from 1.
    const secondRow = prepareDecisionOptions(
      [
        [{ label: "Ship", value: "ship" }],
        [
          { label: "Yes", value: "yes", recommended: true },
          { label: "No", value: "no", recommended: true },
        ],
      ],
      "rec2",
    );
    assert.equal(secondRow.ok, false);
    assert.match(secondRow.error, /row 2/);

    // One per row is the allowed shape: two rows, one pick each.
    const allowed = prepareDecisionOptions(
      [
        [{ label: "Yes", value: "yes", recommended: true }],
        [{ label: "Now", value: "now", recommended: true }],
      ],
      "rec2",
    );
    assert.equal(allowed.ok, true);
    assert.deepEqual(
      allowed.keyboard.inline_keyboard.map((row) => row[0].text),
      ["✓ Yes", "✓ Now"],
    );
  });

  test("recommended: a non-boolean flag is refused instead of silently dropped", () => {
    for (const recommended of ["yes", 1, null]) {
      const prepared = prepareDecisionOptions(
        [[{ label: "A", value: "a", recommended }]],
        "rec3",
      );
      assert.equal(prepared.ok, false, JSON.stringify(recommended));
      assert.match(prepared.error, /non-boolean `recommended`/);
    }
  });
}
