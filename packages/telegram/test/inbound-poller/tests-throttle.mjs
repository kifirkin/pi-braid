/**
 * createThrottledLogger: first-occurrence loudness, silence inside the
 * window, re-promotion after a window, burst reset, and streak/reset.
 */
import assert from "node:assert/strict";

import { createThrottledLogger } from "../../dist/lib/inbound-poller.js";
import { makeClock, spyLog } from "./helpers.mjs";

export function registerThrottleTests({ test }) {
  test("createThrottledLogger: first occurrence loud, repeats emit ZERO output until the window re-promotes (16d)", () => {
    const clock = makeClock();
    const log = spyLog();
    const t = createThrottledLogger(log, 5 * 60 * 1000, clock.now);

    // First occurrence -> loud warn with full detail.
    assert.equal(
      t.occurrence("warn", "getUpdates failed (offset 0): Conflict"),
      true,
    );
    assert.deepEqual(
      log.calls.map((c) => c.level),
      ["warn"],
    );
    assert.match(
      log.calls[0].message,
      /getUpdates failed \(offset 0\): Conflict/,
    );

    // Consecutive repeats inside the window -> ZERO log calls at all: no debug,
    // no counter line (nothing may render per cycle).
    assert.equal(
      t.occurrence("warn", "getUpdates failed (offset 0): Conflict"),
      false,
    );
    assert.equal(
      t.occurrence("warn", "getUpdates failed (offset 0): Conflict"),
      false,
    );
    assert.equal(
      t.occurrence("warn", "getUpdates failed (offset 0): Conflict"),
      false,
    );
    assert.equal(log.calls.length, 1, "no log call after the first warn");

    // A full window elapses -> re-promotes to warn exactly once (still the same burst).
    clock.advance(5 * 60 * 1000);
    assert.equal(
      t.occurrence("warn", "getUpdates failed (offset 0): Conflict"),
      true,
    );
    assert.deepEqual(
      log.calls.map((c) => c.level),
      ["warn", "warn"],
    );

    // Back to complete silence within the newly opened window.
    assert.equal(
      t.occurrence("warn", "getUpdates failed (offset 0): Conflict"),
      false,
    );
    assert.equal(
      t.occurrence("warn", "getUpdates failed (offset 0): Conflict"),
      false,
    );
    assert.deepEqual(
      log.calls.map((c) => c.level),
      ["warn", "warn"],
    );
  });

  test("createThrottledLogger: a burst that ages out resets so the next burst is loud again", () => {
    const clock = makeClock();
    const log = spyLog();
    const t = createThrottledLogger(log, 5 * 60 * 1000, clock.now);

    t.occurrence("warn", "boom"); // loud
    t.occurrence("warn", "boom"); // silent repeat (16d: zero output)
    clock.advance(6 * 60 * 1000); // no occurrence for > a full window
    assert.equal(t.occurrence("warn", "boom"), true); // next burst loud again
    assert.equal(t.occurrence("warn", "boom"), false); // silent again
    assert.equal(
      log.calls.length,
      2,
      "only the two loud warms; no silent lines",
    );
    assert.equal(log.calls[1].message, "boom"); // loud: raw full-detail message, no throttle suffix
    assert.ok(!log.calls[1].message.includes("throttled"));
  });

  test("createThrottledLogger: streak counts consecutive errors and reset clears for recovery", () => {
    const clock = makeClock();
    const log = spyLog();
    const t = createThrottledLogger(log, 5 * 60 * 1000, clock.now);

    assert.equal(t.streak(), 0, "clean before any occurrence");
    t.occurrence("warn", "boom"); // loud
    t.occurrence("warn", "boom"); // silent repeat (16d: zero output)
    t.occurrence("warn", "boom"); // silent repeat
    assert.equal(t.streak(), 3);
    assert.equal(log.calls.length, 1, "one loud warn, then silence");

    // Sustain the burst: advance by 180s (< 300s window) between occurrences, so
    // the burst never ages out but a full window since the last loud emission
    // elapses -> the error re-warns once while the streak keeps growing.
    clock.advance(3 * 60 * 1000); // 180s since last occurrence
    t.occurrence("warn", "boom"); // still quiet: only 180s since loud
    assert.equal(t.streak(), 4);
    clock.advance(3 * 60 * 1000); // 360s since last loud -> re-loud once
    assert.equal(t.occurrence("warn", "boom"), true);
    assert.equal(t.streak(), 5, "streak grows across a window re-promotion");
    assert.equal(
      log.calls.length,
      2,
      "exactly two loud warms, zero silent lines",
    );
    assert.equal(log.calls[1].level, "warn");

    // Sustained error cleared -> reset() clears the streak (recovery path).
    t.reset();
    assert.equal(t.streak(), 0);
    assert.equal(
      t.occurrence("warn", "boom"),
      true,
      "post-recovery burst is loud again",
    );
    assert.equal(t.streak(), 1);
  });
}
