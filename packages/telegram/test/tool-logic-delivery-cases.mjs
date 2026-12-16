/**
 * Delivery orchestration cases for runTelegramSend: truncation contract,
 * crafting, voice, and error paths. Registered by tool-logic.test.mjs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { runTelegramSend } from "../dist/lib/tool-logic.js";
import { OUTBOUND_PLAIN_MAX_CHARS } from "../dist/lib/notify/outbound.js";

import { BOT_TOKEN, OWNER_CHAT_ID, wire } from "./fixtures.mjs";
import { N, fakeClient, recordingClient } from "./tool-logic-fakes.mjs";

export function registerDeliveryTests() {
  // Truncation contract: over-limit without an
  // explicit choice = ERROR result + NOTHING sent. The crafting model distills
  // first (LLM rewrite); only an explicit strategy:"truncate" hard-truncates.

  test("runTelegramSend: over-limit without explicit choice → ERROR, nothing sent (no silent truncate)", async () => {
    const { client, calls } = fakeClient();
    const long = "b".repeat(N + 100);
    const outcome = await runTelegramSend(
      { text: long },
      { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(
      outcome.ok,
      false,
      "over-limit without an explicit choice must NOT send",
    );
    assert.equal(outcome.truncated, false);
    assert.match(outcome.error ?? "", /limit/i);
    assert.match(outcome.error ?? "", /NOTHING was sent/);
    assert.equal(
      calls.sendMessage.length,
      0,
      "nothing sent on the over-limit default error",
    );
    // The error names the options (rich / shorter / explicit strategy).
    assert.match(outcome.error ?? "", /rich:true/);
    assert.match(outcome.error ?? "", /strategy:"truncate"/);
  });

  test("runTelegramSend: explicit strategy:'truncate' → hard-truncated to the limit and sent", async () => {
    const { client, calls } = fakeClient();
    // The shipped plain body must fit the tweet-length cap; the truncation
    // contract is exercised at a limit under it.
    const limit = OUTBOUND_PLAIN_MAX_CHARS;
    const long = "b".repeat(limit + 100);
    const outcome = await runTelegramSend(
      { text: long, strategy: "truncate" },
      { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID, sendMaxChars: limit },
    );
    assert.equal(outcome.ok, true);
    assert.equal(
      outcome.truncated,
      true,
      "explicit truncate flags the shortening",
    );
    assert.ok(outcome.warn);
    assert.equal(calls.sendMessage[0].text, wire("b".repeat(limit - 1) + "…"));
    assert.match(outcome.warn, /truncate/);
  });

  test("runTelegramSend: explicit strategy:'truncate' skips crafting (user chose truncate, not a rewrite)", async () => {
    const { client, calls } = fakeClient();
    let craftCalls = 0;
    const craft = async () => {
      craftCalls++;
      return { text: "crafted", crafted: true };
    };
    const limit = OUTBOUND_PLAIN_MAX_CHARS;
    const outcome = await runTelegramSend(
      { text: "a".repeat(limit + 10), strategy: "truncate" },
      {
        client,
        token: BOT_TOKEN,
        chatId: OWNER_CHAT_ID,
        craft,
        sendMaxChars: limit,
      },
    );
    assert.equal(outcome.ok, true);
    assert.equal(outcome.truncated, true);
    assert.equal(craftCalls, 0, "no LLM rewrite when the strategy is explicit");
    assert.equal(calls.sendMessage[0].text, wire("a".repeat(limit - 1) + "…"));
  });

  test("runTelegramSend: explicit strategy:'error' → error, nothing sent, even though craft could run", async () => {
    const { client, calls } = fakeClient();
    let craftCalls = 0;
    const craft = async () => {
      craftCalls++;
      return { text: "crafted short", crafted: true };
    };
    const outcome = await runTelegramSend(
      { text: "a".repeat(N + 10), strategy: "error" },
      { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID, craft },
    );
    assert.equal(outcome.ok, false);
    assert.equal(craftCalls, 0, "explicit error strategy skips crafting");
    assert.equal(calls.sendMessage.length, 0);
    assert.match(outcome.error ?? "", /NOTHING was sent/);
  });

  test("runTelegramSend: explicit limit honored — text within the limit sends verbatim (no crafting)", async () => {
    const rc = recordingClient();
    let craftCalls = 0;
    const craft = async () => {
      craftCalls++;
      return { text: "crafted", crafted: true };
    };
    // Under the explicit limit of 1000 and under the plain tweet-length cap.
    const body = "c".repeat(250);
    const outcome = await runTelegramSend(
      { text: body, limit: 1000 },
      { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID, craft },
    );
    assert.equal(outcome.ok, true);
    assert.equal(outcome.truncated, false);
    assert.equal(
      craftCalls,
      0,
      "within an explicit limit there is nothing to distill",
    );
    assert.equal(
      rc.calls[0].text,
      wire(body),
      "verbatim delivery up to the explicit limit",
    );
  });

  test("runTelegramSend: explicit limit honored — over it without strategy → error stating THE limit", async () => {
    const { client, calls } = fakeClient();
    const body = "d".repeat(1200);
    const outcome = await runTelegramSend(
      { text: body, limit: 1000 },
      { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, false);
    assert.match(outcome.error ?? "", /limit is 1000/);
    assert.match(outcome.error ?? "", /NOTHING was sent/);
    assert.equal(calls.sendMessage.length, 0);
  });

  test("runTelegramSend: crafted result that still exceeds the limit → error (no truncate of the craft)", async () => {
    const { client, calls } = fakeClient();
    const craft = async () => ({ text: "e".repeat(N + 5), crafted: true });
    const outcome = await runTelegramSend(
      { text: "a".repeat(N + 50) },
      { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID, craft },
    );
    assert.equal(
      outcome.ok,
      false,
      "distillation failure is an error, never a silent truncate",
    );
    assert.equal(calls.sendMessage.length, 0);
  });

  test("runTelegramSend: craft hook replaces dumb truncate — crafted text is delivered", async () => {
    const { client, calls } = fakeClient();
    const craftCalls = [];
    const craft = async (text) => {
      craftCalls.push(text);
      return { text: "distilled: the long message, concise", crafted: true };
    };
    const outcome = await runTelegramSend(
      { text: "a".repeat(N + 100) },
      { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID, craft },
    );
    assert.equal(outcome.ok, true);
    assert.equal(outcome.truncated, false);
    assert.equal(craftCalls.length, 1);
    assert.equal(
      calls.sendMessage[0].text,
      wire("distilled: the long message, concise"),
    );
    assert.ok(
      !calls.sendMessage[0].text.includes("[tg-end]"),
      "crafted outbound must not carry the inbound-only marker",
    );
  });

  test("runTelegramSend: craft returning null (model unavailable) → ERROR, nothing sent (A1)", async () => {
    const { client, calls } = fakeClient();
    const craft = async () => null; // model unavailable
    const long = "c".repeat(N + 50);
    const outcome = await runTelegramSend(
      { text: long },
      { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID, craft },
    );
    assert.equal(
      outcome.ok,
      false,
      "no silent truncate when crafting is unavailable",
    );
    assert.match(outcome.error ?? "", /NOTHING was sent/);
    assert.equal(calls.sendMessage.length, 0);
  });

  test("runTelegramSend: a throwing craft hook → ERROR, nothing sent (A1)", async () => {
    const { client, calls } = fakeClient();
    const craft = async () => {
      throw new Error("LLM down");
    };
    const long = "d".repeat(N + 25);
    const outcome = await runTelegramSend(
      { text: long },
      { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID, craft },
    );
    assert.equal(
      outcome.ok,
      false,
      "crafting failure must not silently truncate",
    );
    assert.match(outcome.error ?? "", /NOTHING was sent/);
    assert.equal(calls.sendMessage.length, 0);
  });

  test("runTelegramSend: short text skips crafting entirely (verbatim delivery)", async () => {
    const { client, calls } = fakeClient();
    let craftCalls = 0;
    const craft = async () => {
      craftCalls++;
      return { text: "x", crafted: true };
    };
    await runTelegramSend(
      { text: "hi owner" },
      { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID, craft },
    );
    assert.equal(craftCalls, 0, "no model call for already-concise text");
    assert.equal(calls.sendMessage[0].text, wire("hi owner"));
  });

  test("runTelegramSend: refuses empty text before any send", async () => {
    const { client, calls } = fakeClient();
    const outcome = await runTelegramSend(
      { text: "" },
      { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /text.*required/i);
    assert.equal(calls.sendMessage.length, 0);
  });

  test("runTelegramSend: surfaces a delivery failure (not a throw)", async () => {
    const fc = fakeClient();
    fc.ignore = true; // client will fail the send
    const outcome = await runTelegramSend(
      { text: "will fail" },
      { client: fc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
    );
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /injected failure/);
  });

  test("runTelegramSend: voice without a configured TTS is refused with a clear error", async () => {
    const { client, calls } = fakeClient();
    const outcome = await runTelegramSend(
      { text: "important", voice: true, voiceText: "read this aloud" },
      { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID }, // tts omitted
    );
    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /TTS|voice/i);
    assert.equal(calls.sendMessage.length, 0);
    assert.equal(calls.sendVoiceNote.length, 0);
  });

  test("runTelegramSend: voice with a TTS hook synthesizes OGG and calls sendVoiceNote", async () => {
    const { client, calls } = fakeClient();
    const tts = { synthesize: async (text) => Buffer.from(`OGG:${text}`) };
    const outcome = await runTelegramSend(
      {
        text: "summary",
        voice: true,
        voiceText: "this is the long read-aloud text",
      },
      { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID, tts },
    );
    assert.equal(outcome.ok, true);
    assert.equal(outcome.messageId, 77);
    assert.equal(outcome.channel, "voice");
    assert.equal(calls.sendMessage.length, 0);
    assert.equal(calls.sendVoiceNote.length, 1);
    const sent = calls.sendVoiceNote[0];
    assert.equal(sent.token, BOT_TOKEN);
    assert.equal(sent.chatId, OWNER_CHAT_ID);
    assert.equal(sent.caption, wire("summary")); // concise text is the caption
    assert.ok(sent.ogg instanceof Buffer);
    assert.ok(sent.ogg.toString().startsWith("OGG:"));
  });

  test("runTelegramSend: voice with tts but voiceText falls back to the concise text", async () => {
    const { client, calls } = fakeClient();
    const tts = { synthesize: async (text) => Buffer.from(`OGG:${text}`) };
    const outcome = await runTelegramSend(
      { text: "short summary", voice: true },
      { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID, tts },
    );
    assert.equal(outcome.ok, true);
    assert.equal(calls.sendVoiceNote[0].caption, wire("short summary"));
    assert.ok(calls.sendVoiceNote[0].ogg.toString().startsWith("OGG:"));
  });
}
