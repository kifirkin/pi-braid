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
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Static } from "typebox";
import { PROFILE_NAMES, applyFullProfile, applyProfile } from "./profiles.js";

/**
 * Result shape of `set_tool_profile`: the payload its text content
 * serialises, declared so a codemode script receives it as an object.
 */
const setToolProfileOutputSchema = Type.Object({
  profile: Type.String(),
  activeTools: Type.Number(),
  tools: Type.Array(Type.String()),
});

export function createSetToolProfileTool(pi: ExtensionAPI): ToolDefinition<any, any, any> {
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
