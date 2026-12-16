/**
 * Callback_query routing: allow-listed taps to onCallbackQuery, foreign-tap
 * drops, no-handler drops, and kind-aware requeue/retry of a failed tap.
 */
import assert from "node:assert/strict";

import { createInboundPoller } from "../../dist/lib/inbound-poller.js";
import {
  BOT_TOKEN,
  FOREIGN_ID,
  makeCallbackUpdate,
  makeFakeFetch,
  makeUpdate,
  makeUpdatesServer,
} from "../fixtures.mjs";
import { getStateFile, makePoller } from "./helpers.mjs";

export function registerCallbackRouteTests({ test }) {
  // ── Callback_query routing ──────────────────────────────────────────────────

  test("pollOnce: allow-listed callback_query routes to onCallbackQuery (never onOwnerMessage)", async () => {
    const updates = [
      makeUpdate(1, { text: "normal message" }),
      makeCallbackUpdate(2, "pause"),
    ];
    const fetchFn = makeFakeFetch(makeUpdatesServer(updates));
    const injected = [];
    const callbacks = [];
    const poller = createInboundPoller({
      token: BOT_TOKEN,
      allowedUsers: [111222333],
      stateFile: getStateFile(),
      fetchFn,
      onOwnerMessage: async (msg) => injected.push(msg),
      onCallbackQuery: async (update) => callbacks.push(update.callback_query),
      onError: () => {},
    });

    const r = await poller.pollOnce();

    assert.equal(r.ok, true);
    assert.equal(r.accepted, 1);
    assert.equal(r.callbacks, 1);
    assert.equal(r.callbackRejected, 0);
    assert.equal(r.rejected, 0);
    assert.equal(injected.length, 1, "message went to onOwnerMessage");
    assert.equal(callbacks.length, 1, "tap went to onCallbackQuery");
    assert.equal(callbacks[0].id, "cq-2");
    assert.equal(callbacks[0].data, "pause");
    assert.equal(r.offset, 3); // both updates confirmed
  });

  test("pollOnce: foreign callback_query is dropped, never reaches the handler", async () => {
    const updates = [
      makeCallbackUpdate(1, "pause", { fromId: FOREIGN_ID }),
      makeCallbackUpdate(2, "status"),
    ];
    const fetchFn = makeFakeFetch(makeUpdatesServer(updates));
    const callbacks = [];
    const poller = createInboundPoller({
      token: BOT_TOKEN,
      allowedUsers: [111222333],
      stateFile: getStateFile(),
      fetchFn,
      onOwnerMessage: async () => {},
      onCallbackQuery: async (update) => callbacks.push(update.callback_query),
      onError: () => {},
    });

    const r = await poller.pollOnce();

    assert.equal(r.callbacks, 1, "only the owner's tap handled");
    assert.equal(r.callbackRejected, 1, "foreign tap dropped");
    assert.equal(r.offset, 3);
  });

  test("pollOnce: no onCallbackQuery handler → taps are dropped, not a turn", async () => {
    const updates = [makeCallbackUpdate(1, "pause")];
    const fetchFn = makeFakeFetch(makeUpdatesServer(updates));
    const h = makePoller({ fetchFn, allowedUsers: [111222333] });

    const r = await h.poller.pollOnce();

    assert.equal(r.callbacks, 0);
    assert.equal(r.callbackRejected, 1);
    assert.equal(h.injected.length, 0);
    assert.equal(r.offset, 2);
  });

  test("callback failure is requeued and retried next cycle (kind-aware retry buffer)", async () => {
    const updates = [makeCallbackUpdate(1, "pause")];
    const fetchFn = makeFakeFetch(makeUpdatesServer(updates));
    const callbacks = [];
    let attempts = 0;
    const poller = createInboundPoller({
      token: BOT_TOKEN,
      allowedUsers: [111222333],
      stateFile: getStateFile(),
      fetchFn,
      onOwnerMessage: async () => {},
      onCallbackQuery: async (update) => {
        attempts++;
        if (attempts === 1) throw new Error("callback burst");
        callbacks.push(update.callback_query);
      },
      onError: () => {},
    });

    const r1 = await poller.pollOnce();
    assert.equal(r1.callbacks, 0);
    assert.equal(r1.requeued, 1);
    assert.equal(r1.offset, 2);

    const r2 = await poller.pollOnce();
    assert.equal(r2.retried, 1);
    assert.equal(
      r2.callbacks,
      0,
      "retried via the callback path, counted as retried",
    );
    assert.equal(callbacks.length, 1, "the failed tap was delivered on retry");
    assert.equal(callbacks[0].data, "pause");
  });
}
