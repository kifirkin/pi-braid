// Persistent client for the game agent Swift helper: keeps one compiled
// `game-agent.swift` process alive and speaks newline-delimited JSON over its
// stdin/stdout. Compilation is lazy (first call only), cached by source sha so
// the binary survives daemon restarts, and never happens at import time (Linux
// CI imports this module safely). Response lines are matched to requests by id
// regardless of chunk boundaries; a crashed child rejects pending calls and is
// respawned on the next call.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const GAME_AGENT_SOURCE = fileURLToPath(
  new URL("./adapters/game-agent.swift", import.meta.url),
);

export const GAME_AGENT_FRAMEWORKS = [
  "ScreenCaptureKit",
  "CoreGraphics",
  "ImageIO",
  "UniformTypeIdentifiers",
  "AppKit",
  "ApplicationServices",
];

export const DEFAULT_REQUEST_TIMEOUT_MS = 10000;

export class GameHelperError extends Error {
  constructor(message, code = "GAME_HELPER_ERROR", { retryable = false } = {}) {
    super(message);
    this.name = "GameHelperError";
    this.code = code;
    this.retryable = retryable;
  }
}

export function gameCacheRoot() {
  return join(tmpdir(), "jev-controller-game-agent");
}

/** SHA-keyed binary path so an edited Swift source recompiles and an unchanged
 *  one reuses the cached binary across process restarts. */
export function gameBinaryPath({
  sourcePath = GAME_AGENT_SOURCE,
  cacheRoot = gameCacheRoot(),
} = {}) {
  const bytes = readFileSync(sourcePath);
  const key = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  return {
    binary: join(cacheRoot, `game-agent-${key}`),
    key,
    sourcePath,
    cacheRoot,
  };
}

/** Compile the Swift game agent once into the cache dir. Synchronous spawnSync
 *  is acceptable because this runs once per source revision on macOS only. */
export function ensureGameBinary({
  sourcePath = GAME_AGENT_SOURCE,
  cacheRoot = gameCacheRoot(),
  swiftc = "swiftc",
} = {}) {
  const { binary, sourcePath: source } = gameBinaryPath({
    sourcePath,
    cacheRoot,
  });
  if (existsSync(binary)) {
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(binary).mtimeMs;
    } catch {
      mtimeMs = 0;
    }
    return { binary, compiled: false, mtimeMs };
  }
  if (process.platform !== "darwin") {
    throw new GameHelperError(
      "game helper is macOS-only; cannot compile game-agent.swift on " +
        process.platform,
      "GAME_HELPER_UNAVAILABLE",
    );
  }
  mkdirSync(dirname(binary), { recursive: true });
  const tempOut = `${binary}.tmp-${process.pid}`;
  const args = [
    "-O",
    "-o",
    tempOut,
    source,
    ...GAME_AGENT_FRAMEWORKS.flatMap((name) => ["-framework", name]),
  ];
  const result = spawnSync(swiftc, args, { encoding: "utf8" });
  if (result.error) {
    throw new GameHelperError(
      `game helper: swiftc could not start: ${result.error.message}`,
      "GAME_HELPER_COMPILE_FAILED",
    );
  }
  if (result.status !== 0) {
    const detail = String(result.stderr ?? "").trim();
    throw new GameHelperError(
      `game helper: swiftc failed with exit ${result.status}${detail ? `: ${detail}` : ""}`,
      "GAME_HELPER_COMPILE_FAILED",
    );
  }
  renameSync(tempOut, binary);
  return { binary, compiled: true, mtimeMs: Date.now() };
}

/** Byte-accurate NDJSON line splitter. Handles partial lines, multiple lines in
 *  one chunk, CRLF and blank lines; never throws on malformed JSON (the caller
 *  decides what an unparseable line means). Exported for Linux-safe tests. */
export class GameLineBuffer {
  constructor(onLine = null) {
    this.buffer = "";
    this.onLine = onLine;
  }

  /** Feed a chunk and return all complete lines (without newline) in order. */
  push(chunk) {
    this.buffer += String(chunk ?? "");
    const lines = [];
    let index;
    while ((index = this.buffer.indexOf("\n")) !== -1) {
      let line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      lines.push(line);
      if (typeof this.onLine === "function") this.onLine(line);
    }
    return lines;
  }

  /** Drain any trailing unterminated line at EOF. */
  flush() {
    if (!this.buffer) return [];
    const line = this.buffer.endsWith("\r")
      ? this.buffer.slice(0, -1)
      : this.buffer;
    this.buffer = "";
    if (typeof this.onLine === "function") this.onLine(line);
    return [line];
  }

  reset() {
    this.buffer = "";
  }
}

export function parseResponseLine(line) {
  const trimmed = String(line ?? "").trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "non_object_response", id: null };
    }
    return parsed;
  } catch {
    return { ok: false, error: "invalid_json", id: null };
  }
}

export function createGameHelper({
  spawnImpl = spawn,
  binaryPath = null,
  sourcePath = GAME_AGENT_SOURCE,
  cacheRoot = gameCacheRoot(),
  swiftc = "swiftc",
  autoStart = true,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  now = Date.now,
} = {}) {
  const counters = {
    spawns: 0,
    respawns: 0,
    crashes: 0,
    requests: 0,
    responses: 0,
    errors: 0,
    timeouts: 0,
    closes: 0,
    lastError: null,
  };
  let child = null;
  let childBinary = null;
  let pending = new Map();
  let idCounter = 0;
  let closing = false;
  let stderrTail = "";
  const idPrefix = `game-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

  function isAlive(target) {
    return Boolean(
      target &&
      target.pid &&
      target.exitCode === null &&
      target.signalCode === null &&
      !target.__game?.failed,
    );
  }

  function setChildRef(target, referenced) {
    if (!target) return;
    const method = referenced ? "ref" : "unref";
    for (const handle of [target, target.stdin, target.stdout, target.stderr]) {
      if (handle && typeof handle[method] === "function") {
        try {
          handle[method]();
        } catch {
          // A closed stream has no handle to ref; nothing to do.
        }
      }
    }
  }

  function resolveBinary() {
    if (binaryPath) return binaryPath;
    if (childBinary) return childBinary;
    childBinary = ensureGameBinary({ sourcePath, cacheRoot, swiftc }).binary;
    return childBinary;
  }

  function rejectAllPending(error) {
    for (const [id, entry] of pending) {
      pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  function handleFailure(target, err) {
    const state = target?.__game;
    if (!state || state.failed) return;
    state.failed = true;
    if (state.intentional) return;
    counters.crashes += 1;
    counters.lastError = err.message;
    if (target === child) {
      child = null;
      rejectAllPending(err);
    }
  }

  function handleLine(target, line) {
    if (line.trim() === "") return;
    const parsed = parseResponseLine(line);
    if (!parsed) return;
    if (parsed.id === null || parsed.id === undefined) {
      if (parsed.ok === false) {
        counters.errors += 1;
        counters.lastError = String(parsed.error ?? "protocol_error");
      }
      return;
    }
    const id = String(parsed.id);
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    if (pending.size === 0 && target === child) setChildRef(target, false);
    counters.responses += 1;
    if (parsed.ok === false) {
      counters.errors += 1;
      const code = String(parsed.error ?? "game_helper_error");
      counters.lastError = code;
      entry.reject(
        new GameHelperError(`game helper: ${code}`, code, {
          retryable: false,
        }),
      );
      return;
    }
    entry.resolve(parsed);
  }

  function bindChild(target) {
    const state = target.__game;
    const lineBuffer = new GameLineBuffer();
    target.stdout.setEncoding("utf8");
    target.stdout.on("data", (chunk) => {
      for (const line of lineBuffer.push(chunk)) handleLine(target, line);
    });
    target.stdout.on("end", () => {
      for (const line of lineBuffer.flush()) handleLine(target, line);
      handleFailure(
        target,
        new GameHelperError("game helper: stdout closed", "GAME_HELPER_EOF", {
          retryable: true,
        }),
      );
    });
    target.stderr.setEncoding("utf8");
    target.stderr.on("data", (chunk) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-4000);
      state.stderr = stderrTail;
    });
    target.on("error", (err) => {
      handleFailure(
        target,
        new GameHelperError(
          `game helper: could not start: ${err.message}`,
          "GAME_HELPER_SPAWN_FAILED",
          { retryable: true },
        ),
      );
    });
    target.on("exit", (code, signal) => {
      handleFailure(
        target,
        new GameHelperError(
          `game helper: exited ${code ?? signal ?? "unknown"}`,
          "GAME_HELPER_EXIT",
          { retryable: true },
        ),
      );
    });
    target.stdin.on("error", (err) => {
      handleFailure(
        target,
        new GameHelperError(
          `game helper: stdin failed: ${err.message}`,
          "GAME_HELPER_STDIN",
          { retryable: true },
        ),
      );
    });
  }

  function startChild() {
    if (closing) {
      throw new GameHelperError("game helper: closed", "GAME_HELPER_CLOSED");
    }
    if (isAlive(child)) return child;
    const binary = resolveBinary();
    const target = spawnImpl(binary, [], { stdio: ["pipe", "pipe", "pipe"] });
    counters.spawns += 1;
    if (counters.spawns > 1) counters.respawns += 1;
    target.__game = { failed: false, intentional: false, stderr: "" };
    bindChild(target);
    // Keep the host process from being held open by an idle helper; callers
    // await responses so active requests keep Node alive.
    for (const handle of [target, target.stdin, target.stdout, target.stderr]) {
      if (handle && typeof handle.unref === "function") {
        try {
          handle.unref();
        } catch {
          // A closed stream has no handle to unref; nothing to do.
        }
      }
    }
    child = target;
    return target;
  }

  function request(op, fields = {}, { timeoutMs = requestTimeoutMs } = {}) {
    let target;
    try {
      target = startChild();
    } catch (err) {
      return Promise.reject(err);
    }
    const id = `${idPrefix}-${++idCounter}`;
    counters.requests += 1;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (!pending.has(id)) return;
              pending.delete(id);
              if (pending.size === 0) setChildRef(target, false);
              counters.timeouts += 1;
              counters.errors += 1;
              counters.lastError = `timeout waiting for ${op}`;
              rejectPromise(
                new GameHelperError(
                  `game helper: ${op} timed out after ${timeoutMs}ms`,
                  "GAME_HELPER_TIMEOUT",
                  { retryable: true },
                ),
              );
            }, timeoutMs)
          : null;
      timer?.unref?.();
      pending.set(id, {
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
        op,
        startedAt: now(),
      });
      setChildRef(target, true);
      const payload = { id, op, ...fields };
      try {
        target.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch (err) {
        pending.delete(id);
        if (timer) clearTimeout(timer);
        if (pending.size === 0) setChildRef(target, false);
        handleFailure(
          target,
          new GameHelperError(
            `game helper: write failed: ${err.message}`,
            "GAME_HELPER_STDIN",
            { retryable: true },
          ),
        );
        rejectPromise(
          new GameHelperError(
            `game helper: write failed: ${err.message}`,
            "GAME_HELPER_STDIN",
            { retryable: true },
          ),
        );
      }
    });
  }

  function target(opts = {}) {
    const fields = {};
    for (const key of ["windowId", "pid", "appName", "titleSubstr"]) {
      if (opts?.[key] !== undefined && opts[key] !== null) {
        fields[key] = opts[key];
      }
    }
    return request("target", fields);
  }

  function startStream(opts = {}) {
    const fields = {};
    if (opts?.intervalMs !== undefined) fields.intervalMs = opts.intervalMs;
    if (opts?.keyWatchdogMs !== undefined) {
      fields.keyWatchdogMs = opts.keyWatchdogMs;
    }
    return request("start_stream", fields);
  }

  function stopStream() {
    return request("stop_stream", {});
  }

  function frame(opts = {}) {
    const fields = {};
    for (const key of ["format", "maxEdge", "roi"]) {
      if (opts?.[key] !== undefined && opts[key] !== null) {
        fields[key] = opts[key];
      }
    }
    return request("frame", fields);
  }

  function keyDown(key) {
    return request("key_down", { key });
  }

  function keyUp(key) {
    return request("key_up", { key });
  }

  function keyTap(key, modifiers = [], opts = {}) {
    const fields = { key };
    const mods = Array.isArray(modifiers) ? modifiers : [];
    if (mods.length) fields.modifiers = mods;
    if (opts?.holdMs !== undefined) fields.holdMs = opts.holdMs;
    return request("key_tap", fields);
  }

  function mouseDown(x, y) {
    return request("mouse_down", { x, y });
  }

  function mouseUp(x, y) {
    return request("mouse_up", { x, y });
  }

  function moveTo(x, y) {
    return request("move_to", { x, y });
  }

  function relativeMove(dx, dy) {
    return request("relative_move", { dx, dy });
  }

  function drag(x0, y0, x1, y1, opts = {}) {
    const fields = { x0, y0, x1, y1 };
    if (opts?.steps !== undefined) fields.steps = opts.steps;
    if (opts?.durationMs !== undefined) fields.durationMs = opts.durationMs;
    const durationMs = Number(opts?.durationMs ?? 200);
    const timeoutMs = Math.max(
      requestTimeoutMs,
      Number.isFinite(durationMs) ? durationMs + 3000 : requestTimeoutMs,
    );
    return request("drag", fields, { timeoutMs });
  }

  function panicRelease() {
    return request("panic_release", {}, { timeoutMs: 3000 });
  }

  function setWatchdog(ms) {
    return request("watchdog", { ms }, { timeoutMs: 3000 });
  }

  function status() {
    return request("status", {});
  }

  function ping() {
    return request("ping", {}, { timeoutMs: 3000 });
  }

  function isHealthy() {
    return isAlive(child) && pending.size >= 0 && !closing;
  }

  async function healthCheck() {
    if (!isHealthy()) return false;
    try {
      const res = await ping();
      return res?.ok === true;
    } catch {
      return false;
    }
  }

  async function close() {
    counters.closes += 1;
    closing = true;
    const target = child;
    child = null;
    rejectAllPending(
      new GameHelperError("game helper: closed", "GAME_HELPER_CLOSED"),
    );
    if (!target) return;
    const state = target.__game;
    if (state) state.intentional = true;
    if (!target.pid || target.exitCode !== null || target.signalCode !== null) {
      return;
    }
    setChildRef(target, true);
    await new Promise((resolvePromise) => {
      let settled = false;
      let killTimer = null;
      let giveUp = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (killTimer) clearTimeout(killTimer);
        if (giveUp) clearTimeout(giveUp);
        resolvePromise();
      };
      target.once("exit", finish);
      target.once("close", finish);
      // EOF makes the Swift agent release every held key before exiting.
      try {
        target.stdin?.end?.();
      } catch {
        // stdin already closed; the kill below is the remaining path.
      }
      killTimer = setTimeout(() => {
        try {
          target.kill("SIGTERM");
        } catch {
          // Process already gone.
        }
      }, 300);
      killTimer.unref?.();
      giveUp = setTimeout(() => {
        try {
          target.kill("SIGKILL");
        } catch {
          // Process already gone.
        }
        finish();
      }, 1500);
      giveUp.unref?.();
    });
  }

  function stats() {
    return {
      ...counters,
      active: isAlive(child),
      pid: child?.pid ?? null,
      binary: childBinary || binaryPath,
      pending: pending.size,
      stderrTail: stderrTail.slice(-500),
    };
  }

  return {
    target,
    startStream,
    stopStream,
    frame,
    keyDown,
    keyUp,
    keyTap,
    mouseDown,
    mouseUp,
    moveTo,
    relativeMove,
    drag,
    panicRelease,
    setWatchdog,
    status,
    ping,
    isHealthy,
    healthCheck,
    close,
    dispose: close,
    stats,
  };
}

/** Lazily create one shared helper for the current process (macOS only on
 *  first real call; importing is safe on Linux). */
let sharedHelper = null;
export function getSharedGameHelper(options = {}) {
  if (!sharedHelper) sharedHelper = createGameHelper(options);
  return sharedHelper;
}
export function resetSharedGameHelper() {
  const previous = sharedHelper;
  sharedHelper = null;
  return previous;
}
