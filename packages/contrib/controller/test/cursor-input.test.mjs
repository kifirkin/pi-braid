import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ensureAdapterBinary } from "../adapters.mjs";
import { createCursorReader } from "../cursor.mjs";

function okCursorJson(x, y) {
  return {
    status: 0,
    stdout: JSON.stringify({
      ok: true,
      kind: "cursor_position",
      ms: 1.25,
      x,
      y,
    }),
    stderr: "",
  };
}

function requireSwift(t) {
  if (process.platform !== "darwin") {
    t.skip("macOS-only Swift helper; skipped on " + process.platform);
    return false;
  }
  const probe = spawnSync("swiftc", ["--version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    t.skip("swiftc not available; live cursor test skipped");
    return false;
  }
  return true;
}

test("cursor reader sends cursor_position kind and parses top-level x/y", async () => {
  const fakeBinary = join(tmpdir(), "fake-input-helper");
  const calls = [];
  const readCursorPosition = createCursorReader({
    binary: fakeBinary,
    run: (call) => {
      calls.push(call);
      return okCursorJson(123.5, -45.25);
    },
  });
  const position = await readCursorPosition();
  assert.deepEqual(position, { x: 123.5, y: -45.25 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].binary, fakeBinary);
  assert.deepEqual(calls[0].args, []);
  assert.deepEqual(JSON.parse(calls[0].input), { kind: "cursor_position" });
});

test("cursor reader returns null on non-zero exit, error field, bad JSON or non-finite values", async () => {
  const cases = [
    {
      name: "non-zero exit",
      result: {
        status: 3,
        stdout: JSON.stringify({ error: "accessibility_not_granted" }),
        stderr: "",
      },
    },
    {
      name: "error field with exit 0",
      result: {
        status: 0,
        stdout: JSON.stringify({ ok: false, error: "cursor_unavailable" }),
        stderr: "",
      },
    },
    {
      name: "invalid JSON",
      result: { status: 0, stdout: "not json", stderr: "" },
    },
    {
      name: "missing coordinates",
      result: {
        status: 0,
        stdout: JSON.stringify({ ok: true, kind: "cursor_position" }),
        stderr: "",
      },
    },
    {
      name: "string coordinates",
      result: {
        status: 0,
        stdout: JSON.stringify({
          ok: true,
          kind: "cursor_position",
          x: "10",
          y: "20",
        }),
        stderr: "",
      },
    },
    {
      name: "non-finite coordinates",
      result: {
        status: 0,
        stdout: '{"ok":true,"kind":"cursor_position","x":1e999,"y":2}',
        stderr: "",
      },
    },
    {
      name: "null result",
      result: null,
    },
  ];
  for (const { name, result } of cases) {
    const readCursorPosition = createCursorReader({
      binary: join(tmpdir(), "fake-input-helper"),
      run: () => result,
    });
    assert.equal(await readCursorPosition(), null, name);
  }

  const throwing = createCursorReader({
    binary: join(tmpdir(), "fake-input-helper"),
    run: () => {
      throw new Error("spawn ENOENT");
    },
  });
  assert.equal(await throwing(), null, "throwing runner returns null");
});

test("cursor reader handles a real spawn failure without throwing", async () => {
  const readCursorPosition = createCursorReader({
    binary: join(tmpdir(), "definitely-not-a-real-input-binary"),
    timeoutMs: 2000,
  });
  assert.equal(await readCursorPosition(), null);
});

test("compiled input helper answers cursor_position read-only without throwing", async (t) => {
  if (!requireSwift(t)) return;
  const { binary } = ensureAdapterBinary({ tool: "input" });
  const readCursorPosition = createCursorReader({ binary });
  const started = Date.now();
  const first = await readCursorPosition();
  const second = await readCursorPosition();
  const elapsed = Date.now() - started;
  assert.ok(first, "cursor_position must return coordinates");
  assert.equal(typeof first.x, "number");
  assert.equal(typeof first.y, "number");
  assert.ok(Number.isFinite(first.x) && Number.isFinite(first.y));
  assert.ok(first.x >= -20000 && first.x < 30000, `x ${first.x} in bounds`);
  assert.ok(first.y >= -20000 && first.y < 30000, `y ${first.y} in bounds`);
  assert.ok(elapsed < 3000, `two reads took ${elapsed} ms`);
  assert.deepEqual(second, first, "pointer must not move between reads");
});
