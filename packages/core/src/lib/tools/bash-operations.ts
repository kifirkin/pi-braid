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

type ShellExit = { exitCode: number | null; signalCode: NodeJS.Signals | null };

/**
 * Resolve on the shell's `exit` event, never on stdio `close`: a background
 * job that inherited the pipes can hold them open long after the shell ended.
 */
function waitForExit(child: ChildProcess, onExit: () => void): Promise<ShellExit> {
  return new Promise((resolve, reject) => {
    child.once("exit", (exitCode, signalCode) => {
      onExit();
      resolve({ exitCode, signalCode });
    });
    child.once("error", reject);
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
      const exitPromise = waitForExit(child, () => {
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
        const { exitCode, signalCode } = await exitPromise;
        if (signal?.aborted) {
          throw new Error("aborted");
        }
        // A signal-killed shell has no exit code; use the shell convention so
        // callers do not mistake the termination for a successful command.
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
