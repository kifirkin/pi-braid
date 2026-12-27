// Double-Escape stop monitor for the desktop controller: compiles the
// esc-stop.swift helper into a temp cache keyed by source sha, starts it as a
// child process, and exposes a readiness promise plus an idempotent stop().
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ESC_STOP_SOURCE_PATH = fileURLToPath(
  new URL("./adapters/esc-stop.swift", import.meta.url),
);

export function escStopBinaryPath({
  sourcePath = ESC_STOP_SOURCE_PATH,
  cacheRoot = join(tmpdir(), "braid-controller-esc-stop"),
} = {}) {
  const bytes = readFileSync(sourcePath);
  const key = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  return {
    binary: join(cacheRoot, `esc-stop-${key}`),
    key,
    sourcePath,
    cacheRoot,
  };
}

function escStopFrameworks() {
  return ["AppKit", "ApplicationServices"];
}

/**
 * Compile the esc-stop helper once into the cache dir with swiftc. `compile`
 * and `run` are injectable hooks for tests: `compile(sourcePath, outputPath,
 * swiftc)` returns `{ status, stderr }`; `run({ args, swiftc })` returns the
 * same shape for the raw argv.
 */
export function ensureEscStopBinary({
  sourcePath = ESC_STOP_SOURCE_PATH,
  cacheRoot = join(tmpdir(), "braid-controller-esc-stop"),
  swiftc = "swiftc",
  compile = null,
  run = null,
} = {}) {
  const { binary } = escStopBinaryPath({ sourcePath, cacheRoot });
  if (existsSync(binary)) return { binary, compiled: false };
  mkdirSync(dirname(binary), { recursive: true });
  const tempOut = `${binary}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const args = [
    "-O",
    "-o",
    tempOut,
    sourcePath,
    ...escStopFrameworks().flatMap((name) => ["-framework", name]),
  ];
  let result;
  try {
    if (typeof compile === "function") {
      result = compile(sourcePath, tempOut, swiftc);
    } else if (typeof run === "function") {
      result = run({ args, swiftc });
    } else {
      result = spawnSync(swiftc, args, { encoding: "utf8" });
      if (result.error) {
        throw new Error(result.error.message ?? String(result.error));
      }
    }
  } catch (err) {
    rmSync(tempOut, { force: true });
    throw new Error(
      `controller esc-stop: swiftc could not start: ${err?.message ?? err}`,
      { cause: err },
    );
  }
  if (!result || Number(result.status ?? 1) !== 0) {
    rmSync(tempOut, { force: true });
    const status = result?.status;
    const detail = String(result?.stderr ?? "").trim();
    throw new Error(
      `controller esc-stop: swiftc failed${status != null ? ` with exit ${status}` : ""}${detail ? `: ${detail}` : ""}`,
    );
  }
  renameSync(tempOut, binary);
  return { binary, compiled: true };
}

function isReadyLine(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return false;
  }
  if (parsed.ok === true) return true;
  return typeof parsed.watching === "boolean";
}

function isTriggerLine(line, parsed) {
  if (line === "esc_stop") return true;
  return Boolean(
    parsed &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    parsed.event === "esc_stop",
  );
}

/**
 * Start the compiled esc-stop helper as a child process. `ready` resolves once
 * the helper prints its ready JSON line (bounded by `timeoutMs`) and rejects on
 * early exit, spawn error, compile failure or timeout, so a caller can never
 * hang on readiness. `stop()` is idempotent and sends SIGTERM, then SIGKILL
 * after a short grace period. When the helper prints `{"event":"esc_stop"}`,
 * `onTrigger` runs once and the monitor stops itself.
 */
export function startEscStopMonitor({
  binary = null,
  cacheRoot = join(tmpdir(), "braid-controller-esc-stop"),
  swiftc = "swiftc",
  onTrigger = null,
  spawnImpl = spawn,
  timeoutMs = 5000,
} = {}) {
  let child = null;
  let stopped = false;
  let triggered = false;
  let readySettled = false;
  let readyTimer = null;
  let killTimer = null;
  let resolveReady = null;
  let rejectReady = null;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  function clearReadyTimer() {
    if (readyTimer) {
      clearTimeout(readyTimer);
      readyTimer = null;
    }
  }

  function settleReady(settle, value) {
    if (readySettled) return;
    readySettled = true;
    clearReadyTimer();
    settle(value);
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clearReadyTimer();
    if (!readySettled) {
      settleReady(
        rejectReady,
        new Error("controller esc-stop: stopped before ready"),
      );
    }
    const proc = child;
    if (!proc) return;
    if (proc.exitCode !== null && proc.exitCode !== undefined) return;
    try {
      proc.kill("SIGTERM");
    } catch {
      // Process already gone or not signalable; exit handler cleans up.
    }
    killTimer = setTimeout(() => {
      if (proc.exitCode === null || proc.exitCode === undefined) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // Process already gone.
        }
      }
    }, 500);
    if (typeof killTimer.unref === "function") killTimer.unref();
  }

  let resolvedBinary = binary;
  if (!resolvedBinary) {
    try {
      resolvedBinary = ensureEscStopBinary({ cacheRoot, swiftc }).binary;
    } catch (err) {
      readySettled = true;
      rejectReady(err);
      return {
        ready,
        stop,
        get child() {
          return child;
        },
      };
    }
  }

  try {
    child = spawnImpl(resolvedBinary, [], {
      stdio: ["ignore", "pipe", "pipe"],
      detached: false,
    });
  } catch (err) {
    readySettled = true;
    rejectReady(
      new Error(`controller esc-stop: spawn failed: ${err?.message ?? err}`),
    );
    return {
      ready,
      stop,
      get child() {
        return child;
      },
    };
  }

  readyTimer = setTimeout(() => {
    settleReady(
      rejectReady,
      new Error(
        `controller esc-stop: monitor not ready within ${timeoutMs} ms`,
      ),
    );
    stop();
  }, timeoutMs);

  function handleLine(rawLine) {
    if (stopped) return;
    const line = rawLine.trim();
    if (!line) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Malformed line: ignored, readiness and trigger both need valid JSON.
    }
    if (!readySettled && isReadyLine(parsed)) {
      settleReady(resolveReady, parsed);
    }
    if (isTriggerLine(line, parsed) && !triggered) {
      triggered = true;
      try {
        if (typeof onTrigger === "function") onTrigger();
      } catch {
        // Callback errors must not keep the monitor running.
      }
      stop();
    }
  }

  let buffer = "";
  if (child.stdout && typeof child.stdout.on === "function") {
    child.stdout.on("data", (chunk) => {
      if (stopped) return;
      buffer += String(chunk);
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        handleLine(line);
        if (stopped) break;
      }
    });
  }
  if (child.stderr && typeof child.stderr.on === "function") {
    child.stderr.on("data", () => {});
  }
  if (typeof child.on === "function") {
    child.on("error", (err) => {
      settleReady(
        rejectReady,
        new Error(`controller esc-stop: spawn failed: ${err?.message ?? err}`),
      );
    });
    child.on("exit", (code, signal) => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (!readySettled) {
        settleReady(
          rejectReady,
          new Error(
            `controller esc-stop: exited before ready (code ${code}, signal ${signal})`,
          ),
        );
      }
    });
  }

  return {
    ready,
    stop,
    get child() {
      return child;
    },
  };
}
