/**
 * Herdr CLI adapter for interactive subagent panes. Runs the `herdr` binary
 * with argv (no shell), parses the JSON envelope (`{result}` / `{error}`),
 * and bounds pane reads without leaking environment values.
 */

import { execFile } from "node:child_process";

export interface HerdrExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut?: boolean;
  signal?: string | null;
}

export interface HerdrExecOptions {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type HerdrExecutor = (
  args: string[],
  options?: HerdrExecOptions,
) => Promise<HerdrExecResult>;

export interface HerdrAgentInfo {
  name?: string;
  agent?: string;
  display_agent?: string;
  agent_status?: string;
  pane_id?: string;
  workspace_id?: string;
  tab_id?: string;
  focused?: boolean;
  cwd?: string;
  title?: string;
  [key: string]: unknown;
}

export interface HerdrEnvelope<T = unknown> {
  result?: T;
  error?: { code?: string; message?: string };
}

export class HerdrError extends Error {
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = "HerdrError";
    if (code) this.code = code;
  }
}

export const MAX_HERDR_READ_LINES = 2000;
export const MAX_HERDR_READ_BYTES = 50 * 1024;

/** Resolve the herdr executable: explicit env override, otherwise PATH lookup. */
export function resolveHerdrBinary(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.BRAID_HERDR_BIN;
  if (override && override.trim()) return override.trim();
  return "herdr";
}

function parseErrorEnvelope(text: string): { code?: string; message?: string } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const value = JSON.parse(trimmed) as HerdrEnvelope;
    if (value && typeof value === "object" && value.error) {
      return {
        ...(value.error.code ? { code: value.error.code } : {}),
        ...(value.error.message ? { message: value.error.message } : {}),
      };
    }
  } catch {
    // Not a JSON envelope; callers use the raw stderr/stdout text.
  }
  return null;
}

/** Default executor backed by `node:child_process.execFile` (never a shell). */
export const defaultExecHerdr: HerdrExecutor = (args, options = {}) =>
  new Promise<HerdrExecResult>((resolve, reject) => {
    const env = options.env ?? process.env;
    const binary = resolveHerdrBinary(env);
    const timeoutMs = options.timeoutMs ?? 30_000;
    try {
      const child = execFile(
        binary,
        args,
        {
          env,
          encoding: "utf8",
          timeout: timeoutMs,
          killSignal: "SIGKILL",
          maxBuffer: 16 * 1024 * 1024,
          ...(options.signal ? { signal: options.signal } : {}),
        },
        (error, stdout, stderr) => {
          const out = typeof stdout === "string" ? stdout : String(stdout ?? "");
          const errOut = typeof stderr === "string" ? stderr : String(stderr ?? "");
          if (!error) {
            resolve({ stdout: out, stderr: errOut, code: 0 });
            return;
          }
          const nodeError = error as NodeJS.ErrnoException & {
            code?: string | number;
            killed?: boolean;
            signal?: string | null;
          };
          if (nodeError.code === "ENOENT") {
            reject(new Error(`herdr executable not found: ${binary}`));
            return;
          }
          const code = typeof nodeError.code === "number" ? nodeError.code : null;
          const timedOut = nodeError.killed === true;
          resolve({
            stdout: out,
            stderr: errOut,
            code,
            ...(timedOut ? { timedOut: true } : {}),
            ...(nodeError.signal ? { signal: nodeError.signal } : {}),
          });
        },
      );
      child.on("error", (err: Error) => {
        reject(err);
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });

/** Execute and throw a clear HerdrError on timeout, non-zero exit or envelope error. */
export async function runHerdr(
  exec: HerdrExecutor,
  args: string[],
  options: HerdrExecOptions = {},
): Promise<HerdrExecResult> {
  let result: HerdrExecResult;
  try {
    result = await exec(args, options);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new HerdrError(message);
  }
  if (result.timedOut) {
    throw new HerdrError(`herdr ${args[0] ?? ""} timed out`, "timeout");
  }
  if (result.code !== 0) {
    const parsed = parseErrorEnvelope(result.stderr) ?? parseErrorEnvelope(result.stdout);
    if (parsed) {
      throw new HerdrError(
        parsed.message || parsed.code || `herdr ${args[0] ?? ""} failed`,
        parsed.code,
      );
    }
    const detail = result.stderr.trim() || result.stdout.trim();
    throw new HerdrError(
      detail || `herdr ${args[0] ?? ""} failed with exit code ${result.code ?? "unknown"}`,
    );
  }
  return result;
}

/** Execute and parse the `{result}` envelope; envelope `error` throws. */
export async function runHerdrJson<T = unknown>(
  exec: HerdrExecutor,
  args: string[],
  options: HerdrExecOptions = {},
): Promise<HerdrEnvelope<T>> {
  const result = await runHerdr(exec, args, options);
  const stdout = result.stdout.trim();
  if (!stdout) {
    throw new HerdrError(`herdr ${args[0] ?? ""} returned no JSON output`);
  }
  let parsed: HerdrEnvelope<T>;
  try {
    parsed = JSON.parse(stdout) as HerdrEnvelope<T>;
  } catch {
    throw new HerdrError(`herdr ${args[0] ?? ""} returned non-JSON output`);
  }
  if (parsed && typeof parsed === "object" && parsed.error) {
    throw new HerdrError(
      parsed.error.message || parsed.error.code || `herdr ${args[0] ?? ""} failed`,
      parsed.error.code,
    );
  }
  return parsed;
}

/** Execute a text-output command (for example `agent read`). */
export async function runHerdrText(
  exec: HerdrExecutor,
  args: string[],
  options: HerdrExecOptions = {},
): Promise<string> {
  const result = await runHerdr(exec, args, options);
  return result.stdout;
}

export interface TruncatedOutput {
  text: string;
  truncated: boolean;
  totalLines: number;
  outputLines: number;
}

/** Bound pane output to the repo's tail-truncation limits (2000 lines / 50KB). */
export function truncateHerdrOutput(
  output: string,
  maxLines: number = MAX_HERDR_READ_LINES,
  maxBytes: number = MAX_HERDR_READ_BYTES,
): TruncatedOutput {
  const allLines = output.split("\n");
  const totalLines = allLines.length;
  let lines = allLines;
  let cutLines = false;
  if (lines.length > maxLines) {
    lines = lines.slice(lines.length - maxLines);
    cutLines = true;
  }
  let text = lines.join("\n");
  let cutBytes = false;
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    const buffer = Buffer.from(text, "utf8");
    text = buffer.subarray(buffer.length - maxBytes).toString("utf8");
    cutBytes = true;
  }
  if (!cutLines && !cutBytes) {
    return { text: output, truncated: false, totalLines, outputLines: totalLines };
  }
  const outputLines = text.split("\n").length;
  const marker = `[Showing last ${outputLines} of ${totalLines} lines${
    cutBytes ? ", output truncated to 50KB" : ""
  }]\n`;
  return { text: marker + text, truncated: true, totalLines, outputLines };
}

/** True when a Herdr error says the target pane or agent is already gone. */
export function isHerdrNotFoundError(err: unknown): boolean {
  const code = err instanceof HerdrError ? (err.code ?? "") : "";
  const message = err instanceof Error ? err.message : String(err);
  return /not[_ ]found|no such|already closed|unknown (agent|pane)|does not exist/i.test(
    `${code} ${message}`,
  );
}
