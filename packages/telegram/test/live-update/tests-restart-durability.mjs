/**
 * Restart/persistence (resuming a persisted tracked message, cleared state),
 * state-file durability under concurrent saves and clears, and terminate().
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { setImmediate as yieldToLoop } from "node:timers/promises";

import {
  createLiveUpdateTracker,
  trackedStartText,
  TRACKED_TERMINAL_TEXT,
  saveLiveState,
  clearLiveState,
} from "../../dist/lib/notify/live-update.js";
import { BOT_TOKEN, OWNER_CHAT_ID, wire } from "../fixtures.mjs";
import { makeStub, tmpStateFile } from "./helpers.mjs";

export function registerRestartDurabilityTests({ test }) {
  // ── restart / persistence ───────────────────────────────────────────────────

  test("restart: a persisted tracked message is resumed (reused edit, no duplicate send)", async () => {
    const { dir, stateFile } = tmpStateFile("restart");
    const stubA = makeStub();
    const trackerA = createLiveUpdateTracker({
      client: stubA.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });
    await trackerA.start(); // messageId 1001, persisted

    // "new process" — fresh tracker + fresh stub over the SAME state file.
    const stubB = makeStub();
    const trackerB = createLiveUpdateTracker({
      client: stubB.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });
    const out = await trackerB.start();

    assert.equal(out.started, true);
    assert.equal(out.reused, true);
    assert.equal(out.messageId, 1001);
    assert.equal(
      stubB.sends.length,
      0,
      "resume must NOT re-send the tracked message",
    );
    // The persisted line is already what the message shows, so the resume does
    // not spend an edit on it: the API call the old path made was a no-op.
    assert.equal(
      stubB.edits.length,
      0,
      "resume does not edit a line that is already correct",
    );
    // …but the resume DOES share the chat's tracked message: a second seat
    // joining makes the count visible, and that IS an edit.
    const stubC = makeStub();
    const trackerC = createLiveUpdateTracker({
      client: stubC.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
      holderId: "seat-b",
    });
    const joined = await trackerC.start();
    assert.equal(joined.reused, true, "second seat reuses the chat's message");
    assert.equal(joined.messageId, 1001);
    assert.equal(stubC.sends.length, 0, "no second ack message");
    assert.equal(stubC.edits.length, 1, "the count is the one edit");
    assert.equal(stubC.edits[0].text, wire(trackedStartText(2)));
    rmSync(dir, { recursive: true, force: true });
  });

  test("restart: state file with messageId 0 (cleared) is treated as no tracked message", async () => {
    const { dir, stateFile } = tmpStateFile("cleared");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });
    const out = await tracker.start();
    assert.equal(out.started, true);
    assert.equal(out.reused, false, "washed-out state → fresh tracked message");
    assert.equal(stub.sends.length, 1);
    assert.ok(existsSync(stateFile));
    rmSync(dir, { recursive: true, force: true });
  });

  // ── durability: the state file is never observed torn ─────────────────────

  test("concurrent saves and clears: a parsing reader never observes a torn state", async () => {
    const { dir, stateFile } = tmpStateFile("race");
    const cleared = JSON.stringify({ messageId: 0, chatId: 0, startedAt: 0 });
    const snapshots = Array.from({ length: 60 }, (_, i) => ({
      messageId: 8000 + i,
      chatId: OWNER_CHAT_ID,
      startedAt: 1_700_000_000_000 + i,
    }));
    const whole = new Set([
      cleared,
      ...snapshots.map((snapshot) => JSON.stringify(snapshot)),
    ]);

    // The reader is the suite's own instrument (readFileSync + JSON.parse) run
    // in a loop while writers are in flight. A truncate-then-write lets it
    // observe a state that was never written: an empty file inside the truncate
    // window, or one document followed by the tail of another.
    const torn = [];
    let stop = false;
    const reader = (async () => {
      // Every sample yields once, even a sample that FAILED to parse: a
      // parse-failure branch that loops without yielding starves the writers it
      // is racing (their truncate/write pair never completes), which wedges the
      // file in the very state the reader is waiting to escape.
      for (let reads = 0; !stop && reads < 20_000 && torn.length < 5; reads++) {
        let raw;
        try {
          raw = readFileSync(stateFile, "utf8");
        } catch (error) {
          if (error?.code !== "ENOENT") throw error; // first save may not have landed yet
        }
        if (raw !== undefined) {
          try {
            const parsed = JSON.parse(raw);
            const doc = JSON.stringify({
              messageId: parsed.messageId,
              chatId: parsed.chatId,
              startedAt: parsed.startedAt,
            });
            if (!whole.has(doc)) torn.push(`never-written state: ${doc}`);
          } catch (error) {
            torn.push(`unparsable (${String(error)}): ${JSON.stringify(raw)}`);
          }
        }
        await yieldToLoop();
      }
    })();

    try {
      for (const snapshot of snapshots) {
        // Three writers on one file: a clear racing a save is the shape of an
        // abort racing the next turn's start.
        await Promise.all([
          saveLiveState(stateFile, snapshot),
          clearLiveState(stateFile),
          saveLiveState(stateFile, snapshot),
        ]);
        await yieldToLoop(); // the reader gets a turn inside every round
      }
    } finally {
      stop = true;
      await reader;
    }

    assert.deepEqual(
      torn.slice(0, 3),
      [],
      `torn state observed ${torn.length} time(s) across ${snapshots.length} rounds`,
    );
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.endsWith(".tmp")),
      [],
      "every temp file is renamed, none is left behind",
    );
    const final = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.ok(
      whole.has(JSON.stringify(final)),
      "the surviving state is one whole written snapshot",
    );
    rmSync(dir, { recursive: true, force: true });
  });

  // ── terminate (§5b-2: abort/error turns release the indicator) ──────────────

  test("terminate: edits tracked → '⏹️ Turn ended without a report', clears state (state file washed out)", async () => {
    const { dir, stateFile } = tmpStateFile("terminate");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });

    await tracker.start();
    const out = await tracker.terminate();

    assert.equal(out.terminated, true);
    assert.equal(out.terminalEdited, true);
    assert.equal(
      stub.edits.length,
      1,
      "exactly one edit (to the terminal state)",
    );
    assert.equal(stub.edits[0].messageId, 1001);
    assert.equal(stub.edits[0].text, wire(TRACKED_TERMINAL_TEXT));
    assert.equal(
      stub.sends.length,
      1,
      "no summary on a no-report turn — only the tracked Working… send",
    );

    assert.equal(
      await tracker.isActive(),
      false,
      "indicator released after terminate",
    );
    const persisted = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(persisted.messageId, 0, "state file cleared after terminate");
    rmSync(dir, { recursive: true, force: true });
  });
}
