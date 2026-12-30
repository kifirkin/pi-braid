/**
 * Context Management - the `set_tool_profile` tool definition.
 *
 * Owns the tool's parameters, output schema and execute handler. The profile
 * tables and the apply functions live in `./profiles.js`.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
  ToolLoadout,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Static } from "typebox";
import { FULL_PROFILE, PROFILE_NAMES, applyFullProfile, applyProfile } from "./profiles.js";

/**
 * Result shape of `set_tool_profile`: the payload its text content
 * serialises, declared so a codemode script receives it as an object.
 */
const setToolProfileOutputSchema = Type.Object({
  profile: Type.String(),
  activeTools: Type.Number(),
  tools: Type.Array(Type.String()),
});

/**
 * What the model reads when it calls a tool this turn does not declare.
 *
 * A declared name is one the turn can still activate mid-batch, so the loop's
 * own handling applies. An unknown or uncallable name is not this tool's to
 * explain. A codemode-only tool is pi's codemode tool to explain, which answers
 * first in loadout order when active, so this returns undefined for it. A
 * deferred tool points at both ways back in: `tool_search` loads it, and
 * `set_tool_profile` switches to a profile that includes it.
 */
export function setToolProfileDirectCallError(
  toolName: string,
  loadout: ToolLoadout,
): string | undefined {
  if (loadout.declared.some((tool) => tool.name === toolName)) return undefined;
  if (!loadout.callable.some((tool) => tool.name === toolName)) return undefined;
  const exposure = loadout.getExposure(toolName);
  if (exposure === "codemode") return undefined;
  if (exposure === "deferred") {
    return (
      `Tool "${toolName}" is deferred and not declared in this turn: ` +
      `call tool_search with query "${toolName}" to load it, or set_tool_profile with profile "full" to activate every registered tool.`
    );
  }
  return (
    `Tool "${toolName}" is registered but not active in this turn: ` +
    `call set_tool_profile with a profile that includes it (or profile "full") to activate it.`
  );
}

export function createSetToolProfileTool(pi: ExtensionAPI): ToolDefinition<any, any, any> {
  return {
    name: "set_tool_profile",
    label: "Set Tool Profile",
    promptSnippet: `Switch tool profiles: ${[...PROFILE_NAMES, FULL_PROFILE].join(", ")}`,
    description:
      "Switch between curated tool profiles that cut the active tool set to ~12, or the full registered set; takes effect immediately, prompt rebuilt.",
    directCallError: setToolProfileDirectCallError,
    parameters: Type.Object({
      profile: Type.Union(
        [...PROFILE_NAMES, FULL_PROFILE].map((name) => Type.Literal(name)),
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
      const tools = profile === FULL_PROFILE ? applyFullProfile(pi) : applyProfile(pi, profile);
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
