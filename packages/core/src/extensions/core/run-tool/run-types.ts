/**
 * The shared vocabulary of the argv execution core: the timeout and output-cap
 * bounds every tool reads, and the request, context, refusal and capture shapes
 * the parts hand to each other.
 */

import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";

/** setTimeout's own ceiling: a longer timeout cannot be armed. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/** The smallest cap worth reporting a window for. */
export const MIN_OUTPUT_BYTES = 1_024;

/** A cap past the harness's own structured-output budget buys nothing. */
export const MAX_OUTPUT_BYTES = 1_048_576;

/** Per stream, when the call names no cap: the harness's truncation default. */
export const DEFAULT_OUTPUT_BYTES = DEFAULT_MAX_BYTES;

/** A validated `run` call. */
export interface RunRequest {
  argv: string[];
  cwd?: string;
  env?: Record<string, string>;
  /**
   * Text written to the program's stdin, closed after writing. A `Buffer` is
   * written byte for byte: the pipe carries what the caller holds, so a tool
   * that feeds one program into another passes bytes rather than a UTF-8
   * round trip that would replace everything it could not decode.
   */
  stdin?: string | Buffer;
  timeout_ms: number;
  max_output_bytes?: number;
}

/** Why a call never reached a program. */
export interface RunRefusal {
  kind:
    | "argv"
    | "metacharacter"
    | "shell-string"
    | "glob"
    | "timeout"
    | "output-cap"
    | "cwd"
    | "destructive-escape";
  message: string;
}

/** One stream after the cap was applied. */
export interface RunStream {
  /** What the result text shows. */
  text: string;
  /** Bytes the program wrote to this stream. */
  bytes: number;
  /** Bytes the text shows, before the omission marker. */
  shownBytes: number;
  /** Bytes the text does not show. */
  droppedBytes: number;
  /** Whether the cap applied. */
  truncated: boolean;
  /** The file holding the full stream; present when `truncated`. */
  fullTextPath?: string;
}

/** What one call captured, before the cap is applied to either stream. */
export interface RunCapture {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  cwd: string;
  argv: string[];
  /** Present when the child could not be spawned at all. */
  spawnError?: string;
  /** Full stdout, in a file this call owns. */
  stdoutPath: string;
  /** Full stderr, in a file this call owns. */
  stderrPath: string;
  stdoutBytes: number;
  stderrBytes: number;
  /** The capture directory, removed by `discardCapture`. */
  captureDir?: string;
}

/** Where a call runs, and what bounds its destructive verbs. */
export interface RunContext {
  /** Absolute directory the program runs in. */
  cwd: string;
  /** Boundary for the destructive guard. */
  workspaceRoot: string;
  /**
   * The tool a refusal text names. Defaults to `run`: the refusal belongs to
   * whichever tool asked for it, and the argv tools share this module.
   */
  toolName?: string;
}
