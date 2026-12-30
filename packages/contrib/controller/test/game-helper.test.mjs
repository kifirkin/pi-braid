import test from "node:test";
import assert from "node:assert/strict";
import {
  GameLineBuffer,
  GameHelperError,
  createGameHelper,
  gameBinaryPath,
  parseResponseLine,
  GAME_AGENT_SOURCE,
  GAME_AGENT_FRAMEWORKS,
} from "../game-helper.mjs";

test("game-helper: line buffer handles partial, multiple and CRLF lines", () => {
  const lines = [];
  const buffer = new GameLineBuffer((line) => lines.push(line));
  assert.deepEqual(buffer.push('{"id":1,"ok":tr'), []);
  assert.deepEqual(buffer.push('ue}\n{"id":2'), ['{"id":1,"ok":true}']);
  assert.deepEqual(buffer.push(',"ok":false}\r\n\n{"id":3}\n'), [
    '{"id":2,"ok":false}',
    "",
    '{"id":3}',
  ]);
  assert.deepEqual(buffer.push("trailing"), []);
  assert.deepEqual(buffer.flush(), ["trailing"]);
  assert.deepEqual(lines, [
    '{"id":1,"ok":true}',
    '{"id":2,"ok":false}',
    "",
    '{"id":3}',
    "trailing",
  ]);
});

test("game-helper: parseResponseLine tolerates malformed lines without throwing", () => {
  assert.deepEqual(parseResponseLine("not json"), {
    ok: false,
    error: "invalid_json",
    id: null,
  });
  assert.deepEqual(parseResponseLine("[1,2,3]"), {
    ok: false,
    error: "non_object_response",
    id: null,
  });
  assert.deepEqual(parseResponseLine('{"id":"a","ok":true}'), {
    id: "a",
    ok: true,
  });
  assert.equal(parseResponseLine("   "), null);
  let threw = false;
  try {
    new GameLineBuffer().push("{\nstill bad\n");
  } catch {
    threw = true;
  }
  assert.equal(threw, false);
});

test("game-helper: importing does not spawn and construction is lazy", () => {
  let spawnCalls = 0;
  const helper = createGameHelper({
    spawnImpl: () => {
      spawnCalls += 1;
      throw new Error("should not spawn at construction");
    },
  });
  assert.equal(spawnCalls, 0);
  assert.equal(typeof helper.target, "function");
  assert.equal(typeof helper.frame, "function");
  assert.equal(typeof helper.panicRelease, "function");
  assert.equal(helper.isHealthy(), false);
  assert.equal(GAME_AGENT_SOURCE.endsWith("game-agent.swift"), true);
  assert.ok(GAME_AGENT_FRAMEWORKS.includes("ScreenCaptureKit"));
});

test("game-helper: helper error carries a code", () => {
  const err = new GameHelperError("boom", "TEST_CODE", { retryable: true });
  assert.equal(err.name, "GameHelperError");
  assert.equal(err.code, "TEST_CODE");
  assert.equal(err.retryable, true);
});

test("game-helper: binary path is sha-keyed by source content", () => {
  const first = gameBinaryPath();
  const second = gameBinaryPath();
  assert.equal(first.binary, second.binary);
  assert.ok(first.binary.includes(first.key));
  assert.equal(first.key.length, 16);
});
