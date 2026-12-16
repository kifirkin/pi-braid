/**
 * The `tools` prompt section: one line per visible tool, resolved through
 * the tool owner's promptGuidelines first and `TOOL_GUIDELINES` second.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PromptSection } from "./section.js";
import { TOOL_GUIDELINES, resolveOwnedToolLine } from "./tool-guidelines.js";

export function toolsSection(
  tools: ReturnType<ExtensionAPI["getAllTools"]>,
  compact = false,
): PromptSection {
  // One line per tool — single rendering. Per-tool line priority
  //  (ownership inversion): the tool's OWNING package declares its
  // guideline via `promptGuidelines` in its own registration (native seam:
  // registerTool stores the raw definition, getAllTools exposes it) → else
  // TOOL_GUIDELINES (braid-owned + pi builtins, synced 1:1 with TOOLS.md) →
  // else EXTERNAL_TOOL_GUIDELINES (last-resort map for unpatched third-party
  // packages) → else NO ROW. Exception: the five pinned builtins
  // (read/bash/edit/write/powershell) render TOOL_GUIDELINES over their
  // owners' thinner self-registered lines — see PINNED_BUILTIN_OVERRIDES in
  // tool-guidelines.ts. Descriptions live in the API tools channel; the
  // guideline never restates them.
  const visibleTools = tools
    .filter((t) => t.name && (t.description || TOOL_GUIDELINES[t.name]))
    .map((t) => {
      // The runtime exposes promptGuidelines on tool objects though the
      // shipped pi-ai type omits it — widen locally.
      const line = resolveOwnedToolLine(
        t.name,
        (t as { promptGuidelines?: unknown }).promptGuidelines as string[] | undefined,
        compact,
      );
      return line ? `- ${t.name}: ${line}` : null;
    })
    .filter((line): line is string => line !== null)
    .join("\n");

  return {
    name: "tools",
    render: () => {
      return `Available tools:\n${visibleTools || "(none)"}\n\nOther custom tools may exist depending on the project.`;
    },
  };
}
