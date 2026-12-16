/**
 * Split-delivery cases for runTelegramSend: rendered caps, tag-aware chunking,
 * and HTML validity across split messages. Registered by tool-logic.test.mjs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { runTelegramSend } from "../dist/lib/tool-logic.js";
import { checkTelegramHtml } from "../dist/lib/html-check.js";

import { BOT_TOKEN, OWNER_CHAT_ID, labelWidth, wire } from "./fixtures.mjs";
import { recordingClient } from "./tool-logic-fakes.mjs";

export function registerSplitTests() {
  test("runTelegramSend: a rendering past the default cap refuses the conversion and ships the authored text", async () => {
    const rc = recordingClient();
    // 4094 chars as authored (under the default cap); the <b>/</b> tags would
    // push the rendered HTML past Telegram's 4096 per-message limit. Refusing
    // the conversion ships the authored text instead of a conversion that cannot
    // fit one message. The identity line is host metadata on the same wire, so at
    // this boundary the body plus its label can need a second chunk.
    const body = `**${"x".repeat(4090)}**`;
    const outcome = await runTelegramSend(
      { text: body, parse_mode: "Markdown" },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.equal(rc.calls[0].options.parseMode, "Markdown");
    assert.ok(
      rc.calls[0].text.startsWith(wire("x", "Markdown").slice(0, -1)),
      "the label opens the first message",
    );
    for (const call of rc.calls) {
      assert.ok(call.text.length <= 4096, "every wire chunk within the cap");
    }
    assert.ok(
      rc.calls.every((call) => !call.text.includes("<b>")),
      "the conversion that could not fit did not ship",
    );
    assert.equal(outcome.converted, undefined);
    assert.equal(outcome.truncated, false);
  });

  test("runTelegramSend: a raised limit keeps the conversion and splits tag-aware within 4096", async () => {
    const rc = recordingClient();
    // 6004 chars authored with the cap raised to 7000: the conversion runs and
    // Telegram's hard 4096 forces a tag-aware split — every chunk closes its
    // tags and reopens them, so each one parses on its own.
    const outcome = await runTelegramSend(
      { text: `**${"z".repeat(6000)}**`, limit: 7000, parse_mode: "Markdown" },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.ok(outcome.chunks > 1, "split across Telegram's 4096 cap");
    assert.ok((outcome.converted?.bold ?? 0) > 0, "conversion happened");
    for (const call of rc.calls) {
      assert.equal(call.options.parseMode, "HTML");
      assert.ok(
        call.text.length <= 4096,
        `chunk ${call.text.length} within 4096`,
      );
      assert.equal(
        checkTelegramHtml(call.text).ok,
        true,
        `chunk parses: ${checkTelegramHtml(call.text).error ?? ""}`,
      );
    }
  });

  test("runTelegramSend: rich split keeps every HTML chunk parseable (R2)", async () => {
    const rc = recordingClient();
    // One bold pair wrapping 9000 chars: the rendered body crosses 4096 many
    // times. Each chunk must close `</b>` at its end and reopen `<b>` at the
    // next, or Telegram rejects the fragment.
    const outcome = await runTelegramSend(
      { text: `**${"y".repeat(9000)}**`, rich: true, parse_mode: "Markdown" },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.ok(outcome.chunks >= 3);
    for (const call of rc.calls) {
      assert.equal(call.options.parseMode, "HTML");
      assert.ok(
        call.text.length <= 4096,
        `chunk ${call.text.length} within 4096`,
      );
      assert.equal(
        checkTelegramHtml(call.text).ok,
        true,
        `chunk parses: ${checkTelegramHtml(call.text).error ?? ""}`,
      );
      assert.match(call.text, /<b>/, "chunk reopens bold");
      assert.match(call.text, /<\/b>/, "chunk closes bold");
    }
  });

  test("runTelegramSend: a configured sendMaxChars caps the rendered body (F8)", async () => {
    const bodies = [
      `~${"x".repeat(295)}~`, // 297 authored -> 302 rendered
      `||${"x".repeat(293)}||`, // 297 authored -> 315 rendered
      `__${"x".repeat(295)}__`, // 297 authored -> 302 rendered
    ];
    for (const body of bodies) {
      const rc = recordingClient();
      // A body this long ships only under an explicit mode (a raw body over the
      // tweet-length cap is refused by the outbound gate); the mechanism under
      // test is the rendered cap refusing the conversion.
      const outcome = await runTelegramSend(
        { text: body, parse_mode: "Markdown" },
        {
          client: rc.client,
          token: BOT_TOKEN,
          chatId: OWNER_CHAT_ID,
          sendMaxChars: 300,
        },
      );
      assert.equal(outcome.ok, true);
      assert.equal(rc.calls.length, 1);
      // The configured cap bounds the BODY; the identity line rides on top.
      assert.ok(
        rc.calls[0].text.length <= 300 + labelWidth("Markdown"),
        `wire within the configured body cap plus the label: ${rc.calls[0].text.length}`,
      );
      assert.equal(rc.calls[0].options.parseMode, "Markdown");
      assert.equal(outcome.converted, undefined);
    }
    // Control: inside the configured cap the conversion still runs.
    const rc = recordingClient();
    const outcome = await runTelegramSend(
      { text: `~${"x".repeat(200)}~` },
      {
        client: rc.client,
        token: BOT_TOKEN,
        chatId: OWNER_CHAT_ID,
        sendMaxChars: 300,
      },
    );
    assert.equal(outcome.ok, true);
    assert.equal(rc.calls[0].options.parseMode, "HTML");
    assert.equal(outcome.converted?.strike, 1);
  });

  test("runTelegramSend: rich HTML body with long text → every chunk is HTML mode, no leaks", async () => {
    const rc = recordingClient();
    const htmlLong = Array.from(
      { length: 200 },
      (_, i) => `<b>line ${i}</b> content`,
    ).join("\n");
    const outcome = await runTelegramSend(
      { text: htmlLong, rich: true, parse_mode: "HTML" },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.ok(rc.calls.length > 1, "long html body split");
    assert.ok(
      rc.calls.every((c) => c.options.parseMode === "HTML"),
      "every chunk HTML mode",
    );
    assert.ok(
      rc.calls.every((c) => /<b>/.test(c.text)),
      "HTML tags preserved across chunks (no leak)",
    );
    for (const call of rc.calls) {
      assert.equal(
        checkTelegramHtml(call.text).ok,
        true,
        `chunk parses: ${checkTelegramHtml(call.text).error ?? ""}`,
      );
    }
  });
}
