/**
 * tool-logic.test.mjs — telegram_send param validation, concise enforcement,
 * and delivery orchestration against a stubbed client. NO network.
 *
 * The truncation/crafting/voice cases live in tool-logic-delivery-cases.mjs,
 * the rich formatted cases in tool-logic-format-cases.mjs, and the split
 * delivery cases in tool-logic-split-cases.mjs; each registers its tests here
 * at load so this path stays the single entry point.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  enforceConcise,
  validateSendParams,
  runTelegramSend,
} from "../dist/lib/tool-logic.js";
import { DEFAULT_SEND_MAX_CHARS } from "../dist/lib/telegram-settings.js";
import {
  clearAgentDeliveredMessage,
  wasAgentDeliveredMessage,
} from "../dist/lib/notify/agent-delivery.js";
import { isIdentityLine } from "../dist/lib/identity.js";

import { BOT_TOKEN, OWNER_CHAT_ID, wire } from "./fixtures.mjs";
import { N, fakeClient, recordingClient } from "./tool-logic-fakes.mjs";
import { registerDeliveryTests } from "./tool-logic-delivery-cases.mjs";
import { registerFormatTests } from "./tool-logic-format-cases.mjs";
import { registerSplitTests } from "./tool-logic-split-cases.mjs";

test("validateSendParams: refuses undefined / empty / whitespace text", () => {
  for (const bad of [
    undefined,
    {},
    { text: "" },
    { text: "   " },
    { text: "\n\t" },
  ]) {
    const r = validateSendParams(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
  }
});

test("defaults: the send cap is 4096 (Telegram's per-message limit)", () => {
  assert.equal(DEFAULT_SEND_MAX_CHARS, 4096);
});

// The plain-path cap is settings-driven (braid.telegram.sendMaxChars,
// 4096 fallback) — index.ts resolves it per call and passes it as
// `sendMaxChars`. These pin the seam behavior and explicit-limit precedence.

test("runTelegramSend: sendMaxChars:300 caps the plain path — over it without a choice → ERROR naming 300", async () => {
  const { client, calls } = fakeClient();
  const outcome = await runTelegramSend(
    { text: "x".repeat(400) },
    { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID, sendMaxChars: 300 },
  );
  assert.equal(outcome.ok, false);
  assert.match(outcome.error ?? "", /limit is 300/);
  assert.match(outcome.error ?? "", /NOTHING was sent/);
  assert.equal(calls.sendMessage.length, 0);
});

test("runTelegramSend: sendMaxChars:300 — a 250-char body sends verbatim", async () => {
  const { client, calls } = fakeClient();
  const body = "y".repeat(250);
  const outcome = await runTelegramSend(
    { text: body },
    { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID, sendMaxChars: 300 },
  );
  assert.equal(outcome.ok, true);
  assert.equal(outcome.truncated, false);
  assert.equal(calls.sendMessage[0].text, wire(body));
});

test("runTelegramSend: an explicit limit overrides the settings cap", async () => {
  const { client, calls } = fakeClient();
  // Over the settings cap but under the explicit limit (and under the plain
  // tweet-length cap, which is what governs a body shipped as raw text).
  const body = "z".repeat(250);
  const outcome = await runTelegramSend(
    { text: body, limit: 1000 },
    { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID, sendMaxChars: 200 },
  );
  assert.equal(outcome.ok, true);
  assert.equal(outcome.truncated, false);
  assert.equal(calls.sendMessage[0].text, wire(body));
});

test("enforceConcise: leaves ≤ cap untouched", () => {
  const short = "a".repeat(N);
  const r = enforceConcise(short);
  assert.equal(r.text, short);
  assert.equal(r.truncated, false);
});

test("enforceConcise: truncates > cap with an ellipsis and flags it", () => {
  const long = "a".repeat(N + 50);
  const r = enforceConcise(long);
  assert.equal(r.text.length, N);
  assert.equal(r.truncated, true);
  assert.ok(r.text.endsWith("…"));
});

test("runTelegramSend: malformed explicit limit / strategy are refused, never ignored", async () => {
  const { client, calls } = fakeClient();
  const badLimit = await runTelegramSend(
    { text: "hi", limit: -5 },
    { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
  );
  assert.equal(badLimit.ok, false);
  assert.match(badLimit.error ?? "", /limit/);
  const badStrategy = await runTelegramSend(
    { text: "hi", strategy: "bogus" },
    { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
  );
  assert.equal(badStrategy.ok, false);
  assert.match(badStrategy.error ?? "", /strategy/);
  assert.equal(
    calls.sendMessage.length,
    0,
    "nothing sent for malformed explicit params",
  );
});

// The [tg-end] marker is an INBOUND parse boundary only (owner, Aug 9):
// outbound sends the raw trimmed text verbatim, never the marker. The
// delivery tests below pin that with negative assertions.

test("runTelegramSend: delivers text and returns message_id", async () => {
  const { client, calls } = fakeClient();
  const outcome = await runTelegramSend(
    { text: "hello owner" },
    { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
  );
  assert.equal(outcome.ok, true);
  assert.equal(outcome.messageId, 42);
  assert.equal(outcome.channel, "text");
  assert.equal(outcome.truncated, false);
  assert.equal(calls.sendMessage.length, 1);
  assert.equal(calls.sendMessage[0].token, BOT_TOKEN);
  assert.equal(calls.sendMessage[0].chatId, OWNER_CHAT_ID);
  // Outbound carries NO end marker (marker is inbound-only, item 20): raw
  // trimmed text verbatim.
  assert.equal(calls.sendMessage[0].text, wire(`hello owner`));
  assert.ok(
    !calls.sendMessage[0].text.includes("[tg-end]"),
    "outbound must NOT carry the inbound-only [tg-end] marker",
  );
});

// Poller-liveness guard: a successful send
// while the inbound poller is dead must WARN on the outcome — the owner's
// reply would never be consumed. ok:false outcomes stay untouched.
test("runTelegramSend: poller OFF warns on success, stays silent on failure and when running", async () => {
  const { client } = fakeClient();
  const ok = await runTelegramSend(
    { text: "hello" },
    {
      client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      pollerRunning: () => false,
    },
  );
  assert.equal(ok.ok, true);
  assert.match(ok.warn ?? "", /inbound poller OFF/);
  assert.match(ok.warn ?? "", /telegram_poller/);

  const running = await runTelegramSend(
    { text: "hello owner" },
    {
      client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      pollerRunning: () => true,
    },
  );
  assert.equal(running.ok, true);
  assert.equal(running.warn, undefined);

  const failed = fakeClient({
    onSendMessage: () => ({ ok: false, error: "boom" }),
  });
  const failOutcome = await runTelegramSend(
    { text: "hello owner" },
    {
      client: failed.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      pollerRunning: () => false,
    },
  );
  assert.equal(failOutcome.ok, false);
  assert.equal(failOutcome.warn, undefined);

  // Absent check dep = legacy behavior, no warning.
  const noDep = await runTelegramSend(
    { text: "hello owner" },
    { client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
  );
  assert.equal(noDep.ok, true);
  assert.equal(noDep.warn, undefined);
});

registerDeliveryTests();
registerFormatTests();
registerSplitTests();

// ── agent-delivery flag (owner double-message fix) ─────────────────────────

test("runTelegramSend: successful concise send marks the agent-delivered flag", async () => {
  clearAgentDeliveredMessage();
  const f = fakeClient();
  const outcome = await runTelegramSend(
    { text: "hello owner" },
    { client: f.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
  );
  assert.equal(outcome.ok, true);
  assert.equal(
    wasAgentDeliveredMessage(),
    true,
    "delivery marked — live-update will suppress its auto summary",
  );
});

test("runTelegramSend: failed send does NOT mark the flag", async () => {
  clearAgentDeliveredMessage();
  const f = fakeClient();
  f.ignore = true;
  const outcome = await runTelegramSend(
    { text: "hello owner" },
    { client: f.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
  );
  assert.equal(outcome.ok, false);
  assert.equal(
    wasAgentDeliveredMessage(),
    false,
    "no delivery — nothing to suppress",
  );
});

test("runTelegramSend: rich HTML send marks the flag", async () => {
  clearAgentDeliveredMessage();
  const f = fakeClient();
  const outcome = await runTelegramSend(
    { text: "<b>Отчёт</b> готов", rich: true, parse_mode: "HTML" },
    { client: f.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
  );
  assert.equal(outcome.ok, true);
  assert.equal(wasAgentDeliveredMessage(), true);
  clearAgentDeliveredMessage();
});

test("a rich send that splits into three parts carries the label once, in the first part", async () => {
  const rc = recordingClient();
  // Three messages at Telegram's 4096: a body of 12000 chars of bullet lines.
  const line = "- point " + "z".repeat(30);
  const body = Array.from({ length: Math.ceil(12000 / (line.length + 1)) })
    .map(() => line)
    .join("\n")
    .slice(0, 12000);
  const outcome = await runTelegramSend(
    { text: body, rich: true },
    { client: rc.client, token: BOT_TOKEN, chatId: OWNER_CHAT_ID },
  );
  assert.equal(outcome.ok, true);
  assert.equal(outcome.chunks, 3, "the fixture sized itself to three parts");
  assert.equal(rc.calls.length, 3);

  const labelled = rc.calls.filter((call) => call.text.includes("[braid · "));
  assert.equal(labelled.length, 1, "the label appears in exactly one part");
  assert.equal(
    isIdentityLine(rc.calls[0].text.split("\n")[0]),
    true,
    "and that part is the first",
  );
  for (const call of rc.calls) {
    assert.ok(
      call.text.length <= 4096,
      `chunk ${call.text.length} within 4096`,
    );
  }
});
