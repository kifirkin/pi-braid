/**
 * Close-time gate-row well-formedness: the shell, token, decoration, exit and
 * session-reference predicates a recorded gate row is read by, and the refusal
 * log their failures append to.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { braidDir } from "../../config/braid-paths.js";
import type { CloseGateWellFormednessMode } from "../../config/braid-settings.js";
import { createLogger } from "../../core/logger.js";
import { isDirectory } from "./worker-store.js";
import type { GateRowExpectation, WorkerOutcome } from "./worker-types.js";

const log = createLogger("orchestrator:workers");

// ── Gate-row well-formedness (the close path) ──────────────────────────────
// Four string predicates over each recorded row, none of which reads what the
// command does and none of which re-runs it: (a) the cmd parses under
// `sh -n`; (b) after leading `VAR=x` assignments are stripped, the first token
// resolves to an executable, looked up in the directory the command ran in and
// not in this process's own; (c) the field is the command alone, with no
// top-level decoration by which the recorded exit would belong to another
// command; (d) under a completed close the exit is the one the row declared it
// would produce - zero for a row that expects to pass, non-zero for a row that
// declares itself a falsifier. A failing row is logged, and in enforce mode
// refused; shadow mode is the shipped default. Replay stays the sampler's
// sampled job: nothing here executes a cmd, `sh -n` parses only and
// `command -v` only looks a token up.

/** Predicate letters, in the order the four are evaluated. */
export type GateRowPredicate = "a" | "b" | "c" | "d" | "e";

export interface GateRowViolation {
  predicate: GateRowPredicate;
  detail: string;
}

/** The expectation a raw field declares, or null when it is absent or unreadable. */
export function parseGateRowExpectation(raw: unknown): GateRowExpectation | null {
  return raw === "pass" || raw === "fail" ? raw : null;
}

/**
 * The expectation a recorded row declares, defaulting to `pass`: an absent or
 * unreadable field leaves the row under the old rule rather than inventing one.
 */
export function gateRowExpectation(row: { expect?: unknown }): GateRowExpectation {
  return parseGateRowExpectation(row.expect) ?? "pass";
}

/** True when the row's exit met the expectation the row declares. */
export function gateRowExpectationMet(row: { exit: number; expect?: unknown }): boolean {
  return gateRowExpectation(row) === "fail" ? row.exit !== 0 : row.exit === 0;
}

/** One leading `VAR=value` assignment, quoted value or not. */
const ENV_ASSIGNMENT_RE = /^\s*[A-Za-z_][A-Za-z0-9_]*=(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s]*)(?=\s|$)/;

/**
 * Strip leading env assignments one at a time. A single-assignment regex
 * applied in a loop, rather than one repeated group: the repeated form
 * backtracks over the whole field when it fails to match, and this runs before
 * any row is judged, on a field a caller controls.
 */
function stripLeadingEnvAssignments(cmd: string): string {
  let rest = cmd;
  for (;;) {
    const match = rest.match(ENV_ASSIGNMENT_RE);
    if (!match) return rest;
    rest = rest.slice(match[0].length);
  }
}

/** The first whitespace-delimited token after leading env assignments, or null. */
export function firstCommandToken(cmd: string): string | null {
  const rest = stripLeadingEnvAssignments(cmd).trimStart();
  const token = rest.split(/\s+/, 1)[0];
  return token.length > 0 ? token : null;
}

/** One `sh` look-up outcome: ok, row-fail with the shell's own line, or no shell. */
type ShellCheck = { ok: true } | { ok: false; detail: string } | { unavailable: true };

function runShell(args: string[], cwd?: string): ShellCheck {
  try {
    execFileSync("sh", args, {
      stdio: ["ignore", "ignore", "pipe"],
      encoding: "utf8",
      timeout: 5000,
      ...(cwd === undefined ? {} : { cwd }),
    });
    return { ok: true };
  } catch (error) {
    const e = error as { code?: unknown; status?: unknown; stderr?: unknown };
    if (e.code === "ENOENT") return { unavailable: true };
    if (e.code === "ERR_INVALID_ARG_VALUE") {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, detail: `sh rejected the field (${message})` };
    }
    if (e.status == null) return { unavailable: true };
    const stderr = typeof e.stderr === "string" ? e.stderr : "";
    const line = stderr
      .split("\n")
      .map((candidate) => candidate.trim())
      .find((candidate) => candidate.length > 0);
    return { ok: false, detail: line ?? `sh exited ${String(e.status)}` };
  }
}

/**
 * The (c) instrument: a top-level decoration that makes the field more than
 * the command, so the recorded exit cannot be attributed to what the field
 * names: an unquoted `;` or newline (whatever follows owns the exit), a
 * background `&` (the shell owns it), or a word-starting `#` (the field
 * carries a comment). Quotes, command substitutions and redirections are
 * shell syntax rather than decorations and are skipped, so `2>&1 | tail`,
 * `cd x && npm run ci:check` and a quoted `';'` stay accepted. Returns the
 * decoration found, or null when the field carries none.
 */
export function findTopLevelDecoration(cmd: string): string | null {
  type Frame = "top" | "subst";
  type Quote = "single" | "double" | "backtick";
  const frames: Frame[] = ["top"];
  let quote: Quote | null = null;
  let wordStart = true;

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    const next = cmd[i + 1];

    if (quote === "single") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === "backtick") {
      if (ch === "\\") i++;
      else if (ch === "`") quote = null;
      continue;
    }
    if (quote === "double") {
      if (ch === "\\") i++;
      else if (ch === '"') quote = null;
      else if (ch === "$" && next === "(") {
        frames.push("subst");
        i++;
      } else if (ch === "`") quote = "backtick";
      continue;
    }

    // Unquoted: at the top level, or inside a command substitution.
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "'") {
      quote = "single";
      wordStart = false;
      continue;
    }
    if (ch === '"') {
      quote = "double";
      wordStart = false;
      continue;
    }
    if (ch === "`") {
      quote = "backtick";
      wordStart = false;
      continue;
    }
    if (ch === "$" && next === "(") {
      frames.push("subst");
      i++;
      wordStart = false;
      continue;
    }

    if (frames[frames.length - 1] === "subst") {
      if (ch === "(") frames.push("subst");
      else if (ch === ")") frames.pop();
      continue;
    }

    if (ch === ";") return ";";
    if (ch === "\n") return "newline";
    if (ch === "#" && wordStart) return "comment";
    if (ch === "&") {
      const previous = cmd[i - 1];
      const andAnd = next === "&";
      const redirection = previous === ">" || previous === "<" || next === ">";
      if (!andAnd && !redirection) return "&";
      if (andAnd) i++;
      wordStart = false;
      continue;
    }
    wordStart = ch === " " || ch === "\t";
  }
  return null;
}

/** What a row says about where it ran and what its exit was meant to be. */
export interface GateRowReadOptions {
  /** The expectation the row declared; `pass` when absent. */
  expect?: GateRowExpectation;
  /**
   * The directory the command ran in, so the first token is looked up where
   * the command ran and not in this process's directory. A directory that no
   * longer exists resolves nothing: the look-up falls back to this process's
   * directory, and the message still names the row's own.
   */
  cwd?: string;
}

/**
 * Run the four predicates over one recorded row and return the first
 * violation, or null when the row is well formed. (a)/(b) need `sh`; when the
 * shell cannot be spawned they are left unjudged (the string-only (c) and (d)
 * still run), so a missing instrument cannot fail every row.
 */
export function findGateRowViolation(
  cmd: string,
  exit: number,
  outcome: WorkerOutcome,
  opts: GateRowReadOptions = {},
): GateRowViolation | null {
  const parse = runShell(["-n", "-c", cmd]);
  if ("ok" in parse && !parse.ok) {
    return { predicate: "a", detail: `does not parse under sh -n (${parse.detail})` };
  }
  if ("ok" in parse) {
    const token = firstCommandToken(cmd);
    if (token === null) {
      return { predicate: "b", detail: "no command token after the env prefixes" };
    }
    const resolved = runShell(
      ["-c", 'command -v "$1" >/dev/null 2>&1', "sh", token],
      isDirectory(opts.cwd) ? opts.cwd : undefined,
    );
    if ("ok" in resolved && !resolved.ok) {
      const where = typeof opts.cwd === "string" ? ` in ${opts.cwd}` : "";
      return {
        predicate: "b",
        detail: `first token "${token}" does not resolve to an executable${where}`,
      };
    }
  }
  const decoration = findTopLevelDecoration(cmd);
  if (decoration !== null) {
    return {
      predicate: "c",
      detail: `top-level ${decoration}: not the command alone`,
    };
  }
  if (outcome === "completed" && gateRowExpectation({ expect: opts.expect }) === "fail") {
    // A falsifier is recorded for the exit it produced. One that exits 0 proves
    // nothing about the check it was meant to redden, so that is the violation:
    // the register would otherwise say a control was planted and leave no way
    // to see that it never went red.
    if (exit === 0) {
      return {
        predicate: "d",
        detail:
          "exit 0 recorded under a row expected to fail: a falsifier that passes proves nothing",
      };
    }
  } else if (outcome === "completed" && exit !== 0) {
    return { predicate: "d", detail: `exit ${exit} recorded under a completed outcome` };
  }
  // (e) A row that names a session file is a receipt for a command someone can
  // re-run. A path that does not exist cannot be re-run at all, and a hand-typed
  // near-copy of a real name reads exactly like the real thing: three closes in
  // one day recorded a session path that had never existed, and nothing but the
  // reader noticed. Only `.jsonl` references are read, because that is what a
  // recorded check names; outputs a step writes are not references and are not
  // judged.
  const missing = missingSessionPathIn(cmd);
  if (missing !== null) {
    return {
      predicate: "e",
      detail: `refers to a session file that does not exist: ${missing}`,
    };
  }
  return null;
}

/** Absolute-ish `.jsonl` references in a row that are not on disk. */
function missingSessionPathIn(cmd: string): string | null {
  for (const raw of cmd.split(/\s+/u)) {
    const token = raw.replace(/^["']|["',;)]+$/gu, "");
    if (!token.endsWith(".jsonl")) continue;
    if (!token.includes("/")) continue;
    if (!existsSync(token)) return token;
  }
  return null;
}

/** Where close-gate refusals land: one JSONL line per failing row. */
export function closeGateRefusalLogPath(): string {
  return join(braidDir(), "orchestrator", "close-gate-refusals.jsonl");
}

export interface CloseGateRefusalRecord {
  at: string;
  workerId: string;
  /** Zero-based index into the close's gate evidence rows. */
  row: number;
  predicate: GateRowPredicate;
  cmd: string;
  mode: CloseGateWellFormednessMode;
  outcome: WorkerOutcome;
  detail: string;
}

/** Warned once per process about an unwritable refusal log. */
let _warnedRefusalLogFailure = false;

/**
 * Append one refusal line. Never throws: a failed append warns once and
 * leaves the close's own behavior untouched, so an unwritable braid root
 * cannot refuse a close that shadow mode would have accepted.
 */
export function logCloseGateRefusal(record: CloseGateRefusalRecord): void {
  try {
    const file = closeGateRefusalLogPath();
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    if (_warnedRefusalLogFailure) return;
    _warnedRefusalLogFailure = true;
    const message = error instanceof Error ? error.message : String(error);
    log.warn(`close-gate refusal log not writable; refusals continue unlogged: ${message}`);
  }
}
