/**
 * The execution core of the `run` tool: one program and its argv, no shell.
 *
 * What this module refuses is what a shell would have interpreted:
 *   - the five operators that make a command string a program (`|`, `&&`, `;`,
 *     a backtick, `$(`);
 *   - a shell invoked with a command string (`sh -c ...`), which is the same
 *     thing in a different spelling;
 *   - a glob at a path-segment boundary (`*.md`, `src/*`), because the caller
 *     passed an expression where a program expects a path.
 * A `*` inside an argument (a sed quantifier, a grep `--include` filter) is
 * not a boundary and is left to the program, which is where such a pattern
 * belongs.
 *
 * What it does not do is as load-bearing: no TTY, no shell profile, no glob
 * expansion, no environment invention. The child gets the caller's environment,
 * a stdin that ends (or the text the caller supplied), and stdout/stderr to
 * files so the bytes are exact and the memory is bounded. Both streams are
 * returned separately; each is capped, and the dropped bytes and the file that
 * holds the rest are named rather than dropped silently.
 */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getOffloadFilePath } from "../../../lib/config/braid-paths.js";
import { statSize } from "./run-stream.js";
import type { RunCapture, RunContext, RunRequest } from "./run-types.js";

export {
  DEFAULT_OUTPUT_BYTES,
  MAX_OUTPUT_BYTES,
  MAX_TIMEOUT_MS,
  MIN_OUTPUT_BYTES,
} from "./run-types.js";
export type { RunCapture, RunContext, RunRefusal, RunRequest, RunStream } from "./run-types.js";
export { DESTRUCTIVE_VERBS, findRefusal, isGlobExpression } from "./run-refusal.js";
export { boundStream, describeStream } from "./run-stream.js";
export type { StreamDetails } from "./run-stream.js";

/** Kill the child's process group, falling back to the child alone. */
function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // The group is already gone, or the child never led one; fall through to
      // the direct kill so a single process is still terminated.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // The child exited between the timeout firing and this call; the exit
    // event already carries the result, so there is nothing left to stop.
  }
}

/**
 * Run one program. The caller has already refused the shapes that never reach a
 * program (see `findRefusal`) and resolved `context.cwd`.
 *
 * The child is spawned detached on POSIX so the timeout and an aborted tool call
 * kill the whole tree, not only the leader; stdout and stderr are files rather
 * than pipes, so a grandchild cannot hold the result open after the program
 * exits, and the capture is byte-exact without buffering the stream in memory.
 */
export async function executeArgv(
  request: RunRequest,
  context: RunContext,
  signal?: AbortSignal,
): Promise<RunCapture> {
  const cwd = resolve(context.cwd);
  const dir = mkdtempSync(join(tmpdir(), "pi-run-"));
  const stdoutPath = join(dir, "stdout");
  const stderrPath = join(dir, "stderr");

  let child: ChildProcess;
  const startedAt = performance.now();
  let stdoutFd: number | undefined;
  let stderrFd: number | undefined;
  try {
    stdoutFd = openSync(stdoutPath, "w");
    stderrFd = openSync(stderrPath, "w");
    child = spawn(request.argv[0], request.argv.slice(1), {
      cwd,
      env: { ...process.env, ...(request.env ?? {}) },
      // shell: false is the default; it is written out because "no shell" is
      // this tool's contract, not an inherited default a refactor could flip.
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: [request.stdin === undefined ? "ignore" : "pipe", stdoutFd, stderrFd],
    });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  } finally {
    if (stdoutFd !== undefined) closeSync(stdoutFd);
    if (stderrFd !== undefined) closeSync(stderrFd);
  }

  let timedOut = false;
  let aborted = false;
  let spawnError: string | undefined;

  const exit = new Promise<{ code: number | null; signal: string | null }>((settle) => {
    let done = false;
    const finish = (code: number | null, killed: string | null) => {
      if (done) return;
      done = true;
      settle({ code, signal: killed });
    };
    child.once("exit", (code, killed) => finish(code, killed));
    child.once("error", (error) => {
      spawnError = `${(error as NodeJS.ErrnoException).code ?? "spawn"}: ${error.message}`;
      finish(null, null);
    });
  });

  const onAbort = () => {
    aborted = true;
    killTree(child);
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  if (child.stdin) {
    child.stdin.on("error", () => {
      // A program may exit before reading its stdin; the write failure is then
      // the program's answer, reported through its exit code, not a tool error.
    });
    child.stdin.end(request.stdin ?? "");
  }

  const timer = setTimeout(() => {
    timedOut = true;
    killTree(child);
  }, request.timeout_ms);

  // The timer and the abort listener belong to the wait, not to the call: they
  // are released when the wait settles, whichever way it settles.
  const result = await exit.finally(() => {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  });

  return {
    exitCode: result.code,
    signal: result.signal,
    timedOut,
    aborted,
    durationMs: Math.round(performance.now() - startedAt),
    cwd,
    argv: request.argv,
    ...(spawnError === undefined ? {} : { spawnError }),
    stdoutPath,
    stderrPath,
    stdoutBytes: spawnError === undefined ? statSize(stdoutPath) : 0,
    stderrBytes: statSize(stderrPath),
    captureDir: dir,
  };
}

/**
 * Whether this capture is a tool failure, and so the result's error flag.
 *
 * A program that ran and returned a status is a result, whatever that status
 * is: a failing test suite is a common reason to reach for these tools, and the
 * caller reads it from the exit line and the streams. A tool failure is the
 * tool not delivering a status of its own - it never started (spawn error), it
 * never finished (timeout, abort), or something outside it ended the process (a
 * signal). The rule lives here because the four faces of it drifted while it was
 * copied: `run`, `filter`, `sink` and `feed` all read a `RunCapture`, and this is
 * the only place that decides what it means.
 */
export function isToolFailure(capture: RunCapture): boolean {
  return (
    capture.spawnError !== undefined ||
    capture.timedOut ||
    capture.aborted ||
    capture.signal !== null
  );
}

/** Remove the capture directory after the caller has offloaded what it needs. */
export function discardCapture(capture: RunCapture): void {
  if (capture.captureDir) {
    rmSync(capture.captureDir, { recursive: true, force: true });
  }
}

/** The capture file for one stream, while the capture directory still exists. */
export function capturePathFor(capture: RunCapture, stream: "stdout" | "stderr"): string {
  return stream === "stdout" ? capture.stdoutPath : capture.stderrPath;
}

/**
 * Copy a stream that outgrew its cap to the offload path the result names.
 *
 * Naming and placement belong to `getOffloadFilePath`; this function is the
 * copy and the fallback, shared by every argv tool so no second tool invents a
 * naming scheme. The capture itself is not moved: when the copy fails, the
 * source is still the only copy and the caller names it.
 */
export function offloadText(
  source: string,
  sessionId: string,
  toolCallId: string,
  label: string,
): string | undefined {
  const target = getOffloadFilePath(sessionId, toolCallId, label);
  try {
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    return target;
  } catch {
    return undefined;
  }
}
