/**
 * Poller core: classifyUpdate verdicts, allow-list matching, pollOnce
 * accept/filter/bootstrap paths, confirm-on-read requeue, getUpdates error
 * handling, offset persistence across restarts, and the start/stop lifecycle.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";

import {
  classifyUpdate,
  createInboundPoller,
} from "../../dist/lib/inbound-poller.js";

import {
  BOT_TOKEN,
  FOREIGN_ID,
  jsonResponse,
  makeFakeFetch,
  makeUpdate,
  makeUpdatesServer,
} from "../fixtures.mjs";
import { getStateFile, makePoller, readState } from "./helpers.mjs";

export function registerPollCoreTests({ test }) {
  test("classifyUpdate: pure verdicts for owner / foreign / bootstrap / policy filters", () => {
    const owner = makeUpdate(1);
    const foreign = makeUpdate(2, {
      from: { id: FOREIGN_ID, is_bot: false },
      chat: { id: 9, type: "private" },
    });
    const group = makeUpdate(3, { chat: { id: 9, type: "group" } });
    const edited = { update_id: 4, edited_message: {} };
    const noText = makeUpdate(5, { text: "   " });

    assert.equal(classifyUpdate(owner, [111222333], false), "owner");
    assert.equal(classifyUpdate(foreign, [111222333], false), "foreign");
    assert.equal(classifyUpdate(owner, [], true), "bootstrap");
    assert.equal(classifyUpdate(group, [111222333], false), "non_private");
    assert.equal(classifyUpdate(edited, [111222333], false), "non_message");
    assert.equal(classifyUpdate(noText, [111222333], false), "non_text");
  });

  test("isAllowed matches numeric id, @username, and bare username forms", async () => {
    const { isAllowed } = await import("../../dist/lib/inbound-poller.js");
    const from = { id: 123, username: "kifir" };
    assert.equal(isAllowed(from, [123]), true);
    assert.equal(isAllowed(from, ["@kifir"]), true);
    assert.equal(isAllowed(from, ["kifir"]), true);
    assert.equal(isAllowed(from, ["@someone_else", 999]), false);
  });

  test("pollOnce: accepts owner text, injects it, advances and persists offset", async () => {
    const updates = [makeUpdate(1), makeUpdate(2), makeUpdate(3)];
    const fetchFn = makeFakeFetch(makeUpdatesServer(updates));
    const h = makePoller({ fetchFn, allowedUsers: [111222333] });

    const r = await h.poller.pollOnce();

    assert.equal(r.ok, true);
    assert.equal(r.fetched, 3);
    assert.equal(r.accepted, 3);
    assert.equal(r.rejected, 0);
    assert.equal(h.injected.length, 3);
    assert.equal(h.injected[0].text, "hello from owner");
    assert.equal(h.injected[0].fromId, 111222333);
    assert.equal(r.offset, 4); // confirm-on-read: max update_id + 1
    assert.equal(existsSync(getStateFile()), true);
    assert.equal(readState().offset, 4);

    // Second poll with the same server returns nothing -> offset unchanged.
    const r2 = await h.poller.pollOnce();
    assert.equal(r2.fetched, 0);
    assert.equal(r2.offset, 4);
  });

  test("pollOnce: foreign senders are ignored but dropped (offset still advances)", async () => {
    const updates = [
      makeUpdate(1),
      makeUpdate(2, { from: { id: FOREIGN_ID, is_bot: false } }),
    ];
    const fetchFn = makeFakeFetch(makeUpdatesServer(updates));
    const h = makePoller({ fetchFn, allowedUsers: [111222333] });

    const r = await h.poller.pollOnce();

    assert.equal(r.accepted, 1);
    assert.equal(r.rejected, 1);
    assert.equal(h.injected.length, 1);
    assert.equal(h.injected[0].fromId, 111222333);
    assert.equal(r.offset, 3); // foreign update confirmed (dropped)
  });

  test("pollOnce: filters group/non-text/non-message updates without injection", async () => {
    const updates = [
      makeUpdate(1, { chat: { id: 9, type: "group" } }),
      makeUpdate(2, { text: "" }),
      { update_id: 3, edited_message: { message_id: 9 } },
      makeUpdate(4), // valid owner text
    ];
    const fetchFn = makeFakeFetch(makeUpdatesServer(updates));
    const h = makePoller({ fetchFn, allowedUsers: [111222333] });

    const r = await h.poller.pollOnce();

    assert.equal(r.accepted, 1);
    assert.equal(r.rejected, 3);
    assert.equal(h.injected.length, 1);
    assert.equal(r.offset, 5);
  });

  test("pollOnce: first-message bootstrap auto-allows the first private text sender", async () => {
    const updates = [
      makeUpdate(1, {
        from: { id: 777, is_bot: false },
        chat: { id: 11, type: "private" },
      }),
      makeUpdate(2, {
        from: { id: FOREIGN_ID, is_bot: false },
        chat: { id: 22, type: "private" },
      }),
    ];
    const fetchFn = makeFakeFetch(makeUpdatesServer(updates));
    const h = makePoller({ fetchFn, allowedUsers: [], bootstrap: true });

    const r = await h.poller.pollOnce();

    assert.deepEqual(r.bootstrapped, [777]);
    assert.equal(r.accepted, 1); // 777 allowed + injected
    assert.equal(r.rejected, 1); // 444555666 now foreign (allow-list no longer empty)
    assert.equal(h.injected.length, 1);
    assert.equal(h.injected[0].fromId, 777);
  });

  test("pollOnce: bootstrap=false with empty allow-list rejects everyone", async () => {
    const updates = [makeUpdate(1), makeUpdate(2)];
    const fetchFn = makeFakeFetch(makeUpdatesServer(updates));
    const h = makePoller({ fetchFn, allowedUsers: [], bootstrap: false });

    const r = await h.poller.pollOnce();
    assert.equal(r.accepted, 0);
    assert.equal(r.rejected, 2);
    assert.equal(h.injected.length, 0);
  });

  test("confirm-on-read: failed injection is requeued locally and retried next cycle", async () => {
    const updates = [makeUpdate(1, { text: "must not be lost" })];
    const fetchFn = makeFakeFetch(makeUpdatesServer(updates));
    const h = makePoller({ fetchFn, allowedUsers: [111222333] });
    h.setFailures({ updateId: 1, times: 1 }); // first injection fails once

    const r1 = await h.poller.pollOnce();
    assert.equal(r1.accepted, 0);
    assert.equal(r1.requeued, 1);
    assert.equal(r1.offset, 2); // Telegram offset still advanced (monotonic)

    // Offset advanced -> Telegram returns nothing, but the local retry buffer
    // delivers the failed message on the next cycle.
    const r2 = await h.poller.pollOnce();
    assert.equal(r2.fetched, 0);
    assert.equal(r2.retried, 1);
    assert.equal(h.injected.length, 1);
    assert.equal(h.injected[0].text, "must not be lost");
  });

  test("pollOnce: getUpdates API error returns ok:false and does not crash", async () => {
    const fetchFn = makeFakeFetch(async () =>
      jsonResponse({ ok: false, description: "Conflict: terminated" }, 409),
    );
    let errors = 0;
    const poller = createInboundPoller({
      token: BOT_TOKEN,
      allowedUsers: [111222333],
      stateFile: getStateFile(),
      fetchFn,
      onOwnerMessage: async () => {},
      onError: () => {
        errors++;
      },
    });

    const r = await poller.pollOnce();
    assert.equal(r.ok, false);
    assert.ok(r.error);
    assert.equal(errors, 1);
  });

  test("offset survives restarts: a new poller resumes from the persisted offset", async () => {
    // First poller consumes updates 1..2 and persists offset=3.
    const updates = [makeUpdate(1), makeUpdate(2)];
    const server = makeUpdatesServer(updates);
    const h1 = makePoller({
      fetchFn: makeFakeFetch(server),
      allowedUsers: [111222333],
    });
    await h1.poller.pollOnce();
    assert.equal(readState().offset, 3);

    // New poller (simulated restart) points at the same state file. The fake
    // server still holds the same updates, but the restarted poller must start
    // at offset 3 and therefore skip them.
    const h2 = makePoller({
      fetchFn: makeFakeFetch(server),
      allowedUsers: [111222333],
    });
    await h2.poller.waitReady();
    assert.equal(h2.poller.getState().offset, 3);
    const r = await h2.poller.pollOnce();
    assert.equal(r.fetched, 0);
    assert.equal(r.offset, 3);
    assert.equal(h2.injected.length, 0);
  });

  test("start/stop lifecycle toggles isRunning without overlap", async () => {
    const fetchFn = makeFakeFetch(makeUpdatesServer([]));
    const h = makePoller({
      fetchFn,
      allowedUsers: [111222333],
      bootstrap: false,
    });
    assert.equal(h.poller.isRunning(), false);
    h.poller.start();
    assert.equal(h.poller.isRunning(), true);
    h.poller.stop();
    assert.equal(h.poller.isRunning(), false);
    h.poller.stop(); // idempotent
    assert.equal(h.poller.isRunning(), false);
  });
}
