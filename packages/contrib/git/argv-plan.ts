/**
 * The plan half of the `git` tool: turns a call into a `Plan`, resolves the
 * limit selectors, and contains `cwd` inside the workspace or `$HOME`.
 *
 * Nothing here starts a process; the executor in `index.ts` adds the spawn.
 * Policy tables and the shell-metacharacter finder come from `argv-policy.ts`.
 */

import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  BRANCH_MERGED_PROBE,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_TIMEOUT_MS,
  MAX_MAX_OUTPUT_BYTES,
  MAX_TIMEOUT_MS,
  MIN_MAX_OUTPUT_BYTES,
  MIN_TIMEOUT_MS,
  MUTATING_TOKENS,
  READ_ONLY_WITH,
  READ_SUBS,
  REFUSALS,
  SHELL_METACHARACTER_TEXT,
  VALUE_FLAGS,
  findShellMetacharacter,
} from "./argv-policy.js";
import type { RefusalRule } from "./argv-policy.js";

// ── inputs ─────────────────────────────────────────────────────────────────

export type Plan =
  | {
      readonly kind: "run";
      readonly argv: string[];
      readonly wrote: boolean;
      readonly cwd: string;
    }
  | {
      readonly kind: "guard";
      readonly code: string;
      readonly message: string;
      readonly branch: string;
    }
  | {
      readonly kind: "refuse";
      readonly code: string;
      readonly message: string;
    };

export interface PlanOptions {
  /** Refusal rows already settled, so a replanned call does not match them again. */
  readonly skipRefusals?: readonly string[];
}

// ── limit resolvers ────────────────────────────────────────────────────────

/**
 * A blank selector arrives as 0 after the framework's own argument conversion,
 * so a `?? default` read cannot tell it from a real zero; both resolvers treat
 * a non-positive or non-finite value as absent and clamp to the hard cap.
 */
export function resolveMaxOutputBytes(raw: unknown): number {
  const value = typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
  if (value <= 0) return DEFAULT_MAX_OUTPUT_BYTES;
  if (value < MIN_MAX_OUTPUT_BYTES) return MIN_MAX_OUTPUT_BYTES;
  if (value > MAX_MAX_OUTPUT_BYTES) return MAX_MAX_OUTPUT_BYTES;
  return Math.floor(value);
}

export function resolveTimeoutMs(raw: unknown): number {
  const value = typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
  if (value <= 0) return DEFAULT_TIMEOUT_MS;
  if (value < MIN_TIMEOUT_MS) return MIN_TIMEOUT_MS;
  if (value > MAX_TIMEOUT_MS) return MAX_TIMEOUT_MS;
  return Math.floor(value);
}

// ── argument inspection ────────────────────────────────────────────────────

/** A single-dash token is a cluster: `-fdx` carries `-f` and `-d`. */
function carriesFlag(args: readonly string[], flag: string): boolean {
  for (const arg of args) {
    if (arg === flag) return true;
    if (
      flag.length === 2 &&
      flag[0] === "-" &&
      arg.length > 2 &&
      arg[0] === "-" &&
      arg[1] !== "-" &&
      arg.slice(1).includes(flag[1])
    ) {
      return true;
    }
  }
  return false;
}

/** Arguments that are values of a preceding `VALUE_FLAGS` entry, not positionals. */
function positionals(sub: string, args: readonly string[]): string[] {
  const valueFlags = VALUE_FLAGS[sub] ?? [];
  const found: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg.startsWith("-")) {
      if (valueFlags.includes(arg)) index++;
      continue;
    }
    found.push(arg);
  }
  return found;
}

/** The rule a call matches, first row wins. */
export function matchedRefusal(
  sub: string,
  args: readonly string[],
  options: PlanOptions = {},
): RefusalRule | null {
  const skip = options.skipRefusals ?? [];
  for (const rule of REFUSALS) {
    if (rule.sub !== sub || skip.includes(rule.id)) continue;
    const fires = rule.requires.every((group) =>
      group.some((token) =>
        token.startsWith("--") || token.length > 2
          ? args.includes(token)
          : carriesFlag(args, token),
      ),
    );
    if (fires) return rule;
  }
  return null;
}

/** The branch a `branch -D <name>` deletes, or null for any other call. */
export function deletedBranchName(args: readonly string[]): string | null {
  return positionals("branch", args)[0] ?? null;
}

/**
 * True when the call needs `write: true`: outside the read set, a read-set entry
 * whose shape mutates, or an argument the subcommand's words do not explain.
 */
export function requiresWrite(sub: string, args: readonly string[]): boolean {
  const readOnlyWith = READ_ONLY_WITH[sub];
  if (readOnlyWith) return !readOnlyWith.some((token) => args.includes(token));
  if (!READ_SUBS.includes(sub)) return true;
  const mutating = MUTATING_TOKENS[sub];
  if (!mutating) return false;
  return (
    mutating.some((token) => carriesFlag(args, token)) ||
    positionals(sub, args).length > 0 ||
    args.some((arg) => mutating.includes(arg))
  );
}

/**
 * The clean-tree gate's policy: subcommands that only record the dirty state in
 * git's own storage are exempt, because they are the way a dirty tree becomes
 * clean. Every other write still needs a clean tree, because that is the state
 * where a tidy-up cannot become someone's lost work.
 */
export const CLEAN_TREE_EXEMPT_SUBS: readonly string[] = ["add", "commit"];

/** True when a write subcommand needs the tree clean before it runs. */
export function needsCleanTree(sub: string): boolean {
  return !CLEAN_TREE_EXEMPT_SUBS.includes(sub);
}

// ── cwd containment ────────────────────────────────────────────────────────

function realpathOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isInside(root: string, path: string): boolean {
  if (path === root) return true;
  const rel = relative(root, path);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * The tree a call may touch: the workspace (`process.cwd()`) or a directory
 * under the caller's own `$HOME`. Anything else is refused with the resolved
 * path, which is the whole diagnosis a `..` escape needs.
 */
export function resolveCwd(
  raw: unknown,
  workspace = process.cwd(),
):
  | { readonly ok: true; readonly cwd: string }
  | { readonly ok: false; readonly message: string } {
  if (raw !== undefined && raw !== null && typeof raw !== "string") {
    return { ok: false, message: `cwd must be a string (got ${typeof raw}).` };
  }
  const requested = typeof raw === "string" && raw.length > 0 ? raw : workspace;
  const cwd = realpathOrResolved(
    isAbsolute(requested) ? requested : join(workspace, requested),
  );
  const roots = [realpathOrResolved(workspace), realpathOrResolved(homedir())];
  const allowed = roots.some((root) => isInside(root, cwd));
  if (!allowed) {
    return {
      ok: false,
      message:
        `cwd resolves to ${cwd}, which is outside the workspace (${roots[0]}) ` +
        `and outside $HOME (${roots[1]}). Point cwd at a directory inside one of them.`,
    };
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (uid !== null && uid !== 0) {
    try {
      const owner = statSync(cwd).uid;
      if (owner !== uid) {
        return {
          ok: false,
          message: `cwd resolves to ${cwd}, which is owned by uid ${owner}, not by this process (uid ${uid}).`,
        };
      }
    } catch {
      // A path that does not exist yet is git's to report, not ours to refuse.
    }
  }
  return { ok: true, cwd };
}

// ── the plan ───────────────────────────────────────────────────────────────

const SUBCOMMAND = /^[a-z][a-z0-9-]*$/;

/**
 * Decide a call: refuse it, ask the executor to settle one guard, or hand back
 * the argv array to run. Every refusal but the branch guard is decided here,
 * before a process exists.
 */
export function planCall(input: unknown, options: PlanOptions = {}): Plan {
  const params = (input ?? {}) as Record<string, unknown>;
  const sub = params.sub;
  if (typeof sub !== "string" || !SUBCOMMAND.test(sub)) {
    return {
      kind: "refuse",
      code: "subcommand-shape",
      message:
        `sub must be a git subcommand word such as "status" or "log" ` +
        `(got ${JSON.stringify(sub)}).`,
    };
  }
  const rawArgs = params.args ?? [];
  if (
    !Array.isArray(rawArgs) ||
    rawArgs.some((arg) => typeof arg !== "string")
  ) {
    return {
      kind: "refuse",
      code: "args-shape",
      message: "args must be an array of strings, one argv element each.",
    };
  }
  const args = rawArgs as string[];
  const write = params.write === true;

  const metacharacter = findShellMetacharacter(sub, args);
  if (metacharacter) {
    return {
      kind: "refuse",
      code: "shell-metacharacter",
      message:
        `refused: the argument ${JSON.stringify(metacharacter.element)} carries the ` +
        `shell metacharacter "${metacharacter.character}". Arguments are passed as an ` +
        `argv array, never joined into a command string, so ${SHELL_METACHARACTER_TEXT} ` +
        `are not allowed in any element. Pass one element per argument.`,
    };
  }

  const rule = matchedRefusal(sub, args, options);
  if (rule) {
    if (rule.guard === "branch-merged") {
      const branch = deletedBranchName(args) ?? "";
      return {
        kind: "guard",
        code: rule.id,
        message: rule.message.replace("<name>", branch || "the branch"),
        branch,
      };
    }
    return {
      kind: "refuse",
      code: rule.id,
      message: `git ${sub}: ${rule.message}`,
    };
  }

  if (sub === "push") {
    if (!write) {
      return {
        kind: "refuse",
        code: "push-needs-write",
        message:
          `refused: git push needs write: true, and no remote is touched without it. ` +
          `Add write: true to the call.`,
      };
    }
    if (positionals(sub, args).length === 0) {
      return {
        kind: "refuse",
        code: "push-needs-remote",
        message:
          `refused: git push needs a named remote. Name it as the first positional ` +
          `argument, as in { sub: "push", args: ["origin", "main"], write: true }.`,
      };
    }
  }

  const wrote = requiresWrite(sub, args);
  if (wrote && !write) {
    return {
      kind: "refuse",
      code: "write-not-granted",
      message:
        `refused: "${sub}" is not a read-only subcommand here, and it changes the ` +
        `repository. Add write: true to the call; a write also needs a clean tree.`,
    };
  }

  const resolved = resolveCwd(params.cwd);
  if (!resolved.ok) {
    return {
      kind: "refuse",
      code: "cwd-outside-workspace",
      message: resolved.message,
    };
  }

  return { kind: "run", argv: [sub, ...args], wrote, cwd: resolved.cwd };
}

/** The probe a `guard` plan needs, as an argv array. */
export const branchMergedProbeArgv = (): string[] => [...BRANCH_MERGED_PROBE];

/** True when `git branch --merged` output lists the named branch. */
export function probeShowsBranch(probeStdout: string, branch: string): boolean {
  return probeStdout
    .split("\n")
    .map((line) => line.trim().replace(/^[*+]\s*/, ""))
    .some((line) => line === branch);
}
