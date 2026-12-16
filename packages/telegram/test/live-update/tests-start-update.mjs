/**
 * start() and update() on the tracked Working… message: the immediate send
 * and persisted message_id/chat_id, the non-editable and failure paths, and
 * the in-place idempotent, rate-limited edit.
 */
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";

import {
  createLiveUpdateTracker,
  TRACKED_START_TEXT,
} from "../../dist/lib/notify/live-update.js";
import { BOT_TOKEN, OWNER_CHAT_ID, wire } from "../fixtures.mjs";
import { makeStub, tmpStateFile } from "./helpers.mjs";

export function registerStartUpdateTests({ test }) {
  // ── start ───────────────────────────────────────────────────────────────────

  test("start: sends the immediate Working… message and persists message_id + chat_id", async () => {
    const { dir, stateFile } = tmpStateFile("start");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });

    const out = await tracker.start();
    assert.equal(out.started, true);
    assert.equal(out.reused, false);
    assert.equal(out.messageId, 1001);

    assert.equal(stub.sends.length, 1);
    assert.equal(stub.sends[0].chatId, OWNER_CHAT_ID);
    assert.equal(stub.sends[0].text, wire(TRACKED_START_TEXT));
    assert.equal(stub.edits.length, 0, "fresh start sends, never edits");

    const persisted = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(persisted.messageId, 1001);
    assert.equal(persisted.chatId, OWNER_CHAT_ID);
    assert.ok(await tracker.isActive());
    rmSync(dir, { recursive: true, force: true });
  });

  test("start: sends without a message_id → not editable, so no tracked state is kept", async () => {
    const { dir, stateFile } = tmpStateFile("noid");
    const client = {
      sendMessage: async () => ({ ok: true, messageId: undefined }),
      editMessageText: async () => ({ ok: false }),
    };
    const tracker = createLiveUpdateTracker({
      client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });
    const out = await tracker.start();
    assert.equal(out.started, true);
    assert.equal(out.messageId, undefined);
    assert.equal(
      await tracker.isActive(),
      false,
      "no editable message_id → nothing to edit later",
    );
    rmSync(dir, { recursive: true, force: true });
  });

  test("start: send failure → { started:false, reason:'send-failed' }, nothing persisted", async () => {
    const { dir, stateFile } = tmpStateFile("fail");
    const client = {
      sendMessage: async () => ({ ok: false, error: "401 unauthorized" }),
      editMessageText: async () => ({ ok: false }),
    };
    const tracker = createLiveUpdateTracker({
      client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });
    const out = await tracker.start();
    assert.equal(out.started, false);
    assert.equal(out.reason, "send-failed");
    assert.equal(await tracker.isActive(), false);
    rmSync(dir, { recursive: true, force: true });
  });

  test("start: no resolved owner chat → { started:false, reason:'no-chat' } (resolver path)", async () => {
    const { dir, stateFile } = tmpStateFile("nochat");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: () => 0,
      stateFile,
    });
    const out = await tracker.start();
    assert.equal(out.started, false);
    assert.equal(out.reason, "no-chat");
    assert.equal(stub.sends.length, 0, "no send without a chat id");
    rmSync(dir, { recursive: true, force: true });
  });

  // ── update ──────────────────────────────────────────────────────────────────

  test("update: edits the tracked message in place — no new-message spam", async () => {
    const { dir, stateFile } = tmpStateFile("update");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });

    await tracker.start();
    const u1 = await tracker.update("step 1: grepping logs");
    const u2 = await tracker.update("step 2: running tests");

    assert.equal(u1.updated, true);
    assert.equal(u2.updated, true);
    assert.equal(
      stub.sends.length,
      1,
      "exactly one message ever sent (the tracked one)",
    );
    assert.equal(stub.edits.length, 2);
    assert.equal(stub.edits[0].messageId, 1001);
    assert.equal(stub.edits[1].messageId, 1001);
    assert.equal(stub.edits[0].text, wire("step 1: grepping logs"));
    assert.equal(stub.edits[1].text, wire("step 2: running tests"));
    rmSync(dir, { recursive: true, force: true });
  });

  test("update: idempotent — no-op when no tracked message exists", async () => {
    const { dir, stateFile } = tmpStateFile("idem");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });
    const out = await tracker.update("nothing tracked");
    assert.equal(out.updated, false);
    assert.equal(out.reason, "no-tracked-message");
    assert.equal(stub.edits.length, 0);
    rmSync(dir, { recursive: true, force: true });
  });

  test("update: rate-limited beyond max-per-window (edits skipped, no API call)", async () => {
    const { dir, stateFile } = tmpStateFile("rate");
    const stub = makeStub();
    let clock = 0;
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
      now: () => clock,
      maxPerWindow: 2,
      windowMs: 60_000,
    });

    await tracker.start(); // consumes slot 1
    const u1 = await tracker.update("a"); // consumes slot 2
    const u2 = await tracker.update("b"); // window saturated
    assert.equal(u1.updated, true);
    assert.equal(u2.updated, false);
    assert.equal(u2.reason, "rate-limited");
    assert.equal(
      stub.edits.length,
      1,
      "only the admitted update reached the API",
    );
    rmSync(dir, { recursive: true, force: true });
  });
}
