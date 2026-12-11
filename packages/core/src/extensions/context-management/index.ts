/**
 * Context Management Extension — Tool Profiles and the Role Default.
 *
 * A profile is a named narrowing of the active tool set, taken through
 * `pi.setActiveTools()` when the session asks for one. Separately, the session
 * starts on a role profile (seat or dispatched), read from the launch-time
 * role marker and applied at session start.
 *
 * Profiles:
 *   lean      — general-purpose coding & reasoning (~12 tools)
 *   research  — information gathering: search, web fetch, memory
 *   debugging — bug finding & fixing: hypothesize, explore_paths, conflict_qa
 *   browser   — web browsing & UI testing: browser automation, describe_image
 *   deep      — deep code analysis: codebase, file_diff, full workspace tools
 *
 * Usage:
 *   The agent calls `set_tool_profile` to narrow the set at runtime; the
 *   chosen profile is re-asserted before a run if the active set drifted from
 *   it.
 *
 * This extension holds the other end of the active set too: braid registers
 * some of its tools deferred, and a session without `tool_search` cannot reach
 * them at all. `ensureDiscoveryTool` adds it at session start (see the
 * Discovery Guard section).
 *
 * A session is born with pi-core's default tool selection plus every tool the
 * extensions register, and the role default then declares what its role uses:
 * the seat's protocol family, the dispatched role's work family. The role
 * profile is
 * additive and only ever names tools registered `deferred` - a direct tool
 * removed from the active set is invisible to `tool_search` (pi filters its
 * candidates by exposure, not by activity), so removing one would remove the
 * capability, not defer it. An operator's `--tools`/`/tools` choice outranks
 * the role default; `set_tool_profile` still narrows on request.
 *
 * The tool name is `set_tool_profile` (not `tool_profile` or `profile`) to
 * keep it discoverable and unambiguous in the active tool list.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Static } from "typebox";
import { createLogger } from "../../lib/core/logger.js";
import { registerSessionStartHandler, SessionPhase } from "../../lib/state/session-start-queue.js";
import { readGlobalEnabledTools } from "../../lib/config/per-tool-settings.js";
import { getPublishedSessionRole } from "../../lib/state/global-state.js";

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
 * The role default: the deferred tools each role declares at session start.
 *
 * Only a tool registered `deferred` may appear here. The role profile is
 * additive - it declares the role's family on top of the born set and never
 * removes a direct tool, because `tool_search` filters its candidates by
 * exposure and cannot find a direct tool again once it is inactive.
 *
 * The lists are read from the toolset adoption census over real sessions, not
 * chosen: a name under `seat` is a tool the seat called and the dispatched
 * role never did, so the dispatched role keeps it one search away instead of
 * carrying its declaration on every request. There is no entry for the other
 * role on purpose - every tool it called is declared by its registration, and
 * it needs no deferred family to start work. The role itself is published by
 * the layer that owns the launch marker; absent means the default role.
 */
const ROLE_FAMILY: Record<string, string[]> = {
  seat: [
    // dispatch: the seat's own protocol
    "orchestrate",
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
 * The profile this session asked for, or null while it has asked for none.
 *
 * null is the born state, not a profile: the active set is left as pi-core,
 * the operator's `/tools` list and the other extensions built it. Only
 * `set_tool_profile` moves this off null.
 */
let _currentProfile: string | null = null;

/**
 * The role default this session is on, or null once an explicit profile was
 * asked for. A role default and a named profile are alternatives: the named
 * one is an exact set, so re-asserting a role on top of it would widen it.
 */
let _currentRole: string | null = null;

/**
 * The tools of `profileName` that the registry currently holds.
 *
 * A profile may name a tool whose extension is not loaded in this install;
 * pi-core drops unknown names from setActiveTools() silently, so resolving
 * here keeps the applied set and the reported set the same thing.
 */
function resolveProfile(pi: ExtensionAPI, profileName: string): string[] {
  const tools = PROFILES[profileName];
  if (!tools) {
    throw new Error(
      `Unknown tool profile: "${profileName}". Available: ${PROFILE_NAMES.join(", ")}`,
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
  _currentProfile = profileName;
  _currentRole = null;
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
  _currentRole = role;
  _currentProfile = null;
  log.info(`[context-management] role "${role}" declares ${added.length} deferred tool(s)`);
  return added;
}

/**
 * Put back the role family when the active set lost it (a runtime rebuild
 * re-activates the registry and drops deferred tools). Additive: nothing is
 * removed, so a `tool_search` load survives the re-assertion.
 */
function assertRole(pi: ExtensionAPI, reason: string): void {
  if (_currentRole === null) return;
  const role = _currentRole;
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
  const tools = pi.getAllTools().map((t) => t.name);
  pi.setActiveTools(tools);
  _currentProfile = "full";
  _currentRole = null;
  log.info(`[context-management] switched to profile "full" (${tools.length} tools)`);
  return tools;
}

/**
 * Whether the operator picked the tool set by hand (/tools persists an
 * explicit list). That choice outranks a profile asserted in the background:
 * this extension owns the narrowing requests, not the operator's
 * configuration. A live `set_tool_profile` call still applies - the agent is
 * the one asking.
 */
function operatorChoseTools(): boolean {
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
  if (_currentProfile === null) return;
  const profileName = _currentProfile;
  const wanted = resolveProfile(pi, profileName);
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

/**
 * Result shape of `set_tool_profile`: the payload its text content
 * serialises, declared so a codemode script receives it as an object.
 */
const setToolProfileOutputSchema = Type.Object({
  profile: Type.String(),
  activeTools: Type.Number(),
  tools: Type.Array(Type.String()),
});

function createSetToolProfileTool(pi: ExtensionAPI): ToolDefinition<any, any, any> {
  return {
    name: "set_tool_profile",
    label: "Set Tool Profile",
    promptSnippet: `Switch tool profiles: ${[...PROFILE_NAMES, "full"].join(", ")}`,
    description:
      "Switch between curated tool profiles that cut the active tool set to ~12, or the full registered set; takes effect immediately, prompt rebuilt.",
    parameters: Type.Object({
      profile: Type.Union(
        [...PROFILE_NAMES, "full"].map((name) => Type.Literal(name)),
        {
          description: "Tool profile to activate",
        },
      ),
    }),
    outputSchema: setToolProfileOutputSchema,
    execute: async (
      _toolCallId: string,
      params: any,
      _signal: unknown,
      _onUpdate: unknown,
      _ctx: ExtensionContext | undefined,
    ) => {
      const profile = params.profile as string;
      const tools = profile === "full" ? applyFullProfile(pi) : applyProfile(pi, profile);
      // The text content is this object serialised, and the same object is what
      // a script receives; the model's text cannot drift from the declaration.
      const payload: Static<typeof setToolProfileOutputSchema> = {
        profile,
        activeTools: tools.length,
        tools,
      };
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(payload, null, 2),
          },
        ],
        details: { profile, activeTools: tools.length },
        structuredContent: payload,
      };
    },
  };
}

export default function contextManagementExtension(pi: ExtensionAPI): void {
  // Register the profile-switching tool (pi is captured in closure for execute handler)
  pi.registerTool(createSetToolProfileTool(pi));
  log.info("[context-management] registered set_tool_profile tool");

  // A fresh session is born un-narrowed, takes the role default, and keeps
  // whichever profile it later asks for; resume/fork/reload continue with it.
  // The factory itself cannot apply one: see assertProfile.
  registerSessionStartHandler(
    pi,
    SessionPhase.CoreInit,
    async (event: { reason?: string }) => {
      if (event?.reason === "startup" || event?.reason === "new") {
        _currentProfile = null;
        _currentRole = null;
      }
      if (_currentProfile === null && _currentRole === null && !operatorChoseTools()) {
        applyRole(pi, getPublishedSessionRole() ?? "seat");
      }
      assertProfile(pi, `session_start:${event?.reason ?? "unknown"}`);
      // After the profile assertion, so the discovery tool survives whatever
      // profile was applied. The tool-config restore runs in a later handler
      // and unions the tool into its own applies (it replaces the set).
      ensureDiscoveryTool(pi);
    },
    "tool-profile",
  );

  pi.on("before_agent_start", async () => {
    assertProfile(pi, "before_agent_start");
    assertRole(pi, "before_agent_start");
  });
}

// Exports (for testing / programmatic access)

export {
  PROFILES,
  PROFILE_NAMES,
  ROLE_FAMILY,
  applyProfile,
  applyRole,
  applyFullProfile,
  ensureDiscoveryTool,
  _currentProfile,
  _currentRole,
};
