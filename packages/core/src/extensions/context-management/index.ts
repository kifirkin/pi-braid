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
 *
 * The implementation lives in the sibling modules: `profiles.ts` (the profile
 * and role tables and the resolve, apply and assert functions), `state.ts`
 * (the current profile and role) and `tool.ts` (the `set_tool_profile` tool
 * definition); this file registers the extension and re-exports the module's
 * public surface.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../lib/core/logger.js";
import { registerSessionStartHandler, SessionPhase } from "../../lib/state/session-start-queue.js";
import { getPublishedSessionRole } from "../../lib/state/global-state.js";
import { createSetToolProfileTool } from "./tool.js";
import { registerToolIntentHint } from "./tool-intent.js";
import {
  applyRole,
  assertProfile,
  assertRole,
  ensureDiscoveryTool,
  operatorChoseTools,
} from "./profiles.js";
import { currentProfile, currentRole, setCurrentProfile, setCurrentRole } from "./state.js";

const log = createLogger("context-management");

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
        setCurrentProfile(null);
        setCurrentRole(null);
      }
      if (currentProfile() === null && currentRole() === null && !operatorChoseTools()) {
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

  registerToolIntentHint(pi);
}

// Exports (for testing / programmatic access)

export {
  PROFILES,
  PROFILE_NAMES,
  FULL_PROFILE,
  ROLE_FAMILY,
  applyProfile,
  applyRole,
  applyFullProfile,
  ensureDiscoveryTool,
} from "./profiles.js";
export { _currentProfile, _currentRole } from "./state.js";
export { TOOL_FAMILIES, findToolIntentHints, registerToolIntentHint } from "./tool-intent.js";
