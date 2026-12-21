/**
 * Test: Event Bus - unified async event routing
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

const { eventBus } = await import("../../../dist/lib/events/event-bus.js");
const { clearLogBuffer, getLogBuffer } = await import("../../../dist/lib/core/logger.js");

describe("Event Bus", () => {
  it("should be a singleton", () => {
    assert.ok(eventBus);
    assert.ok(typeof eventBus.on === "function");
    assert.ok(typeof eventBus.emit === "function");
    assert.ok(typeof eventBus.off === "function");
  });

  it("should deliver events to registered handlers", () => {
    const received = [];
    const handler = (event) => received.push(event.payload);

    eventBus.on("timer_fire", handler);
    eventBus.emit({
      type: "timer_fire",
      id: "t1",
      reason: "test",
      payload: "hello",
      tag: undefined,
    });

    assert.equal(received.length, 1);
    assert.equal(received[0], "hello");

    eventBus.off("timer_fire", handler);
  });

  it("should support multiple handlers per event type", () => {
    const results = [];
    const h1 = () => results.push(1);
    const h2 = () => results.push(2);

    eventBus.on("turn_complete", h1);
    eventBus.on("turn_complete", h2);
    eventBus.emit({ type: "turn_complete", turn: 1, duration: 100 });

    assert.equal(results.length, 2);
    assert.ok(results.includes(1));
    assert.ok(results.includes(2));

    eventBus.off("turn_complete", h1);
    eventBus.off("turn_complete", h2);
  });

  it("should support one-shot handlers via once()", () => {
    let count = 0;
    const handler = () => count++;

    eventBus.once("timer_fire", handler);
    eventBus.emit({ type: "timer_fire", id: "t1", reason: "a", payload: "first", tag: undefined });
    eventBus.emit({ type: "timer_fire", id: "t1", reason: "b", payload: "second", tag: undefined });

    assert.equal(count, 1, "once handler should fire only once");
  });

  it("should not crash on handler errors", () => {
    clearLogBuffer();
    const order = [];
    const throwing = () => {
      order.push("throwing");
      throw new Error("handler crash");
    };
    const afterError = () => order.push("after");
    eventBus.on("timer_fire", throwing);
    eventBus.on("timer_fire", afterError);

    assert.doesNotThrow(() => {
      eventBus.emit({
        type: "timer_fire",
        id: "t1",
        reason: "test",
        payload: "crash",
        tag: undefined,
      });
    }, "emit must catch handler errors instead of throwing");

    assert.deepEqual(
      order,
      ["throwing", "after"],
      "a throwing handler must not prevent later handlers from running",
    );
    const reported = getLogBuffer().filter(
      (entry) =>
        entry.source === "event-bus" &&
        entry.level === "error" &&
        entry.message.includes("Handler error for timer_fire"),
    );
    assert.equal(reported.length, 1, "the handler error is reported once with the event type");
    assert.match(reported[0].data.message, /handler crash/);

    eventBus.off("timer_fire", throwing);
    eventBus.off("timer_fire", afterError);
  });

  it("should clear all handlers with clear()", () => {
    let count = 0;
    eventBus.on("turn_complete", () => count++);
    eventBus.clear();
    eventBus.emit({ type: "turn_complete", turn: 2, duration: 100 });
    assert.equal(count, 0, "handler should not fire after clear()");
  });

  it("should return stats about registered handlers", () => {
    const handler = () => {};
    eventBus.on("turn_complete", handler);
    eventBus.on("timer_fire", handler);

    const stats = eventBus.getStats();
    assert.ok(stats["turn_complete"]);
    assert.ok(stats["timer_fire"]);
    assert.equal(stats["turn_complete"].persistent, 1);

    eventBus.clear();
  });

  it("should clear specific event type", () => {
    let count = 0;
    const h1 = () => count++;
    eventBus.on("turn_complete", h1);
    eventBus.on("timer_fire", () => {});

    eventBus.clear("turn_complete");
    eventBus.emit({ type: "turn_complete", turn: 3, duration: 100 });
    assert.equal(count, 0);

    eventBus.clear();
  });

  it("should support enforcement_signals event type", () => {
    const received = [];
    const handler = (event) => received.push(event.type);

    eventBus.on("enforcement_signals", handler);
    eventBus.emit({ type: "enforcement_signals" });
    eventBus.emit({ type: "enforcement_signals" });

    assert.equal(received.length, 2);
    assert.equal(received[0], "enforcement_signals");
    assert.equal(received[1], "enforcement_signals");

    eventBus.off("enforcement_signals", handler);
  });
});

console.log("[ok] Event bus tests complete");
