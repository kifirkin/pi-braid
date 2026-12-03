/**
 * What a codemode script may reach, and what it may not.
 *
 * Pure data plus one function: no pi imports, no session state. The guard
 * hooks (`core/codemode-guard/index.ts`) and the switch (`./index.ts`) both
 * read it, and a test can drive the rules without a session.
 *
 * The list is about capability, not distrust. A nested call has no turn
 * boundary where a human reads what is about to run, so the tools whose effect
 * leaves the machine or ends another agent's work stay model-issued calls,
 * where each one is visible as it runs.
 */

/** The built-in codemode tool's name. */
export const CODEMODE_TOOL = "codemode";

/**
 * Tool names a script may never call.
 *
 * `bash` and `powershell` give a script a shell, which is the surface the
 * sandbox exists to keep out of reach; `run` is the script-safe sibling.
 */
export const DENIED_SCRIPT_TOOLS: readonly string[] = ["bash", "powershell"];

/**
 * Tool-name prefixes a script may never call. Each family is registered by a
 * package braid does not own, so a new member is covered by the prefix: the
 * owner channel (`telegram_*`), pane control (`herdr_*`), and the tunnel
 * clients (`tunnel_*`, `v2raytun_*`).
 */
export const DENIED_SCRIPT_TOOL_PREFIXES: readonly string[] = [
  "telegram_",
  "herdr_",
  "tunnel_",
  "v2raytun_",
];

/** Input shape the deny rules read; the tools' own schemas are wider. */
export type DenyInput = Record<string, unknown> | undefined;

/**
 * The refusal text for a script call, or undefined when the call is allowed.
 *
 * One function for every rule keeps each reason beside its condition.
 */
export function scriptCallRefusal(toolName: string, input: DenyInput): string | undefined {
  const denied =
    DENIED_SCRIPT_TOOLS.includes(toolName) ||
    DENIED_SCRIPT_TOOL_PREFIXES.some((prefix) => toolName.startsWith(prefix));
  if (denied) {
    return (
      `${toolName} is not reachable from a codemode script: ` +
      "outbound, interactive and shell tools stay model-issued calls, where each one is visible as it runs."
    );
  }
  if (toolName === "git" && input?.write === true) {
    return (
      "git with write: true is not reachable from a codemode script: " +
      "a write to the repository stays a model-issued call."
    );
  }
  // Anything narrower is a domain's own answer, registered beside its
  // vocabulary; the guard asks `config/script-call-policy.ts` next.
  return undefined;
}
