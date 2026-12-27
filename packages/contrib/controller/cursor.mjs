// Pointer position reader for the desktop controller: wraps the input helper's
// read-only cursor_position action so a caller can compare the cursor against
// the pointer position perception recorded before an action ran.
import { spawnSync } from "node:child_process";

import { ensureAdapterBinary } from "./adapters.mjs";

function parseCursorOutput(result) {
  if (!result || typeof result !== "object") return null;
  if (Number(result.status ?? result.exitCode ?? 1) !== 0) return null;
  const stdout = String(result.stdout ?? "").trim();
  if (!stdout) return null;
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  if (parsed.error) return null;
  if (parsed.ok !== true) return null;
  const x = parsed.x;
  const y = parsed.y;
  if (typeof x !== "number" || typeof y !== "number") return null;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

/**
 * Build an async cursor-position reader over the input helper.
 *
 * Returns `readCursorPosition()` which resolves to `{ x, y }` in global display
 * points (the same coordinate space click_point and AX bboxes use), or `null`
 * when the helper cannot be compiled, exits non-zero, prints non-JSON, or
 * reports non-finite coordinates. It never throws to the caller, so a caller
 * with no live pointer access (or a failed helper) can fall back cleanly.
 *
 * `run` is an injectable `{ binary, args, input } -> { status, stdout, stderr }`
 * hook for tests; `spawnSyncImpl` replaces `spawnSync` when a real helper is run.
 */
export function createCursorReader({
  binary = null,
  cacheRoot,
  swiftc = "swiftc",
  run = null,
  timeoutMs = 2000,
  spawnSyncImpl = spawnSync,
} = {}) {
  let resolvedBinary = binary;

  function invoke(input) {
    if (typeof run === "function") {
      return run({ binary: resolvedBinary ?? "input", args: [], input });
    }
    if (!resolvedBinary) {
      resolvedBinary = ensureAdapterBinary({
        tool: "input",
        cacheRoot,
        swiftc,
      }).binary;
    }
    const result = spawnSyncImpl(resolvedBinary, [], {
      encoding: "utf8",
      input,
      timeout: timeoutMs,
    });
    if (!result) return null;
    return {
      status:
        result.status === null || result.status === undefined
          ? 1
          : result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      error: result.error ?? null,
    };
  }

  return async function readCursorPosition() {
    try {
      return parseCursorOutput(
        invoke(JSON.stringify({ kind: "cursor_position" })),
      );
    } catch {
      return null;
    }
  };
}
