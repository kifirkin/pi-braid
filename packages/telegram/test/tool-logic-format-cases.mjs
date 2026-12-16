/**
 * Rich formatted message cases for runTelegramSend: parse_mode selection,
 * MarkdownV2 → HTML conversion, and cross-mode sanitization.
 * Registered by tool-logic.test.mjs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { runTelegramSend } from "../dist/lib/tool-logic.js";

import { BOT_TOKEN, OWNER_CHAT_ID, wire } from "./fixtures.mjs";
import { recordingClient, longRichText } from "./tool-logic-fakes.mjs";

export function registerFormatTests() {
  test("runTelegramSend: rich:true bypasses the default cap — no truncation, no crafting, split-to-fit", async () => {
    const rc = recordingClient();
    let craftCalls = 0;
    const craft = async () => {
      craftCalls++;
      return { text: "crafted", crafted: true };
    };
    const outcome = await runTelegramSend(
      { text: longRichText(), rich: true },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID, craft },
    );
    assert.equal(outcome.ok, true);
    assert.equal(outcome.truncated, false);
    assert.equal(craftCalls, 0, "no LLM crafting in rich mode");
    assert.ok(
      (outcome.chunks ?? 1) > 1,
      "long rich text is split across messages",
    );
    assert.equal(rc.calls.length, outcome.chunks);
    for (const call of rc.calls) {
      assert.match(
        call.text,
        /\(\d+\/\d+\)$/,
        "continuity marker on every chunk",
      );
    }
    assert.equal(typeof outcome.messageId, "number");
  });

  test("runTelegramSend: rich:true short MarkdownV2 message → HTML conversion reported, single send", async () => {
    const rc = recordingClient();
    const outcome = await runTelegramSend(
      { text: "**short rich**", rich: true, parse_mode: "Markdown" },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.equal(outcome.chunks, 1);
    assert.equal(rc.calls.length, 1);
    assert.equal(rc.calls[0].text, wire("<b>short rich</b>"));
    assert.equal(rc.calls[0].options.parseMode, "HTML");
    assert.deepEqual(outcome.converted, {
      bold: 1,
      underline: 0,
      strike: 0,
      spoiler: 0,
      code: 0,
    });
    assert.ok(
      !rc.calls[0].text.includes("(1/1)"),
      "no marker on a single message",
    );
  });

  test("runTelegramSend: rich:true honors parse_mode HTML on every chunk", async () => {
    const rc = recordingClient();
    const outcome = await runTelegramSend(
      { text: longRichText(), rich: true, parse_mode: "HTML" },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.equal(outcome.chunks, rc.calls.length);
    assert.ok(rc.calls.every((c) => c.options.parseMode === "HTML"));
  });

  test("runTelegramSend: default path passes legacy Markdown through on a short send", async () => {
    const rc = recordingClient();
    const outcome = await runTelegramSend(
      { text: "*heads up* — short", parse_mode: "Markdown" },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.equal(rc.calls[0].options.parseMode, "Markdown");
    assert.equal(rc.calls[0].text, wire("*heads up* — short", "Markdown"));
    assert.equal(outcome.converted, undefined);
  });

  test("runTelegramSend: default path converts a MarkdownV2 body and reports it", async () => {
    const rc = recordingClient();
    const outcome = await runTelegramSend(
      { text: "**heads up** — short", parse_mode: "Markdown" },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.equal(rc.calls[0].options.parseMode, "HTML");
    assert.equal(rc.calls[0].text, wire("<b>heads up</b> — short"));
    assert.deepEqual(outcome.converted, {
      bold: 1,
      underline: 0,
      strike: 0,
      spoiler: 0,
      code: 0,
    });
  });

  test("runTelegramSend: Markdown parse_mode is dropped (plain text) when delimiters are unbalanced", async () => {
    const rc = recordingClient();
    const outcome = await runTelegramSend(
      { text: "_italic never closed", parse_mode: "Markdown" },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.equal(
      rc.calls[0].options.parseMode,
      undefined,
      "imbalanced markdown → plain, never an API error",
    );
  });

  test("runTelegramSend: rich + unbalanced markdown → parse_mode dropped with a warn", async () => {
    const rc = recordingClient();
    const outcome = await runTelegramSend(
      { text: "some _unbalanced text", rich: true, parse_mode: "Markdown" },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.equal(rc.calls[0].options.parseMode, undefined);
    assert.match(outcome.warn, /unbalanced/);
  });

  test("runTelegramSend: an invalid parse_mode value is ignored (plain text, no throw)", async () => {
    const rc = recordingClient();
    const outcome = await runTelegramSend(
      { text: "hi", parse_mode: "Bogus" },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.equal(rc.calls[0].options.parseMode, undefined);
  });

  test("runTelegramSend: rich + voice keeps the voice path (rich text used as the caption source)", async () => {
    const rc = recordingClient();
    const tts = { synthesize: async (text) => Buffer.from(`OGG:${text}`) };
    const outcome = await runTelegramSend(
      { text: "short voice note", rich: true, voice: true },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID, tts },
    );
    assert.equal(outcome.ok, true);
    assert.equal(outcome.channel, "voice");
    assert.equal(rc.calls[0].kind, "voice");
    assert.equal(rc.calls[0].caption, wire("short voice note"));
  });

  // ── cross-mode delivery (Task C): parse_mode sanitizes the body to its format ──

  test("runTelegramSend: HTML body + parse_mode HTML → clean HTML render (tags live, parseMode HTML)", async () => {
    const rc = recordingClient();
    const outcome = await runTelegramSend(
      { text: "see <b>bold</b> and <i>italic</i>", parse_mode: "HTML" },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.equal(rc.calls[0].options.parseMode, "HTML");
    assert.equal(
      rc.calls[0].text,
      wire("see <b>bold</b> and <i>italic</i>"),
      "HTML tags stay live in HTML mode",
    );
  });

  test("runTelegramSend: HTML body + parse_mode Markdown → tags stripped, no raw-tag leak", async () => {
    const rc = recordingClient();
    const outcome = await runTelegramSend(
      { text: "<b>bold</b> and <i>italic</i>", parse_mode: "Markdown" },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.equal(rc.calls[0].options.parseMode, "Markdown");
    assert.equal(
      rc.calls[0].text,
      wire("bold and italic", "Markdown"),
      "raw HTML tags must not reach the wire",
    );
    assert.ok(
      !rc.calls[0].text.includes("<"),
      "no raw tag characters delivered",
    );
  });

  test("runTelegramSend: HTML body + no parse_mode → auto-selects HTML (old leak fixed)", async () => {
    const rc = recordingClient();
    const outcome = await runTelegramSend(
      { text: "<b>bold</b> summary", rich: true },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.equal(
      rc.calls[0].options.parseMode,
      "HTML",
      "HTML body auto-selects HTML mode",
    );
    assert.equal(rc.calls[0].text, wire("<b>bold</b> summary"));
  });

  test("runTelegramSend: MarkdownV2 body + parse_mode HTML → real HTML emphasis, no raw ** leak", async () => {
    const rc = recordingClient();
    const outcome = await runTelegramSend(
      { text: "**bold** and `code`", parse_mode: "HTML" },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.equal(rc.calls[0].options.parseMode, "HTML");
    assert.equal(
      rc.calls[0].text,
      wire("<b>bold</b> and <code>code</code>"),
      "MarkdownV2 emphasis converts to HTML, never ships literal",
    );
    assert.ok(!rc.calls[0].text.includes("**"), "no raw ** on an HTML wire");
    assert.deepEqual(outcome.converted, {
      bold: 1,
      underline: 0,
      strike: 0,
      spoiler: 0,
      code: 1,
    });
  });

  test("runTelegramSend: mixed cross-mode body → fully HTML, nothing leaks raw", async () => {
    const rc = recordingClient();
    const outcome = await runTelegramSend(
      { text: "**md bold** and <i>html italic</i>", rich: true },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.equal(
      rc.calls[0].options.parseMode,
      "HTML",
      "mixed body with tags ships as HTML",
    );
    assert.equal(
      rc.calls[0].text,
      wire("<b>md bold</b> and <i>html italic</i>"),
    );
    assert.ok(!rc.calls[0].text.includes("**"), "markdown token converted");
    assert.deepEqual(outcome.converted, {
      bold: 1,
      underline: 0,
      strike: 0,
      spoiler: 0,
      code: 0,
    });
  });

  test("runTelegramSend: legacy Markdown body + parse_mode Markdown stays verbatim (regression guard)", async () => {
    const rc = recordingClient();
    const outcome = await runTelegramSend(
      { text: "*bold* and _italic_ and `code`", parse_mode: "Markdown" },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.equal(rc.calls[0].options.parseMode, "Markdown");
    assert.equal(
      rc.calls[0].text,
      wire("*bold* and _italic_ and `code`", "Markdown"),
      "legacy Markdown stays verbatim in Markdown mode",
    );
    assert.equal(outcome.converted, undefined);
  });

  test("runTelegramSend: MarkdownV2 body + parse_mode Markdown → converted to HTML", async () => {
    const rc = recordingClient();
    const outcome = await runTelegramSend(
      { text: "**bold** and _italic_ and `code`", parse_mode: "Markdown" },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.equal(rc.calls[0].options.parseMode, "HTML");
    assert.equal(
      rc.calls[0].text,
      wire("<b>bold</b> and italic and <code>code</code>"),
    );
    assert.deepEqual(outcome.converted, {
      bold: 1,
      underline: 0,
      strike: 0,
      spoiler: 0,
      code: 1,
    });
    assert.ok(
      !rc.calls[0].text.includes("**"),
      "no literal ** reaches the wire",
    );
  });

  test("runTelegramSend: __underline__, ~strike~ and ||spoiler|| convert and are counted", async () => {
    const rc = recordingClient();
    const outcome = await runTelegramSend(
      {
        text: "__underline__ and ~strike~ and ||spoiler||",
        parse_mode: "Markdown",
      },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.equal(rc.calls[0].options.parseMode, "HTML");
    assert.equal(
      rc.calls[0].text,
      wire(
        "<u>underline</u> and <s>strike</s> and <tg-spoiler>spoiler</tg-spoiler>",
      ),
    );
    assert.deepEqual(outcome.converted, {
      bold: 0,
      underline: 1,
      strike: 1,
      spoiler: 1,
      code: 0,
    });
  });

  test("runTelegramSend: a spaced operator pair (~ / ||) never converts", async () => {
    const rc = recordingClient();
    const outcome = await runTelegramSend(
      { text: "cmd || fallback and cd ~ && ls ~", parse_mode: "Markdown" },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, true);
    assert.equal(rc.calls[0].options.parseMode, "Markdown");
    assert.equal(
      rc.calls[0].text,
      wire("cmd || fallback and cd ~ && ls ~", "Markdown"),
    );
    assert.equal(outcome.converted, undefined);
  });
}
