/**
 * Speech-to-text defaults: Venice chat/input_audio with the AGENT_ZERO
 * key fallback and the transcriptions opt-back.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import telegramExtension, { env, ENV_STT_MODE } from "../dist/index.js";
import {
  BOT_TOKEN,
  OWNER_CHAT_ID,
  OWNER_ID,
  getUpdatesResult,
  jsonResponse,
  makeFakeFetch,
} from "./fixtures.mjs";
import { withEnv, makeFakePi, tmpStateFile, tmpDir } from "./index-helpers.mjs";

export function registerSttTests() {
  // ── STT: Venice chat/input_audio default + AGENT_ZERO_API_KEY fallback ──────

  test("env alias: ENV_STT_MODE resolves (BRAID_TG_STT_MODE canonical, TELEGRAM_STT_MODE fallback)", () => {
    withEnv(
      { BRAID_TG_STT_MODE: undefined, TELEGRAM_STT_MODE: "transcriptions" },
      () => {
        assert.equal(env(ENV_STT_MODE), "transcriptions"); // alias fallback
      },
    );
    withEnv(
      { BRAID_TG_STT_MODE: "chat", TELEGRAM_STT_MODE: "transcriptions" },
      () => {
        assert.equal(env(ENV_STT_MODE), "chat"); // canonical wins
      },
    );
    withEnv(
      { BRAID_TG_STT_MODE: undefined, TELEGRAM_STT_MODE: undefined },
      () => {
        assert.equal(env(ENV_STT_MODE), undefined); // neither set
      },
    );
  });

  /** Voice update for the STT factory tests (mirrors voice-inbound fixtures). */
  function makeSttVoiceUpdate(updateId) {
    return {
      update_id: updateId,
      message: {
        message_id: updateId + 1000,
        from: {
          id: OWNER_ID,
          is_bot: false,
          first_name: "Owner",
          username: "owner",
        },
        chat: { id: OWNER_CHAT_ID, type: "private", username: "owner" },
        date: 1700000000,
        voice: {
          file_id: "voice_file_id",
          file_unique_id: "vu",
          duration: 3,
          mime_type: "audio/ogg",
          file_size: 1200,
        },
      },
    };
  }

  /** Fake fetch serving getUpdates + getFile + download + the STT route; records STT calls. */
  function makeSttServer({ updates, sttRoute, sttBody }) {
    const sttCalls = [];
    const bytes = new Uint8Array([0x4f, 0x67, 0x67, 0x53]); // "OggS"
    const handler = async (url, init = {}) => {
      if (url.includes("getUpdates"))
        return jsonResponse(getUpdatesResult(updates));
      if (url.includes("getFile")) {
        return jsonResponse({
          ok: true,
          result: { file_id: "voice_file_id", file_path: "voice/file_1.ogg" },
        });
      }
      if (url.includes("/file/bot")) {
        return new Response(bytes, {
          status: 200,
          headers: { "content-type": "audio/ogg" },
        });
      }
      if (url.includes(sttRoute)) {
        sttCalls.push(init);
        return jsonResponse(sttBody);
      }
      throw new Error(`unexpected url: ${url}`);
    };
    handler.sttCalls = sttCalls;
    return handler;
  }

  test("factory: STT defaults to Venice chat/input_audio on AGENT_ZERO_API_KEY (no BRAID_TG_STT_API_KEY) — inbox voice transcribed via /chat/completions", async () => {
    const pi = makeFakePi();
    const server = makeSttServer({
      updates: [makeSttVoiceUpdate(31)],
      sttRoute: "/chat/completions",
      sttBody: { choices: [{ message: { content: "привет мир" } }] },
    });
    const fetchFn = makeFakeFetch(server);
    let result;
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_ALLOWED_USERS: String(OWNER_ID),
        TELEGRAM_ALLOWED_USERS: undefined,
        BRAID_TG_POLL_DISABLED: "1",
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_TG_STATE_FILE: tmpStateFile("stt-chat"),
        TELEGRAM_STATE_FILE: undefined,
        BRAID_TG_MEDIA_DIR: tmpDir("stt-chat-media"),
        TELEGRAM_MEDIA_DIR: undefined,
        BRAID_HOME: tmpDir("stt-chat-braid"),
        BRAID_TG_STT_API_KEY: undefined,
        TELEGRAM_STT_API_KEY: undefined,
        AGENT_ZERO_API_KEY: "venice-key",
        BRAID_TG_STT_MODE: undefined,
        TELEGRAM_STT_MODE: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
        const inboxTool = pi.tools.find((t) => t.name === "telegram_inbox");
        result = await inboxTool.execute("id", {}, undefined, undefined);
      },
    );

    assert.equal(
      server.sttCalls.length,
      1,
      "STT called once (mode default chat)",
    );
    const sttInit = server.sttCalls[0];
    assert.equal(
      sttInit.headers.Authorization,
      "Bearer venice-key",
      "apiKey falls back to AGENT_ZERO_API_KEY",
    );
    const body = JSON.parse(sttInit.body);
    assert.equal(body.messages[0].content[0].type, "input_audio");
    assert.equal(body.messages[0].content[0].input_audio.format, "ogg");
    assert.equal(
      body.messages[0].content[0].input_audio.data,
      Buffer.from([0x4f, 0x67, 0x67, 0x53]).toString("base64"),
      "input_audio.data is base64 of the downloaded bytes",
    );
    assert.match(
      result.content[0].text,
      /привет мир/,
      "transcript delivered in the inbox message",
    );
  });

  test("factory: BRAID_TG_STT_MODE=transcriptions opts back to the OpenAI /audio/transcriptions route", async () => {
    const pi = makeFakePi();
    const server = makeSttServer({
      updates: [makeSttVoiceUpdate(32)],
      sttRoute: "/audio/transcriptions",
      sttBody: { text: "hello" },
    });
    const fetchFn = makeFakeFetch(server);
    let result;
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_ALLOWED_USERS: String(OWNER_ID),
        TELEGRAM_ALLOWED_USERS: undefined,
        BRAID_TG_POLL_DISABLED: "1",
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_TG_STATE_FILE: tmpStateFile("stt-transcriptions"),
        TELEGRAM_STATE_FILE: undefined,
        BRAID_TG_MEDIA_DIR: tmpDir("stt-transcriptions-media"),
        TELEGRAM_MEDIA_DIR: undefined,
        BRAID_HOME: tmpDir("stt-transcriptions-braid"),
        BRAID_TG_STT_API_KEY: "sk-test",
        TELEGRAM_STT_API_KEY: undefined,
        BRAID_TG_STT_MODE: "transcriptions",
        TELEGRAM_STT_MODE: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
        const inboxTool = pi.tools.find((t) => t.name === "telegram_inbox");
        result = await inboxTool.execute("id", {}, undefined, undefined);
      },
    );

    assert.equal(
      server.sttCalls.length,
      1,
      "STT called once (mode transcriptions)",
    );
    const sttInit = server.sttCalls[0];
    assert.equal(sttInit.headers.Authorization, "Bearer sk-test");
    assert.ok(
      sttInit.body instanceof FormData,
      "multipart form on the transcriptions path",
    );
    assert.match(
      result.content[0].text,
      /hello/,
      "transcript delivered in the inbox message",
    );
  });

  test("factory: mode=transcriptions with NO explicit key does NOT leak the Venice key to the OpenAI endpoint", async () => {
    const pi = makeFakePi();
    const server = makeSttServer({
      updates: [makeSttVoiceUpdate(33)],
      sttRoute: "/audio/transcriptions",
      sttBody: { text: "hello" },
    });
    const fetchFn = makeFakeFetch(server);
    let result;
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_ALLOWED_USERS: String(OWNER_ID),
        TELEGRAM_ALLOWED_USERS: undefined,
        BRAID_TG_POLL_DISABLED: "1",
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_TG_STATE_FILE: tmpStateFile("stt-modegate"),
        TELEGRAM_STATE_FILE: undefined,
        BRAID_TG_MEDIA_DIR: tmpDir("stt-modegate-media"),
        TELEGRAM_MEDIA_DIR: undefined,
        BRAID_HOME: tmpDir("stt-modegate-braid"),
        BRAID_TG_STT_API_KEY: undefined,
        TELEGRAM_STT_API_KEY: undefined,
        AGENT_ZERO_API_KEY: "venice-key",
        BRAID_TG_STT_MODE: "transcriptions",
        TELEGRAM_STT_MODE: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
        const inboxTool = pi.tools.find((t) => t.name === "telegram_inbox");
        result = await inboxTool.execute("id", {}, undefined, undefined);
      },
    );

    assert.equal(
      server.sttCalls.length,
      0,
      "no STT call: the Venice key must never reach the OpenAI /audio/transcriptions endpoint",
    );
    assert.match(
      result.content[0].text,
      /transcript: unavailable/,
      "voice still delivered with the unavailable note (no key configured for this mode)",
    );
  });
}
