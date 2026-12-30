/**
 * Child-process runner for the `subagent` tool. Builds the lean headless pi
 * invocation, streams NDJSON events with bounded memory, enforces the worker
 * timeout and process-group kill, and returns only the distilled result.
 */

import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
  STDERR_TAIL_MAX_CHARS,
  boundSummary,
  createEventAccumulator,
  createNdjsonParser,
  truncateAssistantText,
} from "./protocol.js";
import type { WorkerRunOptions, WorkerRunResult } from "./types.js";

/** The launch-time marker Braid reads to keep a child in the non-seat role. */
export const SUBAGENT_ROLE_ENV = "BRAID_SESSION_ROLE";
const SUBAGENT_ROLE = "worker";

export interface SpawnLike {
  stdout?: {
    on(event: string, listener: (...args: any[]) => void): unknown;
    setEncoding?: (enc: string) => void;
  };
  stderr?: {
    on(event: string, listener: (...args: any[]) => void): unknown;
    setEncoding?: (enc: string) => void;
  };
  on(event: string, listener: (...args: any[]) => void): unknown;
  kill?: (signal?: string) => boolean;
  pid?: number;
}

export interface SubagentRunnerDeps {
  spawnImpl?: (
    command: string,
    args: string[],
    options: {
      cwd: string;
      env: NodeJS.ProcessEnv;
      stdio: ["ignore", "pipe", "pipe"];
      detached: boolean;
      shell: false;
    },
  ) => SpawnLike;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  resolveProviders?: (env: NodeJS.ProcessEnv, home: string) => string | null;
  resolvePi?: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string;
  now?: () => number;
}

export interface WorkerHandle {
  promise: Promise<WorkerRunResult>;
  kill: () => void;
}

export interface BuildPiArgsInput {
  task: string;
  model: string;
  tools: string;
  thinking: string;
  fullExtensions: boolean;
  providersExtension: string | null;
}

/** Build the headless pi argv for a subagent run. */
export function buildPiArgs(input: BuildPiArgsInput): string[] {
  const args = ["--no-session", "--mode", "json"];
  if (!input.fullExtensions) {
    args.push("--no-skills");
    if (input.providersExtension) {
      args.push("--no-extensions", "-e", input.providersExtension);
    }
  }
  args.push(
    "--model",
    input.model,
    "--thinking",
    input.thinking,
    "--tools",
    input.tools,
    input.task,
  );
  return args;
}

export interface BuildInteractivePiArgsInput {
  model: string;
  tools: string;
  thinking: string;
  fullExtensions: boolean;
  providersExtension: string | null;
}

/**
 * Build the argv for an interactive TUI pi in a Herdr pane: the same lean
 * providers runner setup minus `--mode json` and the positional prompt, which
 * arrives later through `herdr agent prompt`.
 */
export function buildInteractivePiArgs(input: BuildInteractivePiArgsInput): string[] {
  const args = ["--no-session"];
  if (!input.fullExtensions) {
    if (input.providersExtension) {
      args.push("--no-extensions", "-e", input.providersExtension);
    }
    args.push("--no-skills");
  }
  args.push("--model", input.model, "--thinking", input.thinking, "--tools", input.tools);
  return args;
}

/** Resolve the lean providers extension without hardcoded home paths. */
export function resolveProvidersExtension(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string | null {
  const candidates: string[] = [];
  const fromEnv = env.BRAID_SUBAGENT_PROVIDERS_EXTENSION;
  if (fromEnv && fromEnv.trim()) candidates.push(fromEnv.trim());
  if (env.PI_CODING_AGENT_DIR && env.PI_CODING_AGENT_DIR.trim()) {
    candidates.push(
      join(env.PI_CODING_AGENT_DIR.trim(), "npm", "node_modules", "pi-braid-providers", "index.ts"),
    );
  }
  if (home) {
    candidates.push(
      join(home, ".pi", "agent", "npm", "node_modules", "pi-braid-providers", "index.ts"),
    );
  }
  // Resolve beside the running pi entry, walking up node_modules ownership.
  let cursor = process.argv[1] ? dirname(process.argv[1]) : "";
  for (let i = 0; cursor && i < 8; i++) {
    candidates.push(join(cursor, "node_modules", "pi-braid-providers", "index.ts"));
    candidates.push(join(cursor, "..", "node_modules", "pi-braid-providers", "index.ts"));
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Locate the pi executable: env override, PATH walk, then bare `pi`. */
export function resolvePiExecutable(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env.BRAID_SUBAGENT_PI_BIN;
  if (override && override.trim()) return override.trim();
  const names = platform === "win32" ? ["pi.cmd", "pi.exe", "pi"] : ["pi"];
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        if (!statSync(candidate).isFile()) continue;
        if (platform !== "win32") accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Not an executable candidate; keep walking PATH.
      }
    }
  }
  return "pi";
}

function buildChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, [SUBAGENT_ROLE_ENV]: SUBAGENT_ROLE };
}

function appendStderrTail(current: string, chunk: string): string {
  const next = current + chunk;
  return next.length > STDERR_TAIL_MAX_CHARS
    ? next.slice(next.length - STDERR_TAIL_MAX_CHARS)
    : next;
}

/**
 * Start one headless pi child. The returned handle exposes the result promise
 * and a kill function the manager calls on session shutdown.
 */
export function startWorkerProcess(
  options: WorkerRunOptions,
  deps: SubagentRunnerDeps = {},
): WorkerHandle {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const now = deps.now ?? Date.now;
  const spawnImpl =
    deps.spawnImpl ?? (spawn as unknown as NonNullable<SubagentRunnerDeps["spawnImpl"]>);
  const providersExtension = options.fullExtensions
    ? null
    : (deps.resolveProviders ?? resolveProvidersExtension)(env, homedir());
  const command = (deps.resolvePi ?? resolvePiExecutable)(env, platform);
  const args = buildPiArgs({
    task: options.task,
    model: options.model,
    tools: options.tools,
    thinking: options.thinking,
    fullExtensions: options.fullExtensions,
    providersExtension,
  });
  const startedAt = now();
  const accumulator = createEventAccumulator();
  const parser = createNdjsonParser((event) => accumulator.push(event));
  let stderrTail = "";
  let timedOut = false;
  let aborted = false;
  let spawnError: string | undefined;
  let settled = false;
  let child: SpawnLike | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const promise = new Promise<WorkerRunResult>((resolve) => {
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      parser.flush();
      const snapshot = accumulator.snapshot();
      const durationMs = Math.max(0, now() - startedAt);
      let status: WorkerRunResult["status"];
      if (timedOut) status = "timeout";
      else if (aborted || spawnError || code !== 0) status = "error";
      else status = "completed";

      const finalText = snapshot.text.trim();
      let text: string;
      if (status === "completed") {
        text = truncateAssistantText(snapshot.text);
      } else if (finalText) {
        text = truncateAssistantText(finalText);
      } else {
        const tail = stderrTail.trim().slice(-800);
        if (status === "timeout") {
          text = `subagent timed out after ${options.timeoutMs}ms${tail ? `:\n${tail}` : ""}`;
        } else if (spawnError) {
          text = `subagent failed to start (${command}): ${spawnError}`;
        } else if (aborted) {
          text = "subagent aborted";
        } else {
          text = `subagent exited with code ${code ?? "unknown"}${tail ? `:\n${tail}` : ""}`;
        }
      }

      const result: WorkerRunResult = {
        taskId: options.taskId,
        status,
        model: options.model,
        exitCode: code,
        durationMs,
        text,
        providersExtension,
        leanProvidersExtension: providersExtension !== null,
        fullExtensions: options.fullExtensions,
      };
      if (snapshot.usage.seen) {
        result.inputTokens = snapshot.usage.inputTokens;
        result.outputTokens = snapshot.usage.outputTokens;
        result.costUsd = snapshot.usage.costUsd;
      }
      resolve(result);
    };

    const killTree = (): void => {
      if (!child) return;
      if (child.pid && platform !== "win32") {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // The process group is already gone; the direct kill below is a fallback.
        }
      }
      try {
        child.kill?.("SIGKILL");
      } catch {
        // The child already exited; nothing left to kill.
      }
    };

    const onAbort = (): void => {
      aborted = true;
      killTree();
    };

    if (options.signal?.aborted) {
      aborted = true;
    } else {
      options.signal?.addEventListener("abort", onAbort, { once: true });
    }

    try {
      child = spawnImpl(command, args, {
        cwd: options.cwd,
        env: buildChildEnv(env),
        stdio: ["ignore", "pipe", "pipe"],
        detached: platform !== "win32",
        shell: false,
      });
    } catch (err) {
      spawnError = err instanceof Error ? err.message : String(err);
      finish(null);
      return;
    }

    const activeChild = child;
    activeChild.stdout?.setEncoding?.("utf8");
    activeChild.stderr?.setEncoding?.("utf8");
    activeChild.stdout?.on("data", (chunk: string | Buffer) => {
      parser.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });
    activeChild.stderr?.on("data", (chunk: string | Buffer) => {
      stderrTail = appendStderrTail(
        stderrTail,
        typeof chunk === "string" ? chunk : chunk.toString("utf8"),
      );
    });
    activeChild.on("error", (err: Error) => {
      spawnError = err.message;
    });
    activeChild.on("close", (code: number | null) => {
      finish(code);
    });

    if (aborted) {
      killTree();
    }

    timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, options.timeoutMs);
  });

  return {
    promise,
    kill: () => {
      if (!child) return;
      if (child.pid && platform !== "win32") {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // The process group is already gone; the direct kill below is a fallback.
        }
      }
      try {
        child.kill?.("SIGKILL");
      } catch {
        // Already exited.
      }
    },
  };
}

export { boundSummary };
