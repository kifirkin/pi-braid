/**
 * The active-work refcount (begin/end 0→1→0) and the settle() safety-net
 * that forces an honest completion when work ends without any completion call.
 */
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

import {
  createLiveUpdateTracker,
  TRACKED_START_TEXT,
  TRACKED_DONE_TEXT,
  TRACKED_TERMINAL_TEXT,
  saveLiveState,
} from "../../dist/lib/notify/live-update.js";
import { BOT_TOKEN, OWNER_CHAT_ID, wire } from "../fixtures.mjs";
import { makeStub, tmpStateFile } from "./helpers.mjs";

export function registerActivitySettleTests({ test }) {
  // ── activity refcount + never-freeze safety-net (owner report) ──────────────
  // The "⚙️ Working…" indicator is gated on an ACTIVE-WORK counter: begin()
  // (0→1) pins the tracked message, end() (1→0) resolves it to the honest
  // terminal state, and settle() forces an honest completion at an idle/settled
  // boundary when the work ended WITHOUT any completion call — so the indicator
  // NEVER freezes at "Working…" even when the agent never calls a finalize path.

  test("activity: begin() 0→1 pins Working; a second unit reuses; end() 1→0 resolves to ✅ Done + summary (0→1→0)", async () => {
    const { dir, stateFile } = tmpStateFile("activity-cycle");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });

    assert.equal(tracker.activeCount(), 0, "idle → no active work");
    const b1 = await tracker.begin(); // unit 1 starts
    assert.equal(b1.started, true);
    assert.equal(b1.reused, false);
    assert.equal(tracker.activeCount(), 1, "0→1 increments");
    assert.equal(stub.sends.length, 1, "first begin pins the Working… message");
    assert.equal(stub.sends[0].text, wire(TRACKED_START_TEXT));

    const b2 = await tracker.begin(); // unit 2 starts while unit 1 is in flight
    assert.equal(
      tracker.activeCount(),
      2,
      "second unit keeps the counter at 2",
    );
    assert.equal(
      stub.sends.length,
      1,
      "second begin does NOT re-send — the indicator is already pinned",
    );
    assert.equal(b2.reused, true);

    const e1 = await tracker.end("done", { resultText: "unit one done" });
    assert.equal(
      e1.ended,
      false,
      "2→1 does NOT resolve — another unit is still active",
    );
    assert.equal(e1.active, 1);
    assert.equal(
      stub.edits.length,
      0,
      "indicator stays Working… while a unit remains",
    );

    const e2 = await tracker.end("done", { resultText: "the final answer" });
    assert.equal(e2.ended, true, "1→0 resolves the cycle");
    assert.equal(e2.active, 0);
    assert.equal(tracker.activeCount(), 0, "counter back to 0");
    assert.equal(stub.edits.length, 1, "resolved via a single done-edit");
    assert.equal(stub.edits[0].messageId, 1001);
    assert.equal(stub.edits[0].text, wire(TRACKED_DONE_TEXT));
    assert.equal(stub.sends.length, 2, "Working… + final summary");
    assert.equal(
      stub.sends[1].text,
      wire("the final answer"),
      "last completed unit's text becomes the summary",
    );
    assert.equal(
      await tracker.isActive(),
      false,
      "tracked state cleared after resolve",
    );
    rmSync(dir, { recursive: true, force: true });
  });

  test("activity: an in-flight unit (no end yet) keeps the indicator active — toolUse semantics", async () => {
    const { dir, stateFile } = tmpStateFile("activity-inflight");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });

    await tracker.begin();
    assert.equal(tracker.activeCount(), 1, "work in flight");
    assert.equal(await tracker.isActive(), true, "indicator active");
    assert.equal(
      stub.edits.length,
      0,
      "mid-work the indicator is still the pinned Working… (never cleared mid-tool)",
    );
    assert.equal(stub.sends.length, 1);
    rmSync(dir, { recursive: true, force: true });
  });

  test("activity: end('no-report') on 1→0 resolves to the ⏹ terminal state — no summary, state cleared (§5b-2)", async () => {
    const { dir, stateFile } = tmpStateFile("activity-noreport");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });

    await tracker.begin();
    const out = await tracker.end("no-report");

    assert.equal(out.ended, true);
    assert.equal(out.terminalEdited, true);
    assert.equal(tracker.activeCount(), 0);
    assert.equal(
      stub.edits.length,
      1,
      "exactly one edit (to the terminal state)",
    );
    assert.equal(
      stub.edits[0].text,
      wire(TRACKED_TERMINAL_TEXT),
      "terminal edit, never ✅ Done",
    );
    assert.equal(stub.sends.length, 1, "no summary on a no-report turn");
    assert.equal(
      await tracker.isActive(),
      false,
      "state cleared after terminal resolve",
    );
    rmSync(dir, { recursive: true, force: true });
  });

  test("settle: work finished WITHOUT any completion call → forced to ✅ Done — the indicator NEVER freezes (owner-report regression)", async () => {
    const { dir, stateFile } = tmpStateFile("settle-freeze");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });

    await tracker.begin(); // inbound work pinned "Working…"
    assert.equal(stub.sends.length, 1);
    assert.equal(stub.sends[0].text, wire(TRACKED_START_TEXT));

    // The agent's turn ends WITHOUT any completion path (no finish, no terminate,
    // no end) — the exact owner-reported freeze. Pre-fix: settle() does not exist
    // (or is not wired), so the indicator is stuck at Working… forever.
    assert.equal(stub.edits.length, 0, "pre-fix: still frozen at Working…");
    assert.equal(
      await tracker.isActive(),
      true,
      "pre-fix: tracked message still active/frozen",
    );

    // At the settled/idle boundary the safety-net forces the honest completion.
    const out = await tracker.settle();
    assert.equal(out.resolved, true, "settle resolved the frozen indicator");
    assert.equal(out.reason, "resolved");
    assert.equal(tracker.activeCount(), 0);
    assert.equal(stub.edits.length, 1, "forced exactly one done-edit");
    assert.equal(
      stub.edits[0].text,
      wire(TRACKED_DONE_TEXT),
      "settle forces ✅ Done, never leaves Working…",
    );
    assert.equal(
      await tracker.isActive(),
      false,
      "state cleared — a reload cannot resurrect Working…",
    );

    const again = await tracker.settle();
    assert.equal(
      again.resolved,
      false,
      "already resolved → no second forced edit",
    );
    assert.equal(again.reason, "already-resolved");
    assert.equal(stub.edits.length, 1, "no duplicate done-edit");
    rmSync(dir, { recursive: true, force: true });
  });

  test("settle: does NOT force while more inbound work may continue (mayContinue) — counter untouched", async () => {
    const { dir, stateFile } = tmpStateFile("settle-maycontinue");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });

    await tracker.begin(); // a queued inbound message starts immediately after this boundary
    const out = await tracker.settle({ mayContinue: true });
    assert.equal(
      out.resolved,
      false,
      "not forced while more inbound work is queued",
    );
    assert.equal(out.reason, "might-continue");
    assert.equal(
      tracker.activeCount(),
      1,
      "counter untouched — work still in flight",
    );
    assert.equal(await tracker.isActive(), true, "indicator still active");
    assert.equal(stub.edits.length, 0, "no forced edit while work continues");
    assert.equal(stub.sends.length, 1, "Working… still pinned");

    // Once that work REALLY completes → normal 1→0 resolution.
    await tracker.end("done", { resultText: "real completion" });
    assert.equal(stub.edits.length, 1);
    assert.equal(stub.edits[0].text, wire(TRACKED_DONE_TEXT));
    rmSync(dir, { recursive: true, force: true });
  });

  test("settle: preserves the ⏹ terminal outcome on the safety-net path (honest, never a fake ✅)", async () => {
    const { dir, stateFile } = tmpStateFile("settle-noreport");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });

    await tracker.begin();
    await tracker.begin(); // two units; one ends as no-report, the other never reports
    await tracker.end("no-report"); // 2→1 — does NOT resolve yet
    assert.equal(tracker.activeCount(), 1, "still one unit in flight");

    const out = await tracker.settle(); // agent settles idle — force the honest state
    assert.equal(out.resolved, true, "forced on the safety-net path");
    assert.equal(out.terminalEdited, true);
    assert.equal(stub.edits.length, 1);
    assert.equal(
      stub.edits[0].text,
      wire(TRACKED_TERMINAL_TEXT),
      "terminal outcome preserved — never fake ✅ Done",
    );
    assert.equal(stub.sends.length, 1, "no summary on the terminal path");
    assert.equal(
      await tracker.isActive(),
      false,
      "state cleared after terminal resolve",
    );
    rmSync(dir, { recursive: true, force: true });
  });

  test("settle: resurrected stale pinned message (no active work this session) → forced ⏹ terminal, never a frozen Working…", async () => {
    const { dir, stateFile } = tmpStateFile("settle-resurrected");
    const stub = makeStub();
    // Simulate a crash-left pending state file (prior run's Working… never cleared).
    await saveLiveState(stateFile, {
      messageId: 42,
      chatId: OWNER_CHAT_ID,
      startedAt: 1,
    });
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });

    assert.equal(
      await tracker.isActive(),
      true,
      "stale Working… resumed from disk",
    );
    const out = await tracker.settle();
    assert.equal(
      out.resolved,
      true,
      "resurrected stale indicator is resolved — never freezes",
    );
    assert.equal(out.terminalEdited, true);
    assert.equal(stub.edits.length, 1);
    assert.equal(
      stub.edits[0].text,
      wire(TRACKED_TERMINAL_TEXT),
      "turn ended without a report → ⏹, not a fake ✅",
    );
    assert.equal(
      await tracker.isActive(),
      false,
      "state cleared — no resurrectable Working…",
    );
    rmSync(dir, { recursive: true, force: true });
  });
}
