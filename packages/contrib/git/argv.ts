/**
 * The policy half of the `git` tool: which subcommands read, which argument
 * shapes are refused outright, and how a call becomes an argv array.
 *
 * Nothing here starts a process. The executor in `index.ts` adds the spawn and
 * nothing else, so every decision below is testable without git installed.
 *
 * Policy is data: `READ_SUBS`, `READ_ONLY_WITH`, `MUTATING_TOKENS` and
 * `REFUSALS` are exported tables, so a reader and a test consult the same list
 * the tool obeys instead of inferring it from branches.
 *
 * This file is the entry point: the tables live in `argv-policy.ts` and the
 * decision logic in `argv-plan.ts`.
 */

export {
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
export type { RefusalRule } from "./argv-policy.js";

export {
  CLEAN_TREE_EXEMPT_SUBS,
  branchMergedProbeArgv,
  deletedBranchName,
  matchedRefusal,
  needsCleanTree,
  planCall,
  probeShowsBranch,
  requiresWrite,
  resolveCwd,
  resolveMaxOutputBytes,
  resolveTimeoutMs,
} from "./argv-plan.js";
export type { Plan, PlanOptions } from "./argv-plan.js";
