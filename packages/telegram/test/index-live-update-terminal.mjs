/**
 * Terminal turn handling: abort and error turns release the live-update
 * indicator and a later completed turn still finishes with Done.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import telegramExtension from "../dist/index.js";
import {
  BOT_TOKEN,
  OWNER_CHAT_ID,
  OWNER_ID,
  getUpdatesResult,
  jsonResponse,
  makeFakeFetch,
  makeUpdate,
  makeUpdatesServer,
  sendMessageResult,
  wire,
} from "./fixtures.mjs";
import { sleep, waitFor } from "./helpers/poll.mjs";
import {
  TRACKED_START_TEXT,
  TRACKED_DONE_TEXT,
  TRACKED_TERMINAL_TEXT,
} from "../dist/lib/notify/live-update.js";
import {
  withEnv,
  makeFakePi,
  tmpStateFile,
  freshControlRoot,
  waitForPollerEffect,
  waitForTrackedRecord,
} from "./index-helpers.mjs";

export function registerLiveUpdateTerminalTests() {
  // ── §5b-2: abort/error turns TERMINATE the live-update indicator ───────────
  // Canonical terminal detection (context-manager handlers/events.ts): the last
  // assistant stopReason is "error" or "aborted" (or there is no assistant
  // report at all) → the task is OVER without a report, so the tracked message
  // must be edited to "⏹️ Turn ended without a report" and the persisted state
  // cleared. toolUse (and other non-terminal) turns keep it active.

  test("factory: §5b-2 — abort turn releases the indicator (terminal edit, state cleared, no summary)", async () => {
    const pi = makeFakePi();
    const liveStateFile = tmpStateFile("live-5b2-abort");
    const updates = [makeUpdate(15, { text: "start the task" })];
    const updatesHandler = makeUpdatesServer(updates);
    const sent = [];
    const edited = [];
    const fetchFn = makeFakeFetch(async (url, init) => {
      if (url.includes("sendMessage")) {
        const body = JSON.parse(init.body);
        sent.push(body);
        return jsonResponse(sendMessageResult(7001));
      }
      if (url.includes("editMessageText")) {
        const body = JSON.parse(init.body);
        edited.push(body);
        return jsonResponse({
          ok: true,
          result: { message_id: body.message_id },
        });
      }
      return updatesHandler(url);
    });
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_CHAT_ID: String(OWNER_CHAT_ID),
        TELEGRAM_CHAT_ID: undefined,
        BRAID_TG_ALLOWED_USERS: String(OWNER_ID),
        TELEGRAM_ALLOWED_USERS: undefined,
        BRAID_TG_POLL_ENABLED: "1",
        TELEGRAM_POLL_ENABLED: undefined,
        BRAID_TG_COALESCE_WINDOW_MS: "30",
        TELEGRAM_COALESCE_WINDOW_MS: undefined,
        BRAID_TG_POLL_DISABLED: undefined,
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_HOME: freshControlRoot("live-5b2-abort"),
        BRAID_TG_STATE_FILE: tmpStateFile("live-5b2-abort-offset"),
        TELEGRAM_STATE_FILE: undefined,
        BRAID_TG_LIVE_UPDATE_ENABLED: "1",
        TELEGRAM_LIVE_UPDATE_ENABLED: undefined,
        BRAID_TG_LIVE_UPDATE_STATE_FILE: liveStateFile,
        TELEGRAM_LIVE_UPDATE_STATE_FILE: undefined,
        BRAID_TG_NOTIFY_ENABLED: undefined,
        TELEGRAM_NOTIFY_ENABLED: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    try {
      // sent[0] = boot control keyboard (poller-start seam); sent[1] = tracked Working….
      await waitForPollerEffect(
        "the control message + tracked indicator never appeared",
        () => sent.length >= 2,
        3000,
      );
      assert.equal(
        sent.length,
        2,
        "boot control keyboard + tracked Working… pinned",
      );
      assert.ok(sent[0].reply_markup, "sent[0] is the control keyboard");
      assert.equal(sent[1].text, wire(TRACKED_START_TEXT));
      await waitForTrackedRecord(liveStateFile);

      // Abort with NO assistant content — shouldNotifyTurnEnd was false; the
      // indicator must still be released on the terminal path.
      const abortEvent = {
        type: "turn_end",
        turnIndex: 1,
        message: { role: "assistant", content: [], stopReason: "aborted" },
        toolResults: [],
      };
      for (const fn of pi.handlers.get("turn_end") ?? [])
        await fn(abortEvent, undefined);

      assert.equal(
        edited.length,
        1,
        "abort turn edits the tracked message once",
      );
      assert.equal(edited[0].message_id, 7001);
      assert.equal(
        edited[0].text,
        wire(TRACKED_TERMINAL_TEXT),
        "terminal edit text, distinct from Done",
      );
      assert.notEqual(edited[0].text, wire(TRACKED_DONE_TEXT));
      assert.equal(
        sent.length,
        2,
        "NO summary on an aborted turn (control keyboard + Working… only)",
      );
      assert.deepEqual(
        JSON.parse(readFileSync(liveStateFile, "utf8")),
        { messageId: 0, chatId: 0, startedAt: 0 },
        "state file cleared → indicator released (§5b-2)",
      );
    } finally {
      pi.emit("session_shutdown");
      await sleep(50);
    }
  });

  test("factory: §5b-2 — error turn with partial text terminates, never '✅ Done' + summary", async () => {
    const pi = makeFakePi();
    const liveStateFile = tmpStateFile("live-5b2-error");
    const updates = [makeUpdate(16, { text: "run the report" })];
    const updatesHandler = makeUpdatesServer(updates);
    const sent = [];
    const edited = [];
    const fetchFn = makeFakeFetch(async (url, init) => {
      if (url.includes("sendMessage")) {
        const body = JSON.parse(init.body);
        sent.push(body);
        return jsonResponse(sendMessageResult(7002));
      }
      if (url.includes("editMessageText")) {
        const body = JSON.parse(init.body);
        edited.push(body);
        return jsonResponse({
          ok: true,
          result: { message_id: body.message_id },
        });
      }
      return updatesHandler(url);
    });
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_CHAT_ID: String(OWNER_CHAT_ID),
        TELEGRAM_CHAT_ID: undefined,
        BRAID_TG_ALLOWED_USERS: String(OWNER_ID),
        TELEGRAM_ALLOWED_USERS: undefined,
        BRAID_TG_POLL_ENABLED: "1",
        TELEGRAM_POLL_ENABLED: undefined,
        BRAID_TG_COALESCE_WINDOW_MS: "30",
        TELEGRAM_COALESCE_WINDOW_MS: undefined,
        BRAID_TG_POLL_DISABLED: undefined,
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_HOME: freshControlRoot("live-5b2-error"),
        BRAID_TG_STATE_FILE: tmpStateFile("live-5b2-error-offset"),
        TELEGRAM_STATE_FILE: undefined,
        BRAID_TG_LIVE_UPDATE_ENABLED: "1",
        TELEGRAM_LIVE_UPDATE_ENABLED: undefined,
        BRAID_TG_LIVE_UPDATE_STATE_FILE: liveStateFile,
        TELEGRAM_LIVE_UPDATE_STATE_FILE: undefined,
        BRAID_TG_NOTIFY_ENABLED: undefined,
        TELEGRAM_NOTIFY_ENABLED: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    try {
      // sent[0] = boot control keyboard (poller-start seam); sent[1] = tracked Working….
      await waitForPollerEffect(
        "the control message + tracked indicator never appeared",
        () => sent.length >= 2,
        3000,
      );
      assert.equal(
        sent.length,
        2,
        "boot control keyboard + tracked Working… pinned",
      );
      assert.equal(sent[1].text, wire(TRACKED_START_TEXT));
      await waitForTrackedRecord(liveStateFile);

      // Error with STALE partial text: the old finish() path would have treated
      // this as a completed answer ("✅ Done" + summary). §5b-2 says error is
      // terminal — the indicator must terminate, never fake completion.
      const errorEvent = {
        type: "turn_end",
        turnIndex: 100,
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "partial output before the failure" },
          ],
          stopReason: "error",
        },
        toolResults: [],
      };
      for (const fn of pi.handlers.get("turn_end") ?? [])
        await fn(errorEvent, undefined);

      assert.equal(
        edited.length,
        1,
        "error turn edits the tracked message once",
      );
      assert.equal(
        edited[0].text,
        wire(TRACKED_TERMINAL_TEXT),
        "error → terminal edit, NOT ✅ Done",
      );
      assert.equal(
        sent.length,
        2,
        "error turn sends NO summary (control keyboard + Working… only)",
      );
      assert.deepEqual(
        JSON.parse(readFileSync(liveStateFile, "utf8")),
        { messageId: 0, chatId: 0, startedAt: 0 },
        "state file cleared on error → indicator released",
      );
    } finally {
      pi.emit("session_shutdown");
      await sleep(50);
    }
  });

  test("factory: §5b-2 — a completed turn still finishes '✅ Done' after a prior abort released the indicator", async () => {
    const pi = makeFakePi();
    const liveStateFile = tmpStateFile("live-5b2-coexist");
    // Deterministic inbound sequencing: the second owner message is gated behind
    // a flag flipped only AFTER the abort has released the first tracked message
    // — no reliance on poller timing.
    let releaseSecondInbound = false;
    const sent = [];
    const edited = [];
    let messageSeq = 8000;
    const firstTask = makeUpdate(17, { text: "first task" });
    const fetchFn = makeFakeFetch(async (url, init) => {
      if (url.includes("sendMessage")) {
        const body = JSON.parse(init.body);
        sent.push(body);
        return jsonResponse(sendMessageResult(++messageSeq));
      }
      if (url.includes("editMessageText")) {
        const body = JSON.parse(init.body);
        edited.push(body);
        return jsonResponse({
          ok: true,
          result: { message_id: body.message_id },
        });
      }
      // getUpdates: owner message 17, then 18 once the flag is released.
      // Offset-aware (mirrors makeUpdatesServer) so 17 is never redelivered.
      const batch = [firstTask];
      if (releaseSecondInbound)
        batch.push(makeUpdate(18, { text: "second task" }));
      const offset = Number(new URL(url).searchParams.get("offset") ?? 0);
      const available = batch
        .filter((u) => u.update_id >= offset)
        .sort((a, b) => a.update_id - b.update_id);
      return jsonResponse(getUpdatesResult(available));
    });
    await withEnv(
      {
        BRAID_TG_BOT_TOKEN: BOT_TOKEN,
        TELEGRAM_BOT_TOKEN: undefined,
        BRAID_TG_CHAT_ID: String(OWNER_CHAT_ID),
        TELEGRAM_CHAT_ID: undefined,
        BRAID_TG_ALLOWED_USERS: String(OWNER_ID),
        TELEGRAM_ALLOWED_USERS: undefined,
        BRAID_TG_POLL_ENABLED: "1",
        TELEGRAM_POLL_ENABLED: undefined,
        BRAID_TG_COALESCE_WINDOW_MS: "30",
        TELEGRAM_COALESCE_WINDOW_MS: undefined,
        BRAID_TG_POLL_DISABLED: undefined,
        TELEGRAM_POLL_DISABLED: undefined,
        BRAID_HOME: freshControlRoot("live-5b2-coexist"),
        BRAID_TG_STATE_FILE: tmpStateFile("live-5b2-coexist-offset"),
        TELEGRAM_STATE_FILE: undefined,
        BRAID_TG_LIVE_UPDATE_ENABLED: "1",
        TELEGRAM_LIVE_UPDATE_ENABLED: undefined,
        BRAID_TG_LIVE_UPDATE_STATE_FILE: liveStateFile,
        TELEGRAM_LIVE_UPDATE_STATE_FILE: undefined,
        BRAID_TG_NOTIFY_ENABLED: undefined,
        TELEGRAM_NOTIFY_ENABLED: undefined,
      },
      async () => {
        await telegramExtension(pi, { fetch: fetchFn });
      },
    );

    try {
      // sent[0] = boot control keyboard (poller-start seam); sent[1] = first Working….
      await waitForPollerEffect(
        "the control message + tracked indicator never appeared",
        () => sent.length >= 2,
        3000,
      );
      assert.equal(
        sent.length,
        2,
        "boot control keyboard + first tracked message pinned",
      );
      assert.equal(sent[1].text, wire(TRACKED_START_TEXT));
      await waitForTrackedRecord(liveStateFile);

      // Abort → terminate (edited to the terminal state, no summary, state cleared).
      const abortEvent = {
        type: "turn_end",
        turnIndex: 1,
        message: { role: "assistant", content: [], stopReason: "aborted" },
        toolResults: [],
      };
      for (const fn of pi.handlers.get("turn_end") ?? [])
        await fn(abortEvent, undefined);
      assert.equal(edited.length, 1);
      assert.equal(edited[0].text, wire(TRACKED_TERMINAL_TEXT));
      assert.deepEqual(
        JSON.parse(readFileSync(liveStateFile, "utf8")),
        { messageId: 0, chatId: 0, startedAt: 0 },
        "released after abort",
      );

      // Second inbound → a FRESH tracked message (8003) — the boot control
      // keyboard took 8001 and the first tracked took 8002, so the fresh one is
      // 8003; released state, no reuse.
      releaseSecondInbound = true;
      await waitFor(
        () =>
          JSON.parse(readFileSync(liveStateFile, "utf8")).messageId === 8003,
        3000,
      );
      assert.equal(
        sent.length,
        3,
        "fresh tracked message pinned for the second task (control keyboard + 2× Working…)",
      );

      // Completed turn → still finishes exactly as today (✅ Done + summary).
      const doneEvent = {
        type: "turn_end",
        turnIndex: 2,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Second task done." }],
          stopReason: "stop",
        },
        toolResults: [],
      };
      for (const fn of pi.handlers.get("turn_end") ?? [])
        await fn(doneEvent, undefined);

      assert.equal(
        edited.length,
        2,
        "abort terminal-edit + completion done-edit",
      );
      assert.equal(edited[0].text, wire(TRACKED_TERMINAL_TEXT));
      assert.equal(
        edited[1].text,
        wire(TRACKED_DONE_TEXT),
        "completion finishes as today (§5b-2 (c))",
      );
      assert.equal(
        sent.length,
        4,
        "control keyboard + Working… + Working… + final summary",
      );
      assert.equal(sent[3].text, wire("Second task done."));
      assert.deepEqual(
        JSON.parse(readFileSync(liveStateFile, "utf8")),
        { messageId: 0, chatId: 0, startedAt: 0 },
        "state file cleared after the final completion too",
      );
    } finally {
      pi.emit("session_shutdown");
      await sleep(50);
    }
  });
}
