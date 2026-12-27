// Node side of the native floating capsule: compiles the Swift helper once
// into a hash-keyed cache binary, spawns it as a child, feeds it state view
// models from the pure reducer over newline-delimited JSON stdin, and routes
// its intent commands to daemon handlers. The Swift child never sees a token
// and opens no network socket: it renders and emits intent strings only.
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
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

import {
  CAPSULE_COMMANDS,
  computeCapsuleState,
  formatCapsuleReason,
} from "./reducer.mjs";

export const CAPSULE_SOURCE_PATH = fileURLToPath(
  new URL("./capsule.swift", import.meta.url),
);

export const DEFAULT_CAPSULE_OPTIONS = Object.freeze({
  enabled: false,
  pollMs: 800,
  theme: "system",
  position: "top-center",
  maxWidth: 460,
  bubbleTtlMs: 6000,
  commandDedupeMs: 400,
});

const READY_TIMEOUT_MS = 10000;
const STOP_GRACE_MS = 800;
const KILL_GRACE_MS = 500;
const CONFIRM_BUSY_MS = 3000;
const STDERR_RING_LINES = 20;
const STDERR_LINE_CHARS = 200;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clipText(text, max) {
  const clean = String(text ?? "").trim();
  if (clean.length <= max) return clean;
  return clean.slice(0, max);
}

/**
 * Compile the Swift source once into a hash-keyed cache binary, mirroring the
 * esc-stop helper cache. `compile(sourcePath, outputPath, swiftc)` and
 * `run({ args, swiftc })` are injectable for hermetic tests.
 */
export function ensureCapsuleBinary({
  sourcePath = CAPSULE_SOURCE_PATH,
  cacheRoot = join(tmpdir(), "braid-controller-capsule"),
  swiftc = "swiftc",
  compile = null,
  run = null,
} = {}) {
  const bytes = readFileSync(sourcePath);
  const key = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  const binary = join(cacheRoot, `capsule-${key}`);
  if (existsSync(binary)) return { binary, compiled: false, key };
  mkdirSync(dirname(binary), { recursive: true });
  const tempOut = `${binary}.tmp-${process.pid}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  const args = ["-O", "-o", tempOut, sourcePath, "-framework", "Cocoa"];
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
      `controller capsule: swiftc could not start: ${err?.message ?? err}`,
      { cause: err },
    );
  }
  if (!result || Number(result.status ?? 1) !== 0) {
    rmSync(tempOut, { force: true });
    const status = result?.status;
    const detail = String(result?.stderr ?? "").trim();
    throw new Error(
      `controller capsule: swiftc failed${
        status != null ? ` with exit ${status}` : ""
      }${detail ? `: ${detail}` : ""}`,
    );
  }
  renameSync(tempOut, binary);
  return { binary, compiled: true, key };
}

/**
 * Newline-delimited JSON reader over arbitrary byte chunks. A UTF-8
 * StringDecoder keeps multi-byte characters intact across chunk boundaries;
 * one malformed line reports through onError and never drops later lines.
 */
export function createNdjsonReader(onMessage, { onError = () => {} } = {}) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  function drain() {
    let index = pending.indexOf("\n");
    while (index !== -1) {
      const line = pending.slice(0, index).replace(/\r$/, "");
      pending = pending.slice(index + 1);
      index = pending.indexOf("\n");
      if (!line.trim()) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        try {
          onError(err, line);
        } catch {
          // A throwing error handler must not break framing of later lines.
        }
        continue;
      }
      try {
        onMessage(parsed, line);
      } catch {
        // A throwing consumer must not break framing of later lines.
      }
    }
  }
  return {
    push(chunk) {
      if (chunk === null || chunk === undefined) return;
      if (typeof chunk === "string") {
        pending += decoder.write(Buffer.from(chunk, "utf8"));
      } else {
        pending += decoder.write(Buffer.from(chunk));
      }
      drain();
    },
    end() {
      pending += decoder.end();
      drain();
    },
  };
}

function normalizeSnapshotInput(snapshot, { folded, bubbleTtlMs, theme }) {
  const snap = isObject(snapshot) ? snapshot : {};
  const out = {
    ...snap,
    folded: folded === true,
    bubbleTtlMs,
    theme,
  };
  if (out.run === undefined && isObject(out.activeRun)) {
    out.run = out.activeRun;
  }
  if (out.lastOutcome === undefined && isObject(out.lastRun)) {
    out.lastOutcome = out.lastRun;
  }
  return out;
}

function makeWriteLine(child) {
  return function writeLine(payload) {
    try {
      const stdin = child?.stdin;
      if (!stdin || stdin.destroyed || stdin.writable === false) return false;
      stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  };
}

function buildToastText(reason) {
  const mapped = formatCapsuleReason(reason);
  if (!mapped) return "Command failed";
  const text = mapped.charAt(0).toUpperCase() + mapped.slice(1);
  return text.slice(0, 140);
}

/**
 * Start the capsule child and wire its stdin/stdout protocol. Resolves to a
 * handle once the binary is resolved and spawned; readiness settles on
 * handle.ready with a bounded timeout and an always-handled rejection so a
 * fire-and-forget caller never sees unhandledRejection.
 *
 * Returned handle: { started, enabled, binary, child, ready, pushSnapshot,
 * pushState, stop, status, state, folded }. `pushSnapshot(snapshot)` (alias
 * `pushState`) accepts either the reducer input shape or a daemon snapshot
 * with activeRun/lastRun and pushes immediately when the view model changes.
 * `stop()` is idempotent and removes every timer and process listener.
 */
export async function startCapsuleBridge({
  enabled = true,
  getState = async () => ({}),
  onCommand = async () => ({ ok: true }),
  spawnImpl = spawn,
  binary = null,
  sourcePath,
  cacheRoot,
  swiftc,
  compile = null,
  run = null,
  env = process.env,
  pollMs = DEFAULT_CAPSULE_OPTIONS.pollMs,
  theme = DEFAULT_CAPSULE_OPTIONS.theme,
  position = DEFAULT_CAPSULE_OPTIONS.position,
  maxWidth = DEFAULT_CAPSULE_OPTIONS.maxWidth,
  bubbleTtlMs = DEFAULT_CAPSULE_OPTIONS.bubbleTtlMs,
  commandDedupeMs = DEFAULT_CAPSULE_OPTIONS.commandDedupeMs,
  now = () => Date.now(),
  setIntervalImpl = globalThis.setInterval,
  clearIntervalImpl = globalThis.clearInterval,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  logger = null,
  noShow = false,
  readyTimeoutMs = READY_TIMEOUT_MS,
  stopGraceMs = STOP_GRACE_MS,
  killGraceMs = KILL_GRACE_MS,
  showAllowDenyOnly = false,
} = {}) {
  const log = (event, meta) => {
    try {
      if (typeof logger === "function") logger(event, meta);
    } catch {
      // Logging is diagnostic only and must never break the bridge.
    }
  };
  if (enabled === false) {
    return {
      started: false,
      enabled: false,
      binary: null,
      child: null,
      ready: Promise.resolve({ ok: false, enabled: false }),
      pushSnapshot: () => null,
      pushState: () => null,
      stop: async () => ({ stopped: true }),
      status: () => ({ running: false, enabled: false, lastExit: null }),
      state: () => null,
      folded: false,
    };
  }

  let resolvedBinary = binary;
  if (!resolvedBinary) {
    const built = ensureCapsuleBinary({
      ...(sourcePath !== undefined ? { sourcePath } : {}),
      ...(cacheRoot !== undefined ? { cacheRoot } : {}),
      ...(swiftc !== undefined ? { swiftc } : {}),
      compile,
      run,
    });
    resolvedBinary = built.binary;
  }

  const childEnv = { ...env };
  if (noShow) childEnv.BRAID_CAPSULE_NO_SHOW = "1";
  const args = [
    "--position",
    String(position),
    "--theme",
    String(theme),
    "--max-width",
    String(maxWidth),
  ];
  const child = spawnImpl(resolvedBinary, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: childEnv,
  });

  let stopped = false;
  let exited = false;
  let lastExit = null;
  let readySettled = false;
  let stopPromise = null;
  let pollInFlight = false;
  let pollTimer = null;
  let readyTimer = null;
  let busyTimer = null;
  let folded = false;
  let lastSnapshot = null;
  let baseViewModel = null;
  let displayedViewModel = null;
  let lastStateJson = "";
  let lastCommandKey = null;
  let lastCommandAt = 0;
  let confirmInFlight = false;
  const stderrRing = [];

  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  // Mark the rejection handled for fire-and-forget callers; awaiting callers
  // still observe it through the same promise.
  ready.catch(() => {});

  const writeLine = makeWriteLine(child);

  function settleReady(ok, payload) {
    if (readySettled) return;
    readySettled = true;
    if (readyTimer) {
      clearTimeoutImpl(readyTimer);
      readyTimer = null;
    }
    if (ok) resolveReady(payload);
    else rejectReady(payload);
  }

  function sendToast(text, tone = "warn") {
    writeLine({
      type: "toast",
      text: clipText(text, 140),
      tone,
    });
  }

  function computeDisplayed(snapshot) {
    const vm = computeCapsuleState(
      normalizeSnapshotInput(snapshot, { folded, bubbleTtlMs, theme }),
    );
    baseViewModel = vm;
    let shown = vm;
    if (confirmInFlight && vm.state === "confirm") {
      shown = {
        ...vm,
        busy: true,
        label: "Confirming...",
        activeButtons: [],
      };
    }
    displayedViewModel = shown;
    return shown;
  }

  function emitState(shown) {
    const json = JSON.stringify(shown);
    if (json === lastStateJson) return;
    lastStateJson = json;
    writeLine({ type: "state", state: shown });
  }

  function pushSnapshot(snapshot) {
    if (stopped || exited) return null;
    lastSnapshot = snapshot;
    const shown = computeDisplayed(snapshot);
    const json = JSON.stringify(shown);
    if (json === lastStateJson) return shown;
    lastStateJson = json;
    writeLine({ type: "state", state: shown });
    return shown;
  }

  function refreshState() {
    if (stopped || exited) return null;
    return pushSnapshot(lastSnapshot ?? {});
  }

  async function refreshFromGetState() {
    if (stopped || exited) return;
    try {
      const snapshot = await getState();
      if (stopped || exited) return;
      pushSnapshot(snapshot);
    } catch (err) {
      log("capsule_get_state_failed", {
        error: String(err?.message ?? err),
      });
    }
  }

  async function pollTick() {
    if (stopped || exited || pollInFlight) return;
    pollInFlight = true;
    try {
      const snapshot = await getState();
      if (stopped || exited) return;
      pushSnapshot(snapshot);
    } catch (err) {
      log("capsule_get_state_failed", {
        error: String(err?.message ?? err),
      });
    } finally {
      pollInFlight = false;
    }
  }

  function startPolling() {
    if (pollTimer || stopped || exited) return;
    void pollTick();
    const intervalMs = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 800;
    pollTimer = setIntervalImpl(() => {
      void pollTick();
    }, intervalMs);
    if (pollTimer && typeof pollTimer.unref === "function") pollTimer.unref();
  }

  function recentDuplicate(cmd, confirmId) {
    const key = `${cmd}:${confirmId ?? ""}`;
    const at = now();
    if (lastCommandKey === key && at - lastCommandAt < commandDedupeMs) {
      return true;
    }
    lastCommandKey = key;
    lastCommandAt = at;
    return false;
  }

  function clearBusyTimer() {
    if (busyTimer) {
      clearTimeoutImpl(busyTimer);
      busyTimer = null;
    }
  }

  function armBusyTimer() {
    clearBusyTimer();
    busyTimer = setTimeoutImpl(() => {
      busyTimer = null;
      if (!confirmInFlight) return;
      confirmInFlight = false;
      log("capsule_confirm_timeout", {});
      refreshFromGetState();
    }, CONFIRM_BUSY_MS);
    if (busyTimer && typeof busyTimer.unref === "function") busyTimer.unref();
  }

  async function handleConfirmCommand(cmd, msg) {
    const currentId =
      baseViewModel && baseViewModel.state === "confirm"
        ? baseViewModel.confirmId
        : null;
    const supplied =
      typeof msg.confirmId === "string" && msg.confirmId.trim()
        ? msg.confirmId.trim()
        : null;
    if (!currentId) {
      log("capsule_stale_confirm", {
        cmd,
        confirmId: supplied,
        current: null,
      });
      void refreshFromGetState();
      return;
    }
    if (supplied !== null && supplied !== currentId) {
      log("capsule_stale_confirm", {
        cmd,
        confirmId: supplied,
        current: currentId,
      });
      void refreshFromGetState();
      return;
    }
    if (confirmInFlight) return;
    if (recentDuplicate(cmd, currentId)) return;
    confirmInFlight = true;
    if (lastSnapshot !== null) {
      computeDisplayed(lastSnapshot);
      emitState(displayedViewModel);
    } else {
      const optimistic = {
        ...(baseViewModel ?? {}),
        busy: true,
        label: "Confirming...",
        activeButtons: [],
      };
      lastStateJson = JSON.stringify({ type: "state", state: optimistic });
      writeLine({ type: "state", state: optimistic });
    }
    armBusyTimer();
    let result;
    try {
      result = await onCommand(cmd, { confirmId: currentId, nowMs: now() });
    } catch (err) {
      log("capsule_command_failed", {
        cmd,
        error: String(err?.message ?? err),
      });
      sendToast("Command failed");
    }
    clearBusyTimer();
    confirmInFlight = false;
    if (stopped || exited) return;
    if (result && result.ok === false) {
      log("capsule_command_failed", {
        cmd,
        reason: result.reason ?? null,
      });
      sendToast(buildToastText(result.reason));
    }
    await refreshFromGetState();
  }

  async function handleOtherCommand(cmd, msg) {
    const supplied =
      typeof msg.confirmId === "string" && msg.confirmId.trim()
        ? msg.confirmId.trim()
        : null;
    if (recentDuplicate(cmd, supplied)) return;
    let result;
    try {
      result = await onCommand(cmd, {
        confirmId: supplied,
        nowMs: now(),
      });
    } catch (err) {
      log("capsule_command_failed", {
        cmd,
        error: String(err?.message ?? err),
      });
      sendToast("Command failed");
      await refreshFromGetState();
      return;
    }
    if (stopped || exited) return;
    if (result && result.ok === false) {
      log("capsule_command_failed", {
        cmd,
        reason: result.reason ?? null,
      });
      sendToast(buildToastText(result.reason));
    }
    await refreshFromGetState();
  }

  function handleCommandMessage(msg) {
    if (stopped || exited) return;
    if (!isObject(msg)) return;
    const cmd = typeof msg.cmd === "string" ? msg.cmd.trim() : "";
    if (!CAPSULE_COMMANDS.includes(cmd)) {
      log("capsule_unknown_command", { cmd });
      sendToast("Unknown command");
      return;
    }
    if (cmd === "fold" || cmd === "unfold") {
      const next = cmd === "fold";
      if (next !== folded) {
        folded = next;
        refreshState();
      }
      return;
    }
    if (cmd === "allow" || cmd === "deny") {
      void handleConfirmCommand(cmd, msg);
      return;
    }
    void handleOtherCommand(cmd, msg);
  }

  const reader = createNdjsonReader(
    (msg) => {
      if (!isObject(msg)) return;
      if (msg.type === "ready") {
        settleReady(true, {
          ok: true,
          pid: child?.pid ?? null,
          policy: typeof msg.policy === "string" ? msg.policy : null,
          noShow: msg.noShow === true,
        });
        startPolling();
        return;
      }
      if (msg.type === "command") {
        handleCommandMessage(msg);
      }
    },
    {
      onError: (err, line) => {
        log("capsule_stdout_malformed", {
          error: String(err?.message ?? err),
          line: clipText(line, STDERR_LINE_CHARS),
        });
      },
    },
  );

  function cleanupTimers() {
    if (pollTimer) {
      clearIntervalImpl(pollTimer);
      pollTimer = null;
    }
    if (busyTimer) {
      clearTimeoutImpl(busyTimer);
      busyTimer = null;
    }
    if (readyTimer) {
      clearTimeoutImpl(readyTimer);
      readyTimer = null;
    }
  }

  function pushStderrLine(raw) {
    const line = clipText(raw, STDERR_LINE_CHARS);
    if (!line) return;
    stderrRing.push(line);
    if (stderrRing.length > STDERR_RING_LINES) stderrRing.shift();
    log("capsule_stderr", { line });
  }

  if (child?.stdin) {
    child.stdin.on("error", (err) => {
      log("capsule_stdin_error", { error: String(err?.message ?? err) });
    });
  }
  let stderrBuf = "";
  if (child?.stderr?.on) {
    child.stderr.on("data", (chunk) => {
      stderrBuf += String(chunk ?? "");
      let index = stderrBuf.indexOf("\n");
      while (index !== -1) {
        const line = stderrBuf.slice(0, index);
        stderrBuf = stderrBuf.slice(index + 1);
        pushStderrLine(line);
        index = stderrBuf.indexOf("\n");
      }
      if (stderrBuf.length > 4000) {
        pushStderrLine(stderrBuf);
        stderrBuf = "";
      }
    });
    child.stderr.on("error", (err) => {
      log("capsule_stderr_error", { error: String(err?.message ?? err) });
    });
  }
  if (child?.stdout?.on) {
    child.stdout.on("data", (chunk) => {
      reader.push(chunk);
    });
    child.stdout.on("error", (err) => {
      log("capsule_stdout_error", { error: String(err?.message ?? err) });
    });
  }

  const onProcessExit = () => {
    try {
      if (!exited) child?.kill?.("SIGKILL");
    } catch {
      // Process teardown is best effort.
    }
  };
  const removeProcessExitGuard = () => {
    try {
      process.removeListener("exit", onProcessExit);
    } catch {
      // Listener already removed.
    }
  };
  const onExit = (code, signal) => {
    exited = true;
    lastExit = { code: code ?? null, signal: signal ?? null, at: now() };
    cleanupTimers();
    if (!readySettled) {
      settleReady(
        false,
        new Error(
          `controller capsule: child exited before ready (code=${
            code ?? "null"
          }, signal=${signal ?? "null"}${
            stderrRing.length ? `, stderr=${stderrRing.join(" | ")}` : ""
          })`,
        ),
      );
    }
    log("capsule_exit", {
      code: code ?? null,
      signal: signal ?? null,
      stderr: stderrRing.join("\n"),
    });
    removeProcessExitGuard();
  };
  if (typeof child?.once === "function") {
    child.once("exit", onExit);
    child.once("error", (err) => {
      log("capsule_spawn_error", { error: String(err?.message ?? err) });
      if (!readySettled) {
        settleReady(
          false,
          new Error(`controller capsule: spawn failed: ${err?.message ?? err}`),
        );
      }
    });
  }

  readyTimer = setTimeoutImpl(() => {
    readyTimer = null;
    if (readySettled || stopped) return;
    settleReady(
      false,
      new Error(
        `controller capsule: no ready line within ${readyTimeoutMs}ms${
          stderrRing.length ? ` (stderr=${stderrRing.join(" | ")})` : ""
        }`,
      ),
    );
    try {
      child?.kill?.("SIGTERM");
    } catch {
      // A dead child needs no signal.
    }
  }, readyTimeoutMs);
  if (readyTimer && typeof readyTimer.unref === "function") readyTimer.unref();

  function waitForExit(ms) {
    if (exited || (child?.exitCode !== null && child?.exitCode !== undefined)) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        if (typeof child?.removeListener === "function") {
          child.removeListener("exit", onExitListener);
        }
        clearTimeoutImpl(timer);
        resolve(value);
      };
      const onExitListener = () => finish(true);
      if (typeof child?.once === "function") {
        child.once("exit", onExitListener);
      }
      const timer = setTimeoutImpl(() => finish(false), ms);
      if (timer && typeof timer.unref === "function") timer.unref();
    });
  }

  process.once("exit", onProcessExit);

  async function stop() {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      stopped = true;
      cleanupTimers();
      removeProcessExitGuard();
      try {
        child?.stdin?.end?.();
      } catch {
        // Stdin may already be closed.
      }
      if (!exited && child?.exitCode == null) {
        const exitedCleanly = await waitForExit(stopGraceMs);
        if (!exitedCleanly && !exited) {
          try {
            child?.kill?.("SIGTERM");
          } catch {
            // Already gone.
          }
          const afterTerm = await waitForExit(killGraceMs);
          if (!afterTerm && !exited) {
            try {
              child?.kill?.("SIGKILL");
            } catch {
              // Already gone.
            }
            await waitForExit(Math.min(50, killGraceMs));
          }
        }
      }
      return { stopped: true };
    })();
    return stopPromise;
  }

  const handle = {
    started: true,
    enabled: true,
    binary: resolvedBinary,
    child,
    ready,
    pushSnapshot,
    pushState: pushSnapshot,
    stop,
    status: () => ({
      running: !exited && !stopped && child?.exitCode == null,
      enabled: true,
      lastExit,
      viewModel: displayedViewModel,
    }),
    state: () => displayedViewModel,
    get folded() {
      return folded;
    },
    showAllowDenyOnly,
  };
  return handle;
}
