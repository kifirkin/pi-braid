/**
 * terminate() clearing stale persisted state when the terminal edit fails, and
 * the single identity line carried across pin, edits and a reload.
 */
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";

import {
  createLiveUpdateTracker,
  saveLiveState,
} from "../../dist/lib/notify/live-update.js";
import {
  currentIdentityLine,
  isIdentityLine,
} from "../../dist/lib/identity.js";
import { BOT_TOKEN, OWNER_CHAT_ID } from "../fixtures.mjs";
import { makeStub, tmpStateFile } from "./helpers.mjs";

export function registerTerminateIdentityTests({ test }) {
  test("terminate: still clears the persisted state when the terminal edit fails (best-effort, non-throwing)", async () => {
    const { dir, stateFile } = tmpStateFile("terminate-editfail");
    const client = {
      sendMessage: async () => ({ ok: false }),
      editMessageText: async () => ({
        ok: false,
        error: "message is not modified",
      }),
    };
    // Simulate a crash-left stale state file: a reload must never resurrect it.
    await saveLiveState(stateFile, {
      messageId: 42,
      chatId: OWNER_CHAT_ID,
      startedAt: 1,
    });
    const tracker = createLiveUpdateTracker({
      client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });

    const out = await tracker.terminate();

    assert.equal(out.terminated, true);
    assert.equal(
      out.terminalEdited,
      false,
      "edit failed — terminate still resolves (non-throwing)",
    );
    assert.equal(
      await tracker.isActive(),
      false,
      "stale state never resurrects a Working… message",
    );
    const persisted = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(
      persisted.messageId,
      0,
      "stale persisted state always cleared after terminate",
    );
    rmSync(dir, { recursive: true, force: true });
  });

  test("the tracked message carries ONE identity line across pin, edits and a reload", async () => {
    const { dir, stateFile } = tmpStateFile("identity-onepin");
    const first = makeStub();
    const tracker = createLiveUpdateTracker({
      client: first.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
      now: () => 1_000_000,
    });

    await tracker.start();
    await tracker.update("step 1");
    await tracker.update("step 2");

    // A reload in the same process reuses the pinned message: the label is read
    // back from the record, not re-decided, so the message never gains a second.
    // A restarted process is a NEW holder on the same chat: it reuses the pinned
    // message (no second ack) and re-pins the counted line once.
    const second = makeStub();
    const reloaded = createLiveUpdateTracker({
      client: second.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
      holderId: "seat-after-restart",
      now: () => 1_100_000,
    });
    const reused = await reloaded.start();
    assert.equal(reused.reused, true);
    assert.equal(second.sends.length, 0, "no second ack message");

    const bodies = [
      ...first.sends.map((call) => call.text),
      ...first.edits.map((call) => call.text),
      ...second.edits.map((call) => call.text),
    ];
    assert.ok(bodies.length >= 4, "the fixture exercised pin + edits + reuse");
    for (const body of bodies) {
      const labels = body.split("\n").filter((line) => isIdentityLine(line));
      assert.equal(
        labels.length,
        1,
        `exactly one label in ${JSON.stringify(body)}`,
      );
      assert.equal(
        labels[0],
        currentIdentityLine(),
        "and it is this process's",
      );
    }

    const persisted = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(
      persisted.identity,
      currentIdentityLine(),
      "the record pins the label with the message",
    );
    rmSync(dir, { recursive: true, force: true });
  });
}
