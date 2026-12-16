/**
 * Tunnel watchdog: consecutive-failure down threshold, one-event-per-outage
 * dedupe, getMe liveness on 409 conflicts, recovery emission, formatter text,
 * and the throttled getUpdates failure/recovery log lines.
 */
import assert from "node:assert/strict";

import {
  createInboundPoller,
  formatTunnelDownMessage,
  formatTunnelRecoveryMessage,
} from "../../dist/lib/inbound-poller.js";
import { BOT_TOKEN, jsonResponse, makeFakeFetch } from "../fixtures.mjs";
import { getStateFile, spyLog } from "./helpers.mjs";

export function registerTunnelWatchdogTests({ test }) {
  test("watchdog tunnel: 3 consecutive failures trip one down event; recovery emits one up event", async () => {
    let failing = true;
    const fetchFn = makeFakeFetch(async () =>
      failing
        ? jsonResponse({ ok: false, description: "Conflict: terminated" }, 409)
        : jsonResponse({ ok: true, result: [] }, 200),
    );
    const events = [];
    const poller = createInboundPoller({
      token: BOT_TOKEN,
      allowedUsers: [111222333],
      stateFile: getStateFile(),
      fetchFn,
      onOwnerMessage: async () => {},
      onError: () => {},
      onTunnelStatusChange: (e) => events.push(e),
    });

    // Unknown before the first poll attempt.
    assert.deepEqual(poller.getTunnelStatus(), {
      status: "unknown",
      failures: 0,
    });

    // One and two failures stay healthy (below the default threshold of 3).
    await poller.pollOnce();
    assert.deepEqual(poller.getTunnelStatus(), { status: "up", failures: 0 });
    await poller.pollOnce();
    assert.equal(events.length, 0, "no down event below the threshold");

    // Third consecutive failure trips exactly one down event with the details.
    await poller.pollOnce();
    assert.equal(events.length, 1);
    assert.equal(events[0].status, "down");
    assert.equal(events[0].failures, 3);
    assert.match(
      events[0].message,
      /Telegram tunnel DOWN: 3 consecutive getUpdates failures \(Conflict: terminated\)/,
    );
    assert.deepEqual(poller.getTunnelStatus(), { status: "down", failures: 3 });

    // Sustained failures do NOT re-emit the down event (one event per outage).
    await poller.pollOnce();
    await poller.pollOnce();
    assert.equal(events.length, 1);

    // First successful poll after the outage emits exactly one up (recovery).
    failing = false;
    await poller.pollOnce();
    assert.equal(events.length, 2);
    assert.equal(events[1].status, "up");
    assert.equal(events[1].failures, 0);
    assert.match(
      events[1].message,
      /Telegram tunnel recovered after 5 consecutive getUpdates failures/,
    );
    assert.deepEqual(poller.getTunnelStatus(), { status: "up", failures: 0 });

    // Healthy polls stay silent (recovery fired exactly once).
    await poller.pollOnce();
    assert.equal(events.length, 2);
  });

  test("watchdog tunnel: configurable threshold trips down at that count only", async () => {
    let failing = true;
    const fetchFn = makeFakeFetch(async () =>
      failing
        ? jsonResponse({ ok: false, description: "boom" }, 500)
        : jsonResponse({ ok: true, result: [] }, 200),
    );
    const events = [];
    const poller = createInboundPoller({
      token: BOT_TOKEN,
      allowedUsers: [111222333],
      stateFile: getStateFile(),
      fetchFn,
      tunnelFailureThreshold: 2,
      onOwnerMessage: async () => {},
      onError: () => {},
      onTunnelStatusChange: (e) => events.push(e),
    });

    await poller.pollOnce(); // failure 1 — below threshold 2
    assert.equal(events.length, 0);
    await poller.pollOnce(); // failure 2 — trips down
    assert.equal(events.length, 1);
    assert.equal(events[0].status, "down");
    assert.equal(events[0].failures, 2);
  });

  test("watchdog tunnel: getUpdates conflict with healthy getMe is NOT a tunnel failure", async () => {
    // Sibling-consumer scenario: a
    // second getUpdates consumer holds the singleton long-poll slot, so every
    // getUpdates cycle fails with 409 Conflict — but the API itself is up,
    // proven by the getMe liveness probe (which never takes the getUpdates
    // slot). The canary must not bark.
    const fetchFn = makeFakeFetch(async (url) => {
      if (String(url).includes("/getUpdates")) {
        return jsonResponse(
          {
            ok: false,
            description: "Conflict: terminated by other getUpdates request",
          },
          409,
        );
      }
      return jsonResponse(
        {
          ok: true,
          result: {
            id: 555555,
            is_bot: true,
            first_name: "braid",
            username: "braid_test_bot",
          },
        },
        200,
      );
    });
    const events = [];
    const poller = createInboundPoller({
      token: BOT_TOKEN,
      allowedUsers: [111222333],
      stateFile: getStateFile(),
      fetchFn,
      onOwnerMessage: async () => {},
      onError: () => {},
      onTunnelStatusChange: (e) => events.push(e),
    });

    // Sustained conflict storm: liveness is proven up every cycle, so no
    // failure accumulates and no down event ever trips.
    for (let i = 0; i < 6; i++) await poller.pollOnce();
    assert.equal(
      events.length,
      0,
      "no tunnel-down while getMe proves the tunnel up",
    );
    assert.deepEqual(poller.getTunnelStatus(), { status: "up", failures: 0 });
    assert.ok(
      fetchFn.calls.some((c) => c.url.includes("/getMe")),
      "liveness probed via getMe on the failure path",
    );
  });

  test("watchdog tunnel: getMe liveness recovers an open down state without a successful getUpdates", async () => {
    // Phase 1: genuine outage (getUpdates AND getMe both fail) trips down.
    // Phase 2: API recovers (getMe ok) while getUpdates stays conflicted —
    // the open down state recovers exactly once, from the liveness probe.
    let apiUp = false;
    const fetchFn = makeFakeFetch(async (url) => {
      if (apiUp && !String(url).includes("/getUpdates")) {
        return jsonResponse(
          { ok: true, result: { id: 555555, is_bot: true } },
          200,
        );
      }
      return jsonResponse({ ok: false, description: "boom" }, 500);
    });
    const events = [];
    const poller = createInboundPoller({
      token: BOT_TOKEN,
      allowedUsers: [111222333],
      stateFile: getStateFile(),
      fetchFn,
      tunnelFailureThreshold: 2,
      onOwnerMessage: async () => {},
      onError: () => {},
      onTunnelStatusChange: (e) => events.push(e),
    });

    await poller.pollOnce(); // failure 1
    await poller.pollOnce(); // failure 2 — trips down
    assert.equal(events.length, 1);
    assert.equal(events[0].status, "down");

    // API comes back (getMe ok) while getUpdates stays failing: recovery.
    apiUp = true;
    await poller.pollOnce();
    assert.equal(events.length, 2);
    assert.equal(events[1].status, "up");
    assert.equal(events[1].failures, 0);
    assert.deepEqual(poller.getTunnelStatus(), { status: "up", failures: 0 });

    // Still-conflicted cycles stay silent (no re-emission, no re-counting).
    await poller.pollOnce();
    assert.equal(events.length, 2);
    assert.deepEqual(poller.getTunnelStatus(), { status: "up", failures: 0 });
  });

  test("watchdog tunnel: message formatters are deterministic", () => {
    assert.match(
      formatTunnelDownMessage(3, "Conflict"),
      /Telegram tunnel DOWN: 3 consecutive getUpdates failures \(Conflict\)/,
    );
    assert.match(formatTunnelDownMessage(3), /unknown error/);
    assert.match(
      formatTunnelRecoveryMessage(3),
      /Telegram tunnel recovered after 3 consecutive getUpdates failures/,
    );
    assert.match(
      formatTunnelRecoveryMessage(1),
      /after 1 consecutive getUpdates failure/,
    );
  });

  test("pollOnce: repeated getUpdates failures log ONE warn then zero further calls; recovery emits one info", async () => {
    // Persistent conflicting-consumer failure (owner-reported scenario): the fake
    // getUpdates always answers 409 Conflict until we flip `failing` off — at
    // which point the sustained error clears and ops expects one recovery line.
    let failing = true;
    const fetchFn = makeFakeFetch(async () =>
      failing
        ? jsonResponse(
            {
              ok: false,
              description: "Conflict: terminated by another getUpdates request",
            },
            409,
          )
        : jsonResponse({ ok: true, result: [] }, 200),
    );
    const log = spyLog();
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
      log,
    });

    // 5 consecutive identical failures within the throttle window.
    for (let i = 0; i < 5; i++) {
      const r = await poller.pollOnce();
      assert.equal(r.ok, false);
    }

    assert.equal(errors, 1, "onError is gated on the loud occurrence only");
    assert.equal(
      log.calls.length,
      1,
      "exactly ONE warn for five failures, zero per-cycle lines (16d)",
    );
    assert.equal(log.calls[0].level, "warn");
    assert.match(
      log.calls[0].message,
      /getUpdates failed \(offset 0\): Conflict/,
    );

    // Sustained error clears -> ONE info recovery line, then silence.
    failing = false;
    const r = await poller.pollOnce();
    assert.equal(r.ok, true);
    assert.equal(log.calls.length, 2);
    assert.equal(log.calls[1].level, "info");
    assert.match(
      log.calls[1].message,
      /telegram getUpdates recovered after 5 errors/,
    );

    // Subsequent healthy polls stay silent (recovery fired exactly once).
    await poller.pollOnce();
    assert.equal(log.calls.length, 2);
  });
}
