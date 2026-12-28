// Detached argv launcher for launch_binary: resolves executables without a
// shell, verifies cwd, races the startup window for early failures and leaves
// surviving processes unref'd and drained without unbounded buffering.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { homedir as osHomedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { validateLaunchBinaryParams } from "./launch-intent.mjs";
import { CLEAN_SHELL_PATH } from "./tools.mjs";

const DEFAULT_MAX_OUTPUT_BYTES = 8192;
const DEFAULT_STARTUP_WINDOW_MS = 1200;
const FALLBACK_CLEAN_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";

function errorDetail(err) {
  return Array.from(String(err?.message ?? err ?? "unknown error"))
    .map((ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? " " : ch))
    .join("")
    .replace(/ +/g, " ")
    .slice(0, 300);
}

export function createLaunchBinaryAdapter({
  spawnImpl = spawn,
  fsImpl = fs,
  pathEnv = undefined,
  homedir = osHomedir(),
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  startupWindowMs = DEFAULT_STARTUP_WINDOW_MS,
} = {}) {
  const searchPath =
    typeof pathEnv === "string"
      ? pathEnv
      : typeof process.env.PATH === "string" && process.env.PATH
        ? process.env.PATH
        : FALLBACK_CLEAN_PATH;
  const defaultHome =
    typeof homedir === "string" && homedir ? homedir : osHomedir();
  const outputLimit =
    Number.isFinite(maxOutputBytes) && maxOutputBytes > 0
      ? Math.floor(maxOutputBytes)
      : DEFAULT_MAX_OUTPUT_BYTES;
  const windowMs =
    Number.isFinite(startupWindowMs) && startupWindowMs >= 0
      ? Math.floor(startupWindowMs)
      : DEFAULT_STARTUP_WINDOW_MS;
  const xOk = fsImpl?.constants?.X_OK ?? 1;

  function executableRealpath(candidate) {
    try {
      const real = fsImpl.realpathSync(candidate);
      const stat = fsImpl.statSync(real);
      if (!stat || !stat.isFile()) return null;
      fsImpl.accessSync(real, xOk);
      return real;
    } catch {
      return null;
    }
  }

  function resolveExecutable(binary, cwd) {
    if (binary.includes("/")) {
      return executableRealpath(resolve(cwd || defaultHome, binary));
    }
    for (const entry of searchPath.split(":")) {
      if (!entry || !isAbsolute(entry)) continue;
      const found = executableRealpath(join(entry, binary));
      if (found) return found;
    }
    return null;
  }

  async function launchBinary(rawParams = {}) {
    const validated = validateLaunchBinaryParams(rawParams);
    if (!validated.ok) {
      return {
        ok: false,
        error: validated.reason,
        detail: validated.detail,
      };
    }
    const { binary, args, cwd } = validated.value;
    const resolvedCwd = cwd || defaultHome;
    if (cwd !== null) {
      try {
        const stat = fsImpl.statSync(cwd);
        if (!stat || !stat.isDirectory()) {
          return { ok: false, error: "launch_cwd_invalid" };
        }
      } catch {
        return { ok: false, error: "launch_cwd_invalid" };
      }
    }

    const realBinaryPath = resolveExecutable(binary, resolvedCwd);
    if (!realBinaryPath) {
      return { ok: false, error: "binary_not_found", binary };
    }

    const env = { PATH: CLEAN_SHELL_PATH, HOME: defaultHome };
    let child;
    try {
      child = spawnImpl(realBinaryPath, args, {
        cwd: resolvedCwd,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        env,
      });
    } catch (err) {
      return {
        ok: false,
        error: "launch_spawn_failed",
        detail: errorDetail(err),
      };
    }

    return new Promise((resolvePromise) => {
      let settled = false;
      let timer = null;
      let stderrText = "";
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.removeListener?.("error", onError);
        child.removeListener?.("exit", onExit);
        child.on("error", onLaterError);
        resolvePromise(result);
      };
      const onDataErr = (chunk) => {
        if (settled) return;
        stderrText = (stderrText + String(chunk)).slice(-outputLimit);
      };
      child.stderr?.on?.("data", onDataErr);

      const onStdoutDrain = () => {};
      timer = setTimeout(() => {
        if (settled) return;
        finish({
          ok: true,
          pid: child.pid,
          running: true,
          binary: realBinaryPath,
          argsCount: args.length,
        });
        child.stderr?.removeListener?.("data", onDataErr);
        child.stdout?.removeListener?.("data", onStdoutDrain);
        child.stdout?.resume?.();
        child.stderr?.resume?.();
        child.stdout?.unref?.();
        child.stderr?.unref?.();
        child.unref?.();
      }, windowMs);

      child.stdout?.on?.("data", onStdoutDrain);

      const onError = (err) => {
        finish({
          ok: false,
          error: "launch_spawn_failed",
          detail: errorDetail(err),
        });
      };
      const onExit = (code) => {
        if (code !== 0) {
          finish({
            ok: false,
            error: "launch_process_exited_early",
            exitCode: Number.isInteger(code) ? code : null,
            stderrTail: stderrText.slice(-1000),
          });
          return;
        }
        finish({
          ok: true,
          pid: child.pid,
          running: false,
          exitCode: 0,
          binary: realBinaryPath,
          argsCount: args.length,
        });
      };
      child.on("error", onError);
      child.on("exit", onExit);
    });
  }

  function onLaterError() {
    // Errors after the startup window are non-fatal for a detached child.
  }

  launchBinary.launchBinary = launchBinary;
  return launchBinary;
}
