/**
 * Where a domain hands the codemode guard the part of the deny list it owns.
 *
 * The guard is generic on purpose: it can name shells, outbound families and
 * repository writes, because those are tool capabilities, but it cannot say
 * what an action verb does in a domain it does not own. A tool with
 * script-unsafe inputs therefore registers one refusal in a `script-policy.ts`
 * beside the vocabulary it describes, and the guard asks here instead of
 * carrying a copy.
 *
 * Process-global, not module-local: the guard loads from braid's source tree
 * while `pi-braid/lib` resolves to the compiled dist, so the registrar and the
 * reader can be two module instances. See `state/global-state.ts`.
 */

import { getScriptCallPolicies, setScriptCallPolicies } from "../state/global-state.js";

/** A domain's answer: refusal text for an input a script may not reach, or undefined. */
export type ScriptCallRefusal = (input: Record<string, unknown> | undefined) => string | undefined;

/**
 * Register a tool's own refusal. The later registration for a tool wins, which
 * is what a module instance loaded twice means, not a conflict to report.
 */
export function registerScriptCallPolicy(tool: string, refusal: ScriptCallRefusal): void {
  const policies = new Map(getScriptCallPolicies());
  policies.set(tool, refusal);
  setScriptCallPolicies(policies);
}

/** The registered refusal for a tool, or undefined when no domain narrowed it. */
export function scriptCallPolicyRefusal(
  tool: string,
  input: Record<string, unknown> | undefined,
): string | undefined {
  return getScriptCallPolicies().get(tool)?.(input);
}
