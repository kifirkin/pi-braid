/**
 * Environment aliases, the if-has-token guard, envelope formatting and
 * the auto-notify listener gate.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import telegramExtension, {
  env,
  formatInboundMessage,
  isTelegramEnabled,
  ENV_TOKEN,
  ENV_CHAT_ID,
  ENV_POLL_DISABLED,
  ENV_POLL_ENABLED,
  ENV_NOTIFY_ENABLED,
  ENV_NOTIFY_MODEL,
  ENV_NOTIFY_MAX_PER_MIN,
} from "../dist/index.js";
import { BOT_TOKEN, OWNER_CHAT_ID } from "./fixtures.mjs";
import { withEnv, makeFakePi, emptyUpdatesFetch } from "./index-helpers.mjs";

export function registerEnvFormatTests() {
  test("isTelegramEnabled: false when neither BRAID_TG nor TELEGRAM token is set, true with BRAID_TG_BOT_TOKEN", () => {
    withEnv(
      { BRAID_TG_BOT_TOKEN: undefined, TELEGRAM_BOT_TOKEN: undefined },
      () => {
        assert.equal(isTelegramEnabled(), false);

        process.env.BRAID_TG_BOT_TOKEN = " 123456:ABC-DEF ";
        assert.equal(isTelegramEnabled(), true); // trimmed non-empty
      },
    );
  });

  test("env alias: only TELEGRAM_BOT_TOKEN set => enabled + token resolved from the alias", () => {
    withEnv(
      { BRAID_TG_BOT_TOKEN: undefined, TELEGRAM_BOT_TOKEN: " 456:DEF " },
      () => {
        assert.equal(isTelegramEnabled(), true);
        assert.equal(env(ENV_TOKEN), "456:DEF"); // trimmed fallback used
      },
    );
  });

  test("env alias: both set => BRAID_TG_BOT_TOKEN wins", () => {
    withEnv(
      { BRAID_TG_BOT_TOKEN: "222:CANONICAL", TELEGRAM_BOT_TOKEN: "111:ALIAS" },
      () => {
        assert.equal(isTelegramEnabled(), true);
        assert.equal(env(ENV_TOKEN), "222:CANONICAL");
      },
    );
  });

  test("env alias: chat id resolution honors the same order (BRAID_TG first, TELEGRAM fallback)", () => {
    withEnv({ BRAID_TG_CHAT_ID: undefined, TELEGRAM_CHAT_ID: "111" }, () => {
      assert.equal(env(ENV_CHAT_ID), "111"); // alias fallback
    });
    withEnv({ BRAID_TG_CHAT_ID: "222", TELEGRAM_CHAT_ID: "111" }, () => {
      assert.equal(env(ENV_CHAT_ID), "222"); // canonical wins
    });
  });

  test("formatInboundMessage: braid-whisper envelope with sender provenance, send-time header, end marker", () => {
    // T3/TG-inbound: the header carries the message's SEND time as `@ HH:MM TZ`
    // (from TelegramUpdate.date via receivedAt, owner TZ Europe/Moscow). Epoch
    // 2026-09-03T14:05:00Z renders as 17:05 MSK (UTC+3).
    const sentAt = Date.parse("2026-09-03T14:05:00Z");
    const out = formatInboundMessage({
      updateId: 1,
      messageId: 2,
      fromId: 111222333,
      username: "kifir",
      firstName: "Owner",
      chatId: 999888777,
      chatType: "private",
      text: "  please summarize  ",
      receivedAt: sentAt,
    });
    // Full braid-whisper envelope: prefix + body + [braid-whisper-end]
    assert.ok(
      out.startsWith(
        "[braid-whisper - telegram @ 17:05 MSK]\nfrom @kifir (Owner) in chat 999888777/private\nmsg 2\n\n",
      ),
      `header must carry the send-time clock: ${out.split("\n")[0]}`,
    );
    assert.ok(out.includes("please summarize"));
    assert.ok(out.endsWith("\n[braid-whisper-end]"));
  });

  test("formatInboundMessage: falls back to id when no username, no firstName noise", () => {
    const out = formatInboundMessage({
      updateId: 1,
      messageId: 2,
      fromId: 555,
      chatId: 1,
      chatType: "private",
      text: "hi",
      receivedAt: Date.parse("2026-09-03T14:05:00Z"),
    });
    assert.ok(
      out.startsWith(
        "[braid-whisper - telegram @ 17:05 MSK]\nfrom id 555 in chat 1/private\nmsg 2\n\n",
      ),
    );
    assert.ok(out.endsWith("\n[braid-whisper-end]"));
  });

  test("formatInboundMessage: non-finite receivedAt omits the send-time clock (header still valid)", () => {
    const out = formatInboundMessage({
      updateId: 1,
      messageId: 2,
      fromId: 555,
      chatId: 1,
      chatType: "private",
      text: "hi",
      receivedAt: NaN,
    });
    assert.ok(
      out.startsWith(
        "[braid-whisper - telegram]\nfrom id 555 in chat 1/private\nmsg 2\n\n",
      ),
    );
    assert.ok(out.endsWith("\n[braid-whisper-end]"));
  });

  // ── BRAID_TG_POLL_DISABLED inbound opt-out ──────────────────────────────────

  test("env alias: TELEGRAM_POLL_DISABLED resolves; BRAID_TG_POLL_DISABLED wins when both set", () => {
    withEnv(
      { BRAID_TG_POLL_DISABLED: undefined, TELEGRAM_POLL_DISABLED: "1" },
      () => {
        assert.equal(env(ENV_POLL_DISABLED), "1"); // alias fallback
      },
    );
    withEnv(
      { BRAID_TG_POLL_DISABLED: "1", TELEGRAM_POLL_DISABLED: undefined },
      () => {
        assert.equal(env(ENV_POLL_DISABLED), "1"); // canonical
      },
    );
    withEnv(
      { BRAID_TG_POLL_DISABLED: "true", TELEGRAM_POLL_DISABLED: "1" },
      () => {
        assert.equal(env(ENV_POLL_DISABLED), "true"); // canonical trumps alias
      },
    );
    withEnv(
      { BRAID_TG_POLL_DISABLED: undefined, TELEGRAM_POLL_DISABLED: undefined },
      () => {
        assert.equal(env(ENV_POLL_DISABLED), undefined); // neither set
      },
    );
  });

  test("env alias: TELEGRAM_POLL_ENABLED resolves; BRAID_TG_POLL_ENABLED wins when both set", () => {
    withEnv(
      { BRAID_TG_POLL_ENABLED: undefined, TELEGRAM_POLL_ENABLED: "1" },
      () => {
        assert.equal(env(ENV_POLL_ENABLED), "1"); // alias fallback
      },
    );
    withEnv(
      { BRAID_TG_POLL_ENABLED: "1", TELEGRAM_POLL_ENABLED: undefined },
      () => {
        assert.equal(env(ENV_POLL_ENABLED), "1"); // canonical
      },
    );
    withEnv(
      { BRAID_TG_POLL_ENABLED: "true", TELEGRAM_POLL_ENABLED: "1" },
      () => {
        assert.equal(env(ENV_POLL_ENABLED), "true"); // canonical trumps alias
      },
    );
    withEnv(
      { BRAID_TG_POLL_ENABLED: undefined, TELEGRAM_POLL_ENABLED: undefined },
      () => {
        assert.equal(env(ENV_POLL_ENABLED), undefined); // neither set
      },
    );
  });

  test("env alias: notify flags resolve (BRAID_TG_NOTIFY_* canonical, TELEGRAM_NOTIFY_* fallback)", () => {
    withEnv(
      { BRAID_TG_NOTIFY_ENABLED: undefined, TELEGRAM_NOTIFY_ENABLED: "1" },
      () => {
        assert.equal(env(ENV_NOTIFY_ENABLED), "1");
      },
    );
    withEnv(
      { BRAID_TG_NOTIFY_ENABLED: "1", TELEGRAM_NOTIFY_ENABLED: undefined },
      () => {
        assert.equal(env(ENV_NOTIFY_ENABLED), "1");
      },
    );
    withEnv(
      {
        BRAID_TG_NOTIFY_ENABLED: undefined,
        TELEGRAM_NOTIFY_ENABLED: undefined,
      },
      () => {
        assert.equal(env(ENV_NOTIFY_ENABLED), undefined);
      },
    );
    withEnv(
      {
        BRAID_TG_NOTIFY_MODEL: undefined,
        TELEGRAM_NOTIFY_MODEL: "openrouter/mini",
      },
      () => {
        assert.equal(env(ENV_NOTIFY_MODEL), "openrouter/mini");
      },
    );
    withEnv(
      { BRAID_TG_NOTIFY_MAX_PER_MIN: "2", TELEGRAM_NOTIFY_MAX_PER_MIN: "9" },
      () => {
        assert.equal(env(ENV_NOTIFY_MAX_PER_MIN), "2");
      },
    );
  });

  test("factory: turn_end auto-notify listener registered ONLY when BRAID_TG_NOTIFY_ENABLED=1", async () => {
    const pi = makeFakePi();
    const fetchFn = emptyUpdatesFetch();
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_CHAT_ID: String(OWNER_CHAT_ID),
        TELEGRAM_CHAT_ID: undefined,
        BRAID_TG_POLL_DISABLED: "1",
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_TG_NOTIFY_ENABLED: undefined,
        TELEGRAM_NOTIFY_ENABLED: undefined,
        BRAID_TG_LIVE_UPDATE_ENABLED: "0",
        TELEGRAM_LIVE_UPDATE_ENABLED: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );
    assert.equal(
      pi.handlers.has("turn_end"),
      false,
      "notify is opt-in — no listener when disabled (live-update also off)",
    );

    const pi2 = makeFakePi();
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_CHAT_ID: String(OWNER_CHAT_ID),
        TELEGRAM_CHAT_ID: undefined,
        BRAID_TG_POLL_DISABLED: "1",
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_TG_NOTIFY_ENABLED: "1",
        TELEGRAM_NOTIFY_ENABLED: undefined,
        BRAID_TG_LIVE_UPDATE_ENABLED: "0",
        TELEGRAM_LIVE_UPDATE_ENABLED: undefined,
      },
      async () => {
        await telegramExtension(pi2, { fetch: emptyUpdatesFetch() });
      },
    );
    assert.equal(
      pi2.handlers.has("turn_end"),
      true,
      "notify listener registered when enabled",
    );
  });
}
