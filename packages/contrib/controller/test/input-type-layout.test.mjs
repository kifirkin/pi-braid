import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  ADAPTER_FRAMEWORKS,
  adapterBinaryPath,
  ensureAdapterBinary,
} from "../adapters.mjs";

const INPUT_SWIFT_PATH = fileURLToPath(
  new URL("../adapters/input.swift", import.meta.url),
);

test("input.swift two-tier typing uses Carbon layout map and postEvent wrapper", () => {
  const source = readFileSync(INPUT_SWIFT_PATH, "utf8");
  assert.match(source, /import Carbon\.HIToolbox/);
  assert.match(
    source,
    /func layoutKeyMapping\(\) -> \[String: \(CGKeyCode, Bool\)\]/,
  );
  assert.match(
    source,
    /func postOneTypedKey\(_ code: CGKeyCode, needsShift: Bool, units: \[UniChar\]\) -> Bool/,
  );
  assert.match(source, /guard postEvent\(down\) else \{ return false \}/);
  assert.match(source, /guard postEvent\(up\) else \{ return false \}/);
  assert.match(source, /kUCKeyTranslateNoDeadKeysBit/);
  assert.match(source, /--self-test-type-map/);
  assert.ok(ADAPTER_FRAMEWORKS.input.includes("Carbon"));

  const start = source.indexOf("func typeText(");
  const end = source.indexOf("let keyCodes:", start);
  assert.ok(start > 0 && end > start);
  const body = source.slice(start, end);
  assert.match(body, /let map = layoutKeyMapping\(\)/);
  assert.match(body, /pendingUnits\.append\(contentsOf: Array\(str\.utf16\)\)/);
  assert.match(body, /min\(start \+ 16, pendingUnits\.count\)/);
  assert.match(body, /flushPending\(\)/);
  assert.match(body, /postOneTypedKey\(0, needsShift: false, units: chunk\)/);
  assert.match(body, /usleep\(120_000\)/);
  assert.doesNotMatch(body, /virtualKey:\s*0xFFFF/);
});

test(
  "ensureAdapterBinary compiles input.swift and type map self-test passes",
  { skip: process.platform !== "darwin" },
  (t) => {
    const cacheRoot = mkdtempSync(join(tmpdir(), "b1-input-type-"));
    t.after(() => rmSync(cacheRoot, { recursive: true, force: true }));

    const built = ensureAdapterBinary({ tool: "input", cacheRoot });
    assert.equal(existsSync(built.binary), true);
    assert.equal(built.compiled, true);

    const expectedKey = createHash("sha256")
      .update(readFileSync(INPUT_SWIFT_PATH))
      .digest("hex")
      .slice(0, 16);
    assert.equal(
      built.binary,
      adapterBinaryPath({ tool: "input", cacheRoot }).binary,
    );
    assert.ok(built.binary.endsWith(`input-${expectedKey}`));

    const cached = ensureAdapterBinary({ tool: "input", cacheRoot });
    assert.equal(cached.compiled, false);
    assert.equal(cached.binary, built.binary);

    const run = spawnSync(built.binary, ["--self-test-type-map"], {
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(run.status, 0, `stderr: ${run.stderr}`);
    assert.deepEqual(Object.keys(JSON.parse(run.stdout)).sort(), [
      "mappedCount",
      "mismatches",
    ]);
    const parsed = JSON.parse(run.stdout);
    assert.equal(parsed.mismatches, 0);
    assert.ok(parsed.mappedCount >= 60, `mappedCount=${parsed.mappedCount}`);
  },
);
