/**
 * Which `orchestrate` actions a codemode script may not run.
 *
 * The list lives beside the actions it describes, not in the codemode layer
 * that enforces it: whether an action is script-safe is a fact about what the
 * action does (it ends or lands another agent's work), so a new action lands
 * here with its answer required rather than drifting from a copy somewhere
 * else. The always-on guard consults `orchestrateScriptRefusal`.
 */

/** The tool whose actions this policy bounds. */
export const ORCHESTRATE_TOOL = "orchestrate";

/** Actions that end or land another agent's work. */
const UNSAFE_FROM_SCRIPT: readonly string[] = ["close-worker", "verify-and-merge"];

/** Refusal text for an action a script may not run, or undefined for the rest. */
export function orchestrateScriptRefusal(action: unknown): string | undefined {
  if (typeof action !== "string" || !UNSAFE_FROM_SCRIPT.includes(action)) return undefined;
  return (
    `orchestrate action "${action}" is not reachable from a codemode script: ` +
    "closing a worker or merging its work stays a model-issued call."
  );
}
