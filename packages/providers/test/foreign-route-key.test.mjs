#!/usr/bin/env node
/**
 * foreign-route-key.test.mjs
 *
 * The env bridge for a route whose provider another extension owns: when the
 * owner exports ring keys only with the numbered suffix (`<PREFIX>_P0`..), the
 * foreign provider's own lookup reads the bare `<PREFIX>` variable and finds
 * nothing. bridgeForeignRouteKey copies the first numbered key present into
 * the bare variable; a bare value already set always wins and is never
 * overwritten.
 *
 * Run with node (the module is type-stripped natively on node 24).
 */
import assert from "node:assert/strict";
import {
  bridgeForeignRouteKey,
  MAX_NUMBERED_KEYS,
} from "../foreign-route-key.ts";

let passed = 0;
function ok(name, fn) {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

ok("a bare variable already set is never overwritten", () => {
  const env = { CMD: "bare", CMD_P0: "numbered" };
  assert.equal(bridgeForeignRouteKey("CMD", env), false);
  assert.equal(env.CMD, "bare");
});

ok("P0 is copied into the bare variable when the bare one is absent", () => {
  const env = { CMD_P0: "first" };
  assert.equal(bridgeForeignRouteKey("CMD", env), true);
  assert.equal(env.CMD, "first");
});

ok("the first present numbered key wins: P0 empty, P2 set", () => {
  const env = { CMD_P0: "  ", CMD_P2: "third" };
  assert.equal(bridgeForeignRouteKey("CMD", env), true);
  assert.equal(env.CMD, "third");
});

ok("keys are trimmed", () => {
  const env = { CMD_P0: "  key  " };
  assert.equal(bridgeForeignRouteKey("CMD", env), true);
  assert.equal(env.CMD, "key");
});

ok("no numbered key: nothing happens, returns false", () => {
  const env = {};
  assert.equal(bridgeForeignRouteKey("CMD", env), false);
  assert.equal("CMD" in env, false);
});

ok("a key past the ring's last slot is not read", () => {
  const env = { [`CMD_P${MAX_NUMBERED_KEYS}`]: "too-far" };
  assert.equal(bridgeForeignRouteKey("CMD", env), false);
  assert.equal("CMD" in env, false);
});

ok("empty or blank prefix is a no-op", () => {
  const env = { _P0: "x" };
  assert.equal(bridgeForeignRouteKey("", env), false);
  assert.equal(env[""], undefined);
});

console.log(`\n${passed} passed`);
