/**
 * The pure refusals: everything wrong with a call that can be known before a
 * process starts - the argv shape, shell operators, a shell command string, a
 * glob, the timeout, the cap, and a destructive verb reaching outside the
 * workspace.
 */

import { basename } from "node:path";
import { findWorkspaceEscape } from "../../../lib/tools/workspace-guard.js";
import { MAX_OUTPUT_BYTES, MAX_TIMEOUT_MS, MIN_OUTPUT_BYTES } from "./run-types.js";
import type { RunContext, RunRefusal, RunRequest } from "./run-types.js";

/**
 * Verbs whose operand is destroyed or rewritten. The set is this tool's policy,
 * not the guard's: `git` will bring its own.
 */
export const DESTRUCTIVE_VERBS: ReadonlySet<string> = new Set([
  "rm",
  "mv",
  "dd",
  "chmod",
  "shred",
  "truncate",
]);

/** Programs that take a command string: `-c` makes one of them a shell again. */
const SHELL_PROGRAMS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);

/** Shell operators that only mean something inside a shell. */
const SHELL_OPERATORS = ["&&", "$(", "|", ";", "`"] as const;

/** Longest argument quoted back in a refusal, so the message stays readable. */
const MAX_QUOTED_ARGUMENT = 160;

function quote(text: string): string {
  return text.length > MAX_QUOTED_ARGUMENT ? `${text.slice(0, MAX_QUOTED_ARGUMENT)}...` : text;
}

/**
 * A `*` at a path-segment boundary: the whole element, a leading `*.ext`, a
 * trailing directory wildcard, or a wildcard between two segments. A star
 * inside a word or a pattern is the program's business.
 */
export function isGlobExpression(element: string): boolean {
  if (!element.includes("*")) return false;
  return element.startsWith("*") || element.endsWith("*") || element.includes("/*");
}

/** The first element carrying a shell operator, or null. */
function findShellOperator(argv: readonly string[]): {
  index: number;
  operator: string;
} | null {
  for (let index = 0; index < argv.length; index++) {
    const element = argv[index];
    for (const operator of SHELL_OPERATORS) {
      if (element.includes(operator)) return { index, operator };
    }
  }
  return null;
}

/** Whether a shell program is being handed a command string. */
function isShellCommandString(argv: readonly string[]): boolean {
  if (!SHELL_PROGRAMS.has(basename(argv[0] ?? ""))) return false;
  return argv.slice(1).some((element) => {
    if (element === "--command") return true;
    // A short-flag cluster: -c, -ec, -lc. A long flag (--login) is not one.
    return /^-[A-Za-z]*c[A-Za-z]*$/.test(element);
  });
}

/**
 * Everything wrong with a call that can be known before a process starts: the
 * argv shape, shell operators, a shell command string, a glob, the timeout, the
 * cap, and a destructive verb reaching outside the workspace.
 *
 * Pure. The cwd is already resolved and its existence checked by the caller;
 * the workspace boundary is passed in.
 */
export function findRefusal(request: RunRequest, context: RunContext): RunRefusal | null {
  const { argv } = request;
  const tool = context.toolName ?? "run";
  if (!Array.isArray(argv) || argv.length === 0) {
    return {
      kind: "argv",
      message:
        "refused: argv is required and must be non-empty. Pass the program as argv[0] and one element per argument.",
    };
  }
  if (argv.some((element) => typeof element !== "string" || element === "")) {
    return {
      kind: "argv",
      message:
        "refused: every argv element must be a non-empty string. An empty element cannot be passed to a program.",
    };
  }

  const operator = findShellOperator(argv);
  if (operator) {
    return {
      kind: "metacharacter",
      message:
        `refused: argv[${operator.index}] carries "${operator.operator}". ` +
        `${tool} executes argv directly and never through a shell, so the operator would be a literal argument. ` +
        `Argument: ${quote(argv[operator.index])}`,
    };
  }

  if (isShellCommandString(argv)) {
    return {
      kind: "shell-string",
      message:
        "refused: argv[0] is a shell and argv carries -c, so this is a command string rather than a program call. " +
        `${tool} does not hand commands to a shell. Use bash, or pass the program and its arguments directly.`,
    };
  }

  const glob = argv.slice(1).find(isGlobExpression);
  if (glob !== undefined) {
    return {
      kind: "glob",
      message:
        `refused: "${quote(glob)}" is a glob, and ${tool} does not expand globs. ` +
        "Expand it first with find and pass the matched paths, or run the loop in one codemode script.",
    };
  }

  const timeout = request.timeout_ms;
  if (typeof timeout !== "number" || !Number.isFinite(timeout)) {
    return {
      kind: "timeout",
      message:
        "refused: timeout_ms is required and must be a finite number of milliseconds. " +
        "A call with no timeout can hang the session.",
    };
  }
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_MS) {
    return {
      kind: "timeout",
      message:
        `refused: timeout_ms must be an integer from 1 to ${MAX_TIMEOUT_MS}; got ${timeout}. ` +
        "A call with no timeout can hang the session.",
    };
  }

  if (request.max_output_bytes !== undefined) {
    const cap = request.max_output_bytes;
    if (!Number.isInteger(cap) || cap < MIN_OUTPUT_BYTES || cap > MAX_OUTPUT_BYTES) {
      return {
        kind: "output-cap",
        message: `refused: max_output_bytes must be an integer from ${MIN_OUTPUT_BYTES} to ${MAX_OUTPUT_BYTES}; got ${String(cap)}.`,
      };
    }
  }

  const escape = findWorkspaceEscape({
    verbs: DESTRUCTIVE_VERBS,
    argv,
    cwd: context.cwd,
    workspaceRoot: context.workspaceRoot,
  });
  if (escape) {
    return {
      kind: "destructive-escape",
      message:
        `refused: "${escape.verb}" names "${escape.path}", which resolves to ${escape.resolved}, ` +
        `outside the workspace ${escape.root}. A destructive verb is refused when a path argument leaves the workspace; use bash if that is intended.`,
    };
  }

  return null;
}
