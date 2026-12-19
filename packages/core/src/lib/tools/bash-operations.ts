/**
 * Bash process execution for pi's shell tool, with the graceful timeout stop.
 *
 * This mirrors pi's local shell backend (`createLocalShellOperations`) so the
 * bash-cwd override can hand `createBashToolDefinition` a `BashOperations`
 * that differs only in what happens when a timeout fires: instead of a hard
 * group SIGKILL, `stopForeground` sends SIGINT first, gives the foreground a
 * grace window, SIGKILLs the shell, and leaves a background job that ignored
 * SIGINT alive. Everything else (shell resolution, command transport, env,
 * detached group, exit-code mapping, abort, `timeout:<seconds>` error form) is
 * pi's contract.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { access as fsAccess } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { getShellConfig, SHELL_COMMAND_ENV_VAR } from "@earendil-works/pi-coding-agent";
import { stopForeground } from "./process-tree.js";

/** pi's ceiling for a timeout, in milliseconds. */
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;

/**
 * pi's own timeout validation: a non-positive or non-finite value is refused
 * here because custom operations replace the backend that used to refuse it.
 */
function resolveTimeoutMs(timeout: number | undefined): number | undefined {
  if (timeout === undefined) return undefined;
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error("Invalid timeout: must be a finite number of seconds");
  }
  const timeoutMs = timeout * 1000;
  if (timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
  }
  return timeoutMs;
}

/** Hard-kill the group on abort; a failed group call falls back to the pid. */
function killGroupHard(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

/** pi's idle drain after exit: a post-exit chunk re-arms it, a quiet handle releases. */
const EXIT_STDIO_GRACE_MS = 100;

/**
 * Wait for the shell to terminate without hanging on an inherited stdio handle
 * that a background job keeps open. This is pi's `waitForChildProcess`
 * (`@earendil-works/pi-coding-agent` `dist/utils/child-process.js`) copied
 * here because the helper is not on the package's public export surface; like
 * pi's, it returns only the exit code and the caller reads `child.signalCode`
 * itself. Exported so the drain can be unit-tested against a fake child.
 *
 * Node can emit `exit` before the stdout/stderr streams deliver their buffered
 * data, and pi's shell tool stops accepting output the moment `exec` resolves,
 * so resolving on `exit` alone drops the tail of a command's output. After
 * `exit` this waits for both pipes to emit `end` (or `close` finalizes), with
 * a 100 ms idle timer armed at `exit` and re-armed by every post-exit chunk:
 * an actively writing descendant keeps the read going, while a quiet inherited
 * handle releases after the grace elapses. `finalize` destroys both streams and
 * resolves the code. The `onExit` callback flips the caller's flag on the
 * shell's own `exit` event so `stopForeground`'s grace poll observes it.
 */
export function waitForChildProcess(
  child: ChildProcess,
  onExit: () => void,
): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let exited = false;
    let exitCode: number | null = null;
    let postExitTimer: NodeJS.Timeout | undefined;
    let stdoutEnded = child.stdout === null;
    let stderrEnded = child.stderr === null;
    const cleanup = () => {
      if (postExitTimer) {
        clearTimeout(postExitTimer);
        postExitTimer = undefined;
      }
      child.removeListener("error", onError);
      child.removeListener("exit", onExitEvent);
      child.removeListener("close", onClose);
      child.stdout?.removeListener("end", onStdoutEnd);
      child.stderr?.removeListener("end", onStderrEnd);
      child.stdout?.removeListener("data", onData);
      child.stderr?.removeListener("data", onData);
    };
    const finalize = (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(code);
    };
    const maybeFinalizeAfterExit = () => {
      if (!exited || settled) return;
      if (stdoutEnded && stderrEnded) finalize(exitCode);
    };
    const armIdleTimer = () => {
      if (postExitTimer) clearTimeout(postExitTimer);
      postExitTimer = setTimeout(() => finalize(exitCode), EXIT_STDIO_GRACE_MS);
    };
    const onData = () => {
      // Output is still arriving after exit; defer finalizing so the tail is
      // not destroyed mid-write.
      if (exited && !settled) armIdleTimer();
    };
    const onStdoutEnd = () => {
      stdoutEnded = true;
      maybeFinalizeAfterExit();
    };
    const onStderrEnd = () => {
      stderrEnded = true;
      maybeFinalizeAfterExit();
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onExitEvent = (code: number | null) => {
      exited = true;
      exitCode = code;
      onExit();
      maybeFinalizeAfterExit();
      if (!settled) armIdleTimer();
    };
    const onClose = (code: number | null) => {
      finalize(code);
    };
    child.stdout?.once("end", onStdoutEnd);
    child.stderr?.once("end", onStderrEnd);
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExitEvent);
    child.once("close", onClose);
  });
}

export interface BashOperationsOptions {
  /** Milliseconds between SIGINT and SIGKILL for a timed-out foreground. */
  graceMs?: number;
}

/**
 * `BashOperations` built on pi's local shell contract with the graceful stop.
 * A timed-out call rejects with `Error("timeout:" + timeout)` after the stop
 * ladder has run; aborting the signal hard-kills the group and throws
 * `Error("aborted")`.
 */
export function createBashOperations(options: BashOperationsOptions = {}): BashOperations {
  const graceMs = options.graceMs;
  return {
    exec: async (command, cwd, { onData, signal, timeout, env }) => {
      const timeoutMs = resolveTimeoutMs(timeout);
      if (signal?.aborted) {
        throw new Error("aborted");
      }
      const shellConfig = getShellConfig();
      try {
        await fsAccess(cwd, constants.F_OK);
      } catch {
        throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
      }
      const transport = shellConfig.commandTransport ?? "argv";
      const commandFromStdin = transport === "stdin";
      // pi's shell tool always passes its own `getShellEnv()` result as `env`;
      // that helper is not on the package's public surface, so a direct caller
      // with no env falls back to this process's environment.
      const shellEnv = env ?? { ...process.env };
      const child = spawn(
        shellConfig.shell,
        transport === "argv" ? [...shellConfig.args, command] : shellConfig.args,
        {
          cwd,
          detached: process.platform !== "win32",
          env: transport === "env" ? { ...shellEnv, [SHELL_COMMAND_ENV_VAR]: command } : shellEnv,
          stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      );
      if (commandFromStdin) {
        child.stdin?.on("error", () => {});
        child.stdin?.end(command);
      }
      let exited = false;
      const exitPromise = waitForChildProcess(child, () => {
        exited = true;
      });
      let timedOut = false;
      let timeoutHandle: NodeJS.Timeout | undefined;
      let stopping: Promise<void> | undefined;
      const onAbort = () => {
        if (child.pid !== undefined) killGroupHard(child.pid);
      };
      try {
        if (timeoutMs !== undefined) {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            if (child.pid !== undefined) {
              stopping = stopForeground(child.pid, { graceMs, exited: () => exited });
            }
          }, timeoutMs);
        }
        child.stdout?.on("data", onData);
        child.stderr?.on("data", onData);
        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }
        const exitCode = await exitPromise;
        if (signal?.aborted) {
          throw new Error("aborted");
        }
        // A signal-killed shell has no exit code; use the shell convention so
        // callers do not mistake the termination for a successful command.
        const signalCode = child.signalCode;
        const resolvedExitCode =
          exitCode ?? (signalCode ? 128 + (osConstants.signals[signalCode] ?? 0) : 1);
        if (timedOut) {
          if (stopping) await stopping;
          throw new Error(`timeout:${timeout}`);
        }
        return { exitCode: resolvedExitCode };
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (signal) signal.removeEventListener("abort", onAbort);
      }
    },
  };
}
