/**
 * Pause gate: non-callback owner messages held while paused (one «⏸ пауза»
 * ack per paused period, never injected), callbacks never gated, normal
 * delivery when unpaused, re-arm on a new period, and non-fatal ack failure.
 */
import assert from "node:assert/strict";

import {
  createInboundPoller,
  PAUSED_INBOUND_ACK_TEXT,
} from "../../dist/lib/inbound-poller.js";
import {
  BOT_TOKEN,
  OWNER_CHAT_ID,
  OWNER_ID,
  jsonResponse,
  makeCallbackUpdate,
  makeUpdate,
  makeUpdatesServer,
} from "../fixtures.mjs";
import { getStateFile } from "./helpers.mjs";

export function registerPauseGateTests({ test }) {
  // ── Pause gate ──────────────────────────────────────────────────────────────
  // Non-callback owner messages are held while paused (acked «⏸ пауза» ONCE per
  // paused period, never injected); callback taps are never gated (resume path).

  /**
   * Fake fetch for pause-gate tests: delegates getUpdates to a makeUpdatesServer
   * (returns `queue` >= offset; mutate `fetchFn.queue` to feed more updates) and
   * records every sendMessage call, answering an ok result (or failing when
   * `opts.failAck`).
   */
  function makePauseServe(initialUpdates, opts = {}) {
    const getUpdatesHandler = makeUpdatesServer(initialUpdates);
    const queue = getUpdatesHandler.queue;
    const sends = [];
    const fetchFn = async (url, init = {}) => {
      const s = String(url);
      if (s.includes("/sendMessage")) {
        sends.push({
          url: s,
          body: typeof init.body === "string" ? init.body : null,
        });
        if (opts.failAck)
          return jsonResponse({ ok: false, description: "ack boom" }, 500);
        return jsonResponse({ ok: true, result: { message_id: 900 } });
      }
      return getUpdatesHandler(s, init);
    };
    fetchFn.sends = sends;
    fetchFn.queue = queue;
    return fetchFn;
  }

  test("pause gate: a message while paused is held — «⏸ пауза» ack sent, onOwnerMessage never called", async () => {
    const fetchFn = makePauseServe([
      makeUpdate(1, { text: "do this while paused" }),
    ]);
    const injected = [];
    const poller = createInboundPoller({
      token: BOT_TOKEN,
      allowedUsers: [OWNER_ID],
      stateFile: getStateFile(),
      fetchFn,
      getPauseState: async () => ({ paused: true, updatedAt: 100 }),
      onOwnerMessage: async (msg) => injected.push(msg),
      onError: () => {},
    });

    const r = await poller.pollOnce();

    assert.equal(r.ok, true);
    assert.equal(r.accepted, 0);
    assert.equal(r.paused, 1);
    assert.equal(r.rejected, 0);
    assert.equal(
      injected.length,
      0,
      "paused message must NOT reach any onOwnerMessage (→ no sendUserMessage turn)",
    );
    assert.equal(fetchFn.sends.length, 1, "exactly one pause-ack send");
    const body = JSON.parse(fetchFn.sends[0].body);
    assert.equal(body.chat_id, OWNER_CHAT_ID, "ack goes to the owner chat");
    assert.ok(
      body.text.includes("⏸ пауза"),
      "ack carries the «⏸ пауза» marker",
    );
    assert.ok(
      body.text.includes("▶️ Resume"),
      "ack hints at the ▶️ Resume path",
    );
  });

  test("pause gate: second message in the same paused period → no duplicate ack (reply-storm guard, in-batch + cross-cycle)", async () => {
    const fetchFn = makePauseServe([
      makeUpdate(1, { text: "first" }),
      makeUpdate(2, { text: "second" }),
      makeUpdate(3, { text: "third" }),
    ]);
    const injected = [];
    const poller = createInboundPoller({
      token: BOT_TOKEN,
      allowedUsers: [OWNER_ID],
      stateFile: getStateFile(),
      fetchFn,
      getPauseState: async () => ({ paused: true, updatedAt: 42 }), // same period
      onOwnerMessage: async (msg) => injected.push(msg),
      onError: () => {},
    });

    const r1 = await poller.pollOnce();
    assert.equal(r1.paused, 3, "all three messages held, still acked once");
    assert.equal(injected.length, 0);
    assert.equal(
      fetchFn.sends.length,
      1,
      "ONE ack for the whole batch — no reply-storm",
    );
    assert.equal(
      r1.offset,
      4,
      "held messages are still confirmed (offset advances)",
    );

    // A 4th message arriving on the NEXT cycle, pause still on (same period).
    fetchFn.queue.push(makeUpdate(4, { text: "fourth" }));
    const r2 = await poller.pollOnce();
    assert.equal(r2.paused, 1);
    assert.equal(r2.accepted, 0);
    assert.equal(
      fetchFn.sends.length,
      1,
      "still ONE ack across cycles while the paused period persists",
    );
  });

  test("pause gate: resume callback is never gated — handled while paused, next message delivered normally", async () => {
    let pause = { paused: true, updatedAt: 1 };
    const fetchFn = makePauseServe([
      makeUpdate(1, { text: "held while paused" }),
      makeCallbackUpdate(2, "resume"),
      makeUpdate(3, { text: "delivered after resume" }),
    ]);
    const injected = [];
    const callbacks = [];
    const poller = createInboundPoller({
      token: BOT_TOKEN,
      allowedUsers: [OWNER_ID],
      stateFile: getStateFile(),
      fetchFn,
      getPauseState: async () => pause,
      onOwnerMessage: async (msg) => injected.push(msg),
      // Orchestrator-side callback handler persists resume; the fake reader
      // reflects the flipped file (paused=false, updatedAt advanced).
      onCallbackQuery: async (update) => {
        callbacks.push(update.callback_query);
        if (update.callback_query?.data === "resume") {
          pause = { paused: false, updatedAt: 2 };
        }
      },
      onError: () => {},
    });

    const r = await poller.pollOnce();

    assert.equal(r.ok, true);
    assert.equal(
      r.callbacks,
      1,
      "resume tap routed to the callback handler even while paused",
    );
    assert.equal(callbacks.length, 1);
    assert.equal(callbacks[0].data, "resume");
    assert.equal(r.paused, 1, "only the pre-resume message was held");
    assert.equal(r.accepted, 1, "message after resume delivered normally");
    assert.equal(injected.length, 1);
    assert.equal(injected[0].text, "delivered after resume");
    assert.equal(
      fetchFn.sends.length,
      1,
      "one ack for the held message, no ack on the delivered one",
    );
  });

  test("pause gate: while not paused inbound flows exactly as before (normal delivery, no ack)", async () => {
    const fetchFn = makePauseServe([
      makeUpdate(1, { text: "normal when running" }),
    ]);
    const injected = [];
    const poller = createInboundPoller({
      token: BOT_TOKEN,
      allowedUsers: [OWNER_ID],
      stateFile: getStateFile(),
      fetchFn,
      getPauseState: async () => ({ paused: false, updatedAt: 0 }),
      onOwnerMessage: async (msg) => injected.push(msg),
      onError: () => {},
    });

    const r = await poller.pollOnce();

    assert.equal(r.accepted, 1);
    assert.equal(r.paused, 0);
    assert.equal(r.callbacks, 0);
    assert.equal(injected.length, 1);
    assert.equal(injected[0].text, "normal when running");
    assert.equal(fetchFn.sends.length, 0, "no pause-ack while running");
  });

  test("pause gate: a NEW paused period (resume then re-pause) acks exactly once again (re-arm)", async () => {
    let pause = { paused: true, updatedAt: 1 };
    const fetchFn = makePauseServe([makeUpdate(1, { text: "first period" })]);
    const injected = [];
    const poller = createInboundPoller({
      token: BOT_TOKEN,
      allowedUsers: [OWNER_ID],
      stateFile: getStateFile(),
      fetchFn,
      getPauseState: async () => pause,
      onOwnerMessage: async (m) => injected.push(m),
      onError: () => {},
    });

    const r1 = await poller.pollOnce(); // paused period A (updatedAt 1)
    assert.equal(r1.paused, 1);
    assert.equal(fetchFn.sends.length, 1, "period A acked once");
    assert.ok(
      PAUSED_INBOUND_ACK_TEXT.includes("⏸ пауза"),
      "default ack text is the required «⏸ пауза»",
    );

    // Resume → re-pause (each transitions updatedAt), then a fresh period-B message.
    pause = { paused: false, updatedAt: 2 };
    pause = { paused: true, updatedAt: 3 };
    fetchFn.queue.push(makeUpdate(2, { text: "second period" }));
    const r2 = await poller.pollOnce();
    assert.equal(r2.paused, 1);
    assert.equal(
      fetchFn.sends.length,
      2,
      "period B re-acks exactly once (resume re-armed the gate)",
    );
    assert.equal(injected.length, 0);
  });

  test("pause gate: ack send failure is non-fatal — message still held (never injected), state armed", async () => {
    const fetchFn = makePauseServe([makeUpdate(1, { text: "held" })], {
      failAck: true,
    });
    const injected = [];
    const poller = createInboundPoller({
      token: BOT_TOKEN,
      allowedUsers: [OWNER_ID],
      stateFile: getStateFile(),
      fetchFn,
      getPauseState: async () => ({ paused: true, updatedAt: 7 }),
      onOwnerMessage: async (msg) => injected.push(msg),
      onError: () => {},
    });

    const r = await poller.pollOnce();

    assert.equal(r.ok, true, "poll cycle never crashes on an ack-send failure");
    assert.equal(r.paused, 1);
    assert.equal(
      injected.length,
      0,
      "the message is still held even when the ack fails",
    );
    assert.equal(fetchFn.sends.length, 1);

    // Second message, same period: no retry-storm — the period is already armed.
    fetchFn.queue.push(makeUpdate(2, { text: "held too" }));
    await poller.pollOnce();
    assert.equal(
      fetchFn.sends.length,
      1,
      "failed ack is not re-sent every cycle (no side-effect storm)",
    );
  });
}
