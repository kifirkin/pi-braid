/**
 * The scraping browser's idle close: a capture leaves Chrome running for the
 * next variant, and a Chrome nobody closes is a process the owner finds hours
 * later. No browser is started here - the timer is driven by mock timers and
 * the close is a counter, so the arm measures the schedule, not Chrome.
 *
 *   1. the close does not run before its delay, runs exactly once at it, and
 *      never again;
 *   2. a second capture pushes the close out instead of racing the first.
 *
 * Run: node --experimental-strip-types --import ./test/lib/register-ts-resolve.mjs \
 *   test/design/adapter-idle.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register(new URL("../lib/ts-resolve.mjs", import.meta.url));

const { BROWSER_IDLE_CLOSE_MS, scheduleBrowserIdleClose } = await import(
  new URL("../../design/adapter.ts", import.meta.url).href
);

test("the scraping browser is closed at the idle delay, once", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let closed = 0;
  scheduleBrowserIdleClose(() => {
    closed += 1;
  }, BROWSER_IDLE_CLOSE_MS);
  t.mock.timers.tick(BROWSER_IDLE_CLOSE_MS - 1);
  assert.equal(closed, 0, "nothing closes before the delay");
  t.mock.timers.tick(1);
  assert.equal(closed, 1, "exactly one close at the delay");
  t.mock.timers.tick(BROWSER_IDLE_CLOSE_MS);
  assert.equal(closed, 1, "a fired timer does not fire again");
});

test("a later capture pushes the close out instead of racing it", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let closed = 0;
  scheduleBrowserIdleClose(() => {
    closed += 1;
  }, 1000);
  t.mock.timers.tick(800);
  scheduleBrowserIdleClose(() => {
    closed += 1;
  }, 1000);
  t.mock.timers.tick(800);
  assert.equal(closed, 0, "the first timer was cancelled by the second");
  t.mock.timers.tick(200);
  assert.equal(closed, 1, "the second timer closes once");
});
