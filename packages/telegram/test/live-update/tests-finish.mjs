/**
 * finish()/end(done): the done-edit, the separate summary message (crafted
 * markdown, HTML and raw-fallback bodies, long-summary splitting,
 * suppressSummary and the agent-delivered flag), and the state clear.
 */
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";

import {
  createLiveUpdateTracker,
  TRACKED_DONE_TEXT,
  TRACKED_DONE_TEXT_REPORT_SENT,
} from "../../dist/lib/notify/live-update.js";
import {
  markAgentDeliveredMessage,
  clearAgentDeliveredMessage,
} from "../../dist/lib/notify/agent-delivery.js";
import { BOT_TOKEN, OWNER_CHAT_ID, wire } from "../fixtures.mjs";
import { makeStub, tmpStateFile } from "./helpers.mjs";

export function registerFinishTests({ test }) {
  // ── finish ──────────────────────────────────────────────────────────────────

  test("finish: edits tracked → Done, then sends a SEPARATE crafted markdown summary, clears state", async () => {
    const { dir, stateFile } = tmpStateFile("finish");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });

    await tracker.start();
    const craftRich = async () => ({
      text: "**Report ready**\n\n- Point one\n- Point two",
      crafted: true,
    });
    const out = await tracker.finish({
      resultText: "the raw long answer",
      craftRich,
    });

    assert.equal(out.completed, true);
    assert.equal(out.doneEdited, true);
    assert.equal(out.summarySent, true);
    assert.equal(out.summaryChunks, 1);

    // done-edit is FIRST (on the tracked message), then a NEW send (summary).
    assert.equal(stub.edits[0].messageId, 1001);
    assert.equal(stub.edits[0].text, wire(TRACKED_DONE_TEXT));
    assert.equal(
      stub.sends.length,
      2,
      "Working… + final summary = 2 messages total",
    );
    assert.equal(stub.sends[1].chatId, OWNER_CHAT_ID);
    assert.equal(
      stub.sends[1].text,
      wire("<b>Report ready</b>\n\n- Point one\n- Point two"),
    );
    assert.equal(
      stub.sends[1].options.parseMode,
      "HTML",
      "MarkdownV2 crafted body converts instead of shipping literal **",
    );

    assert.equal(
      await tracker.isActive(),
      false,
      "tracked state cleared after finish",
    );
    const persisted = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(persisted.messageId, 0, "state file cleared after finish");
    rmSync(dir, { recursive: true, force: true });
  });

  test("finish: suppressSummary skips the separate summary, done-edit points above (owner double-message fix)", async () => {
    const { dir, stateFile } = tmpStateFile("suppress");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });

    await tracker.start();
    const craftRich = async () => ({
      text: "**Report ready**\n\n- Point one",
      crafted: true,
    });
    const out = await tracker.finish({
      resultText: "the raw long answer",
      craftRich,
      suppressSummary: true,
    });

    assert.equal(out.completed, true);
    assert.equal(out.doneEdited, true);
    assert.equal(
      out.summarySent,
      false,
      "agent already reported — no duplicate summary",
    );
    assert.equal(out.summaryChunks, 0);

    // Only the tracked done-edit happens; NO second message goes out.
    assert.equal(stub.edits[0].messageId, 1001);
    assert.equal(stub.edits[0].text, wire(TRACKED_DONE_TEXT_REPORT_SENT));
    assert.equal(
      stub.sends.length,
      1,
      "Working… only — the report above IS the deliverable",
    );

    assert.equal(
      await tracker.isActive(),
      false,
      "tracked state cleared after finish",
    );
    const persisted = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(persisted.messageId, 0, "state file cleared after finish");
    rmSync(dir, { recursive: true, force: true });
  });

  test("end(done): the agent-delivered flag suppresses the auto summary through the resolver", async () => {
    const { dir, stateFile } = tmpStateFile("suppress-end");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });

    await tracker.begin();
    markAgentDeliveredMessage(); // telegram_send succeeded earlier in the turn
    const out = await tracker.end("done", { resultText: "the report" });

    assert.equal(out.ended, true);
    assert.equal(out.doneEdited, true);
    assert.equal(
      out.summarySent,
      false,
      "flag read by the resolver — summary suppressed",
    );
    assert.equal(stub.edits[0].text, wire(TRACKED_DONE_TEXT_REPORT_SENT));
    assert.equal(stub.sends.length, 1, "no summary message sent");

    clearAgentDeliveredMessage();
    rmSync(dir, { recursive: true, force: true });
  });

  test("end(done): resolver clears the flag — a later finish on the same turn does not suppress", async () => {
    const { dir, stateFile } = tmpStateFile("suppress-clear");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });

    await tracker.begin();
    markAgentDeliveredMessage();
    const out = await tracker.end("done", { resultText: "the report" });
    assert.equal(out.summarySent, false);
    // Next resolution on a fresh unit (flag was read+cleared): a NEW turn that
    // did NOT send a report gets its auto summary back.
    await tracker.begin();
    const out2 = await tracker.end("done", {
      resultText: "turn without a report",
    });
    assert.equal(
      out2.summarySent,
      true,
      "flag cleared — auto summary restored",
    );
    assert.equal(stub.edits[1].text, wire(TRACKED_DONE_TEXT));

    clearAgentDeliveredMessage();
    rmSync(dir, { recursive: true, force: true });
  });

  test("finish: drops parse_mode when crafted markdown is unbalanced (plain-text fallback)", async () => {
    const { dir, stateFile } = tmpStateFile("unbalanced");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });

    await tracker.start();
    const craftRich = async () => ({
      text: "**unclosed bold * and _orphan italic",
      crafted: true,
    });
    const out = await tracker.finish({ resultText: "raw", craftRich });

    assert.equal(out.summarySent, true);
    assert.equal(
      stub.sends[1].text,
      wire("**unclosed bold * and _orphan italic"),
    );
    assert.equal(
      stub.sends[1].options.parseMode,
      undefined,
      "unbalanced markdown delivered plain",
    );
    rmSync(dir, { recursive: true, force: true });
  });

  test("finish: crafted HTML summary body ships as HTML, never leaks raw tags under Markdown (Task C)", async () => {
    const { dir, stateFile } = tmpStateFile("htmlsum");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });

    await tracker.start();
    // Pre-fix this body was "balanced" to isBalancedMarkdown → shipped Markdown
    // → the raw <b> tags leaked to the owner. Now HTML mode is chosen.
    const craftRich = async () => ({
      text: "<b>Report ready</b>\n\nDetail here.",
      crafted: true,
    });
    const out = await tracker.finish({ resultText: "raw", craftRich });

    assert.equal(out.summarySent, true);
    assert.equal(
      stub.sends[1].options.parseMode,
      "HTML",
      "HTML body must not ship under Markdown",
    );
    assert.equal(
      stub.sends[1].text,
      wire("<b>Report ready</b>\n\nDetail here."),
    );
    rmSync(dir, { recursive: true, force: true });
  });

  test("finish: crafted mixed body (HTML + stray Markdown) ships as HTML with markers converted", async () => {
    const { dir, stateFile } = tmpStateFile("mixedsum");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });

    await tracker.start();
    const craftRich = async () => ({
      text: "**Lead** <i>then</i> detail",
      crafted: true,
    });
    const out = await tracker.finish({ resultText: "raw", craftRich });

    assert.equal(out.summarySent, true);
    assert.equal(stub.sends[1].options.parseMode, "HTML");
    assert.ok(
      !stub.sends[1].text.includes("**"),
      "markdown marker converted on an HTML wire",
    );
    assert.equal(stub.sends[1].text, wire("<b>Lead</b> <i>then</i> detail"));
    rmSync(dir, { recursive: true, force: true });
  });

  test("finish: falls back to the raw result text when no craft hook is supplied", async () => {
    const { dir, stateFile } = tmpStateFile("raw");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });

    await tracker.start();
    const out = await tracker.finish({
      resultText: "the final answer, split-to-fit if long",
    });
    assert.equal(out.completed, true);
    assert.equal(out.summarySent, true);
    assert.equal(
      stub.sends[1].text,
      wire("the final answer, split-to-fit if long"),
    );
    assert.equal(stub.sends[1].options.parseMode, undefined);
    rmSync(dir, { recursive: true, force: true });
  });

  test("finish: splits a long final summary across multiple messages yet still clears state", async () => {
    const { dir, stateFile } = tmpStateFile("long");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });

    await tracker.start();
    const longResult = Array.from(
      { length: 300 },
      (_, i) => `section ${i} ` + "y".repeat(40),
    ).join("\n\n");
    const out = await tracker.finish({ resultText: longResult });
    assert.equal(out.completed, true);
    assert.equal(out.summarySent, true);
    assert.ok((out.summaryChunks ?? 1) > 1, "long summary split to fit");
    assert.equal(
      stub.sends.length,
      1 + out.summaryChunks,
      "1 tracked + N summary messages",
    );
    assert.equal(await tracker.isActive(), false);
    rmSync(dir, { recursive: true, force: true });
  });

  test("finish: completed even with no tracked message — the final summary still goes out", async () => {
    const { dir, stateFile } = tmpStateFile("notracked");
    const stub = makeStub();
    const tracker = createLiveUpdateTracker({
      client: stub.client,
      token: BOT_TOKEN,
      chatId: OWNER_CHAT_ID,
      stateFile,
    });
    const out = await tracker.finish({
      resultText: "report without a tracked message",
    });
    assert.equal(out.doneEdited, false);
    assert.equal(out.summarySent, true);
    assert.equal(stub.sends[0].text, wire("report without a tracked message"));
    rmSync(dir, { recursive: true, force: true });
  });
}
