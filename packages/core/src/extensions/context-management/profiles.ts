/**
 * Context Management profiles and role default.
 *
 * Owns the named profile table (`PROFILES`), the role family table
 * (`ROLE_FAMILY`), the resolution, apply and assertion functions over the
 * active tool set, and the discovery-tool guard (`ensureDiscoveryTool`). The
 * session's current profile and role live in `./state.js`.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../lib/core/logger.js";
import { readGlobalEnabledTools } from "../../lib/config/per-tool-settings.js";
import { currentProfile, currentRole, setCurrentProfile, setCurrentRole } from "./state.js";

const log = createLogger("context-management");

/**
 * Each profile is a named set of tool names.
 * Tools not in the set are deactivated until the profile is switched.
 *
 * Design principle: each profile includes ~12 tools that are essential for
 * the task category. Tools outside the profile are still registered but
 * hidden from the agent's system prompt until re-enabled.
 */
const PROFILES: Record<string, string[]> = {
  /**
   * lean — general-purpose coding with reasoning support.
   * Covers file ops, search, shell, reasoning, verification, and memory.
   */
  lean: [
    // Must be in every profile: the switch itself (a profile without it locks
    // the agent out of switching) and the discovery tool the deferred tools
    // are unreachable without.
    "set_tool_profile",
    "tool_search",
    // file ops
    "read",
    "subagent",
    "subagent_control",
    "edit",
    "write",
    // search & shell
    "bash",
    "run",
    "grep",
    "find",
    "ls",
    // reasoning & verification
    "think",
    "verify",
    "finalize",
    // session state
    "scratchpad",
    "memory",
  ],

  /**
   * research — information gathering and exploration.
   * Adds web fetch, batch fetch, and memory retrieval while keeping
   * file search and reasoning core.
   */
  research: [
    // Must be in every profile: the switch itself (a profile without it locks
    // the agent out of switching) and the discovery tool the deferred tools
    // are unreachable without.
    "set_tool_profile",
    "tool_search",
    "read",
    "subagent",
    "subagent_control",
    "fetch_content",
    "grep",
    "find",
    "ls",
    "bash",
    "run",
    "think",
    "memory",
    "scratchpad",
    "verify",
  ],

  /**
   * debugging — finding and fixing bugs.
   * Adds hypothesize, explore_paths, conflict_qa for diagnostic workflows.
   * Keeps write/edit for fixes.
   */
  debugging: [
    // Must be in every profile: the switch itself (a profile without it locks
    // the agent out of switching) and the discovery tool the deferred tools
    // are unreachable without.
    "set_tool_profile",
    "tool_search",
    "read",
    "subagent",
    "subagent_control",
    "edit",
    "write",
    "bash",
    "run",
    "grep",
    "find",
    "ls",
    "think",
    "hypothesize",
    "explore_paths",
    "verify",
    "conflict_qa",
  ],

  /**
   * browser — web browsing and UI testing.
   * Includes browser automation tools, describe_image for screenshots,
   * and fetch_content for page source inspection.
   */
  browser: [
    // Must be in every profile: the switch itself (a profile without it locks
    // the agent out of switching) and the discovery tool the deferred tools
    // are unreachable without.
    "set_tool_profile",
    "tool_search",
    "browser_navigate",
    "browser_snapshot",
    "browser_eval",
    "browser_screenshot",
    "read",
    "subagent",
    "subagent_control",
    "bash",
    "run",
    "think",
    "describe_image",
    "fetch_content",
    "verify",
  ],

  /**
   * deep — deep code analysis and modification.
   * Adds codebase (dependency graph), file_diff (comparison),
   * and workspace_snapshot for working with complex code changes.
   */
  deep: [
    // Must be in every profile: the switch itself (a profile without it locks
    // the agent out of switching) and the discovery tool the deferred tools
    // are unreachable without.
    "set_tool_profile",
    "tool_search",
    "read",
    "subagent",
    "subagent_control",
    "edit",
    "write",
    "bash",
    "run",
    "grep",
    "find",
    "ls",
    "think",
    "verify",
    "codebase",
    "file_diff",
    "scratchpad",
  ],
};

const PROFILE_NAMES = Object.keys(PROFILES);

/**
 * The escape-hatch profile: every registered tool, declared.
 *
 * It is not a static entry in `PROFILES` because its membership is whatever
 * the registry holds in this install; `resolveProfile` derives it the same
 * way `applyFullProfile` does.
 */
const FULL_PROFILE = "full";

/**
 * The role default: the tools each role declares at session start.
 *
 * The role profile is additive - it declares the role's family on top of the
 * born set and never removes a tool, because `tool_search` filters its
 * candidates by exposure and cannot find a direct tool again once it is
 * inactive.
 *
 * Deferred tools are the bulk of the family: the lists are read from the
 * toolset adoption census over real sessions, not chosen, so a name under
 * `seat` is a tool the seat called and the dispatched role never did. The
 * dispatched role keeps those one search away instead of carrying their
 * declarations on every request. Born-visible tools whose contract must
 * survive a sibling's `setActiveTools` call (`subagent`) are listed too, so
 * the additive assertion restores them. There is no entry for the other role
 * on purpose - every tool it called is declared by its registration, and it
 * needs no deferred family to start work. The role itself is published by the
 * layer that owns the launch marker; absent means the default role.
 */
const ROLE_FAMILY: Record<string, string[]> = {
  seat: [
    // dispatch: the seat's own protocol
    "orchestrate",
    // delegation: born-visible, re-asserted so no narrowed sibling set hides it
    "subagent",
    "subagent_control",
    // reasoning and verification the seat runs on
    "think",
    "verify",
    // self-observation and introspection
    "ring_health",
    "prompt_inspect",
    "system_info",
    "session_health",
    "health_maintenance",
    // waiting
    "sleep",
  ],
};

/**
 * The tools of `profileName` that the registry currently holds.
 *
 * A profile may name a tool whose extension is not loaded in this install;
 * pi-core drops unknown names from setActiveTools() silently, so resolving
 * here keeps the applied set and the reported set the same thing.
 */
function resolveProfile(pi: ExtensionAPI, profileName: string): string[] {
  if (profileName === FULL_PROFILE) return pi.getAllTools().map((t) => t.name);
  const tools = PROFILES[profileName];
  if (!tools) {
    throw new Error(
      `Unknown tool profile: "${profileName}". Available: ${[...PROFILE_NAMES, FULL_PROFILE].join(", ")}`,
    );
  }
  const registered = new Set(pi.getAllTools().map((t) => t.name));
  return tools.filter((name) => registered.has(name));
}

/**
 * Apply a tool profile by calling pi.setActiveTools().
 * Returns the list of tools that were activated.
 */
function applyProfile(pi: ExtensionAPI, profileName: string): string[] {
  const tools = resolveProfile(pi, profileName);

  pi.setActiveTools(tools);
  setCurrentProfile(profileName);
  setCurrentRole(null);
  log.info(`[context-management] switched to profile "${profileName}" (${tools.length} tools)`);
  log.debug(`[context-management] active tools: ${tools.join(", ")}`);

  return tools;
}

/** The registered names of a role's deferred family. */
function resolveRole(pi: ExtensionAPI, role: string): string[] {
  const registered = new Set(pi.getAllTools().map((t) => t.name));
  return (ROLE_FAMILY[role] ?? []).filter((name) => registered.has(name));
}

/**
 * Apply the role default.
 *
 * Additive: the born set is the input and only the role's missing names are
 * appended. That is why it is safe to re-assert - a tool the agent loaded
 * through `tool_search` is never taken away again - and why it never removes
 * a direct tool.
 *
 * Returns the names it added.
 */
function applyRole(pi: ExtensionAPI, role: string): string[] {
  const base = [...(pi.getActiveTools() ?? [])];
  const added: string[] = [];
  for (const name of resolveRole(pi, role)) {
    if (!base.includes(name)) {
      base.push(name);
      added.push(name);
    }
  }
  if (added.length > 0) pi.setActiveTools(base);
  setCurrentRole(role);
  setCurrentProfile(null);
  log.info(`[context-management] role "${role}" declares ${added.length} deferred tool(s)`);
  return added;
}

/**
 * Put back the role family when the active set lost it (a runtime rebuild
 * re-activates the registry and drops deferred tools). Additive: nothing is
 * removed, so a `tool_search` load survives the re-assertion.
 */
function assertRole(pi: ExtensionAPI, reason: string): void {
  const current = currentRole();
  if (current === null) return;
  const role = current;
  const active = pi.getActiveTools() ?? [];
  const missing = resolveRole(pi, role).filter((name) => !active.includes(name));
  if (missing.length === 0) return;
  if (operatorChoseTools()) return;
  log.info(
    `[context-management] role "${role}" drifted (${reason}) - re-declaring ${missing.length} tool(s)`,
  );
  pi.setActiveTools([...active, ...missing]);
}

/** The full set: every registered tool, declared. The explicit escape hatch. */
function applyFullProfile(pi: ExtensionAPI): string[] {
  return applyProfile(pi, FULL_PROFILE);
}

/**
 * Whether the operator picked the tool set by hand (/tools persists an
 * explicit list). That choice outranks a profile asserted in the background:
 * this extension owns the narrowing requests, not the operator's
 * configuration. A live `set_tool_profile` call still applies - the agent is
 * the one asking.
 */
export function operatorChoseTools(): boolean {
  return Array.isArray(readGlobalEnabledTools());
}

/**
 * Put the active set back on the profile this session asked for, when it has
 * drifted.
 *
 * Nothing is asserted while no profile was asked for: with none, the active
 * set belongs to pi-core, to the operator's `--tools`/`/tools` choice and to
 * the sibling extensions, and this extension has no claim on it. Restoration
 * exists for the narrowed case - pi-core's runtime build and sibling
 * extensions rewrite the active set (a /reload re-activates the whole
 * registry), and the agent's own narrowing has to survive that.
 *
 * The profile cannot be applied from the factory: pi-core binds the extension
 * runtime after the factory returns, so setActiveTools() there throws
 * "Extension runtime not initialized" and the call is lost. Asserting it
 * here, where the active set is readable, is cheap in the steady state: a
 * name comparison only, no write, unless something actually widened the set.
 */
function assertProfile(pi: ExtensionAPI, reason: string): void {
  const profileName = currentProfile();
  if (profileName === null) return;
  let wanted: string[];
  try {
    wanted = resolveProfile(pi, profileName);
  } catch (err) {
    // A bad profile name in state must never escape a lifecycle hook into
    // pi-core's run preparation. Clear it and leave the active set alone.
    const detail = err instanceof Error ? err.message : String(err);
    log.warn(
      `[context-management] clearing unresolvable profile "${profileName}" (${reason}): ${detail}`,
    );
    setCurrentProfile(null);
    return;
  }
  const active = pi.getActiveTools() ?? [];
  const activeSet = new Set(active);
  if (active.length === wanted.length && wanted.every((name) => activeSet.has(name))) return;
  if (operatorChoseTools()) return;

  log.info(`[context-management] active set drifted from "${profileName}" (${reason}) - restoring`);
  applyProfile(pi, profileName);
}

/**
 * The tool that finds the tools braid does not declare.
 *
 * braid registers its cold tools with `exposure: "deferred"`: pi declares one
 * to the model only once something activates it, and `tool_search` is the only
 * thing that can (it is a pi built-in extension that registers the tool
 * inactive). The deferral is braid's decision, so keeping the discovery path
 * open is braid's job - not a setting the operator has to remember.
 */
const DISCOVERY_TOOL = "tool_search";

/**
 * Activate the discovery tool when the session does not hold it.
 *
 * Additive by construction: the current set is the input, so whatever a
 * profile, the operator's `--tools`/`/tools` list or a sibling extension
 * activated stays active, and pi drops pending tools only when a set removes a
 * name - which this never does. Returns the names it added.
 *
 * Nothing is written when the registry does not hold the tool (an install with
 * the built-in tool-search extension disabled has nothing to activate) or when
 * the active set is unreadable: treating `getActiveTools()` returning nothing
 * as an empty set would replace the whole set with this one tool.
 */
function ensureDiscoveryTool(pi: ExtensionAPI): string[] {
  const active = pi.getActiveTools();
  if (!active || active.includes(DISCOVERY_TOOL)) return [];
  if (!pi.getAllTools().some((t) => t.name === DISCOVERY_TOOL)) return [];

  pi.setActiveTools([...active, DISCOVERY_TOOL]);
  log.info(`[context-management] activated "${DISCOVERY_TOOL}" (deferred tools need it)`);
  return [DISCOVERY_TOOL];
}

export {
  PROFILES,
  PROFILE_NAMES,
  FULL_PROFILE,
  ROLE_FAMILY,
  applyProfile,
  applyRole,
  applyFullProfile,
  assertProfile,
  assertRole,
  ensureDiscoveryTool,
};
