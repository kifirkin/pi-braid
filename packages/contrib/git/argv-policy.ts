/**
 * Policy tables for the `git` tool: limits, the read set, mutating tokens,
 * value flags, the refusal rules, and the shell-free invariant.
 *
 * The tables are data so a reader and a test consult the same list the tool
 * obeys; the decision logic and cwd containment live in `argv-plan.ts`.
 */

// ── output and time limits ─────────────────────────────────────────────────

export const DEFAULT_MAX_OUTPUT_BYTES = 65_536;
export const MIN_MAX_OUTPUT_BYTES = 1_024;
export const MAX_MAX_OUTPUT_BYTES = 1_048_576;

export const DEFAULT_TIMEOUT_MS = 30_000;
export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 300_000;

// ── the read set ───────────────────────────────────────────────────────────

/** Subcommands that only read. A call naming one runs without `write`. */
export const READ_SUBS: readonly string[] = [
  "status",
  "log",
  "diff",
  "show",
  "blame",
  "rev-parse",
  "branch",
  "remote",
  "tag",
  "describe",
  "shortlog",
  "ls-files",
  "ls-tree",
  "cat-file",
  "rev-list",
  "merge-base",
  "for-each-ref",
  "name-rev",
  "show-ref",
];

/**
 * A read set entry that reads only in part of its shapes. Present here means
 * the argument list decides; an entry present in the list is a token that
 * proves the read, and its absence makes the call a write.
 */
export const READ_ONLY_WITH: Record<string, readonly string[]> = {
  // `git config user.name x` writes; `git config --get user.name` reads.
  config: ["--get", "--get-all", "--get-regexp", "--list", "-l"],
};

/**
 * A read set entry whose default shape is a question and whose argument carries
 * the answer: any of these tokens turns the call into a write. The `branch`,
 * `tag` and `remote` verbs are the ones an agent reaches for by habit.
 */
export const MUTATING_TOKENS: Record<string, readonly string[]> = {
  branch: [
    "-d",
    "-D",
    "--delete",
    "-m",
    "-M",
    "--move",
    "-c",
    "-C",
    "--copy",
    "-f",
    "--force",
    "-u",
    "--set-upstream-to",
    "--unset-upstream",
    "--edit-description",
    "--track",
    "--no-track",
  ],
  tag: [
    "-d",
    "--delete",
    "-a",
    "--annotate",
    "-f",
    "--force",
    "-s",
    "--sign",
    "-m",
    "-F",
    "-u",
    "--edit",
    "--create-reflog",
  ],
  remote: [
    "add",
    "remove",
    "rm",
    "rename",
    "set-url",
    "set-head",
    "set-branches",
    "prune",
    "update",
  ],
};

/**
 * Flags whose next argument is a value, so that value is not a positional.
 * `git branch --contains HEAD` stays a read; `git branch new-branch` does not.
 */
export const VALUE_FLAGS: Record<string, readonly string[]> = {
  branch: [
    "--contains",
    "--no-contains",
    "--merged",
    "--no-merged",
    "--points-at",
    "--format",
    "--sort",
  ],
  tag: [
    "-l",
    "--list",
    "-n",
    "--contains",
    "--no-contains",
    "--merged",
    "--no-merged",
    "--points-at",
    "--format",
    "--sort",
  ],
  remote: [],
  config: [],
};

// ── the refusal table ──────────────────────────────────────────────────────

/**
 * One row per shape the tool will not run. `requires` is a conjunction of
 * groups and a group is a disjunction of tokens: every group must match for the
 * row to fire. A single-dash short flag matches a cluster too, so `-fdx`
 * satisfies both `-f` and `-d`.
 *
 * `guard: "branch-merged"` names a row whose refusal depends on repository
 * state: the executor settles it with the read-only probe in `BRANCH_MERGED_PROBE`
 * and, when the branch is merged, replans the same call with the row skipped.
 */
export interface RefusalRule {
  readonly id: string;
  readonly sub: string;
  readonly requires: readonly (readonly string[])[];
  readonly guard?: "branch-merged";
  readonly message: string;
}

export const REFUSALS: readonly RefusalRule[] = [
  {
    id: "push-force",
    sub: "push",
    // `--force` and `-f` are one flag in two spellings, so one message serves
    // both; the fixture drives each spelling through it.
    requires: [["--force", "-f"]],
    message:
      "refused: a force-push rewrites a remote branch and the previous tip is " +
      "not recoverable from this side. Run it yourself if that is what you mean.",
  },
  {
    id: "reset-hard",
    sub: "reset",
    requires: [["--hard"]],
    message:
      "refused: `git reset --hard` discards uncommitted work in the worktree. " +
      "Commit or stash it, or run the command yourself.",
  },
  {
    id: "clean-forced-ignored",
    sub: "clean",
    requires: [["-f", "--force"], ["-d"], ["-x"]],
    message:
      "refused: `git clean -fdx` also deletes ignored files and directories, " +
      "which are the ones a build or an editor regenerates and nothing else " +
      "lists. There is no recovery: git never tracked them.",
  },
  {
    id: "clean-forced-directories",
    sub: "clean",
    requires: [["-f", "--force"], ["-d"]],
    message:
      "refused: `git clean -fd` deletes every untracked file and whole " +
      "directories, with nothing in the index or the reflog to restore them " +
      "from. Remove the paths you mean, one at a time.",
  },
  {
    id: "reflog-expire",
    sub: "reflog",
    requires: [["expire"]],
    message:
      "refused: `git reflog expire` removes the recovery path for commits no " +
      "ref points at any more.",
  },
  {
    id: "gc-prune-now",
    sub: "gc",
    requires: [["--prune=now"]],
    message:
      "refused: `git gc --prune=now` deletes unreachable objects immediately, " +
      "instead of after the grace window that makes them recoverable.",
  },
  {
    id: "filter-branch",
    sub: "filter-branch",
    requires: [],
    message:
      "refused: `git filter-branch` rewrites history in place, including refs " +
      "this tool cannot see. Use git-filter-repo as a deliberate migration.",
  },
  {
    id: "filter-repo",
    sub: "filter-repo",
    requires: [],
    message:
      "refused: `git filter-repo` is a repository migration, not an edit; it " +
      "rewrites every ref and leaves the old objects unreachable.",
  },
  {
    id: "branch-delete-unmerged",
    sub: "branch",
    requires: [["-D"]],
    guard: "branch-merged",
    message:
      "refused: `<name>` is not merged into the current branch, so deleting it " +
      "drops the commits only it reaches. Merge it first, or delete it yourself.",
  },
];

/** The read-only probe that settles `guard: "branch-merged"`. */
export const BRANCH_MERGED_PROBE = ["branch", "--merged"] as const;

// ── the shell-free invariant ───────────────────────────────────────────────

/**
 * Characters that mean nothing to the git program and everything to a shell.
 * The tool passes argv elements straight to the process, so an element carrying
 * one of these is almost always a caller still composing a command string, and
 * it is refused rather than reinterpreted.
 */
const SHELL_METACHARACTER = /[|&;`$()<>\n\r]/;

export const SHELL_METACHARACTER_TEXT = "| & ; ` $ ( ) < > or a newline";

/** The first element carrying a shell metacharacter, if any. */
export function findShellMetacharacter(
  sub: string,
  args: readonly string[],
): { element: string; character: string } | null {
  for (const element of [sub, ...args]) {
    const match = SHELL_METACHARACTER.exec(element);
    if (match) return { element, character: match[0] };
  }
  return null;
}
