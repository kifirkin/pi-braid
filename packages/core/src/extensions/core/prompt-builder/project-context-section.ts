/**
 * The `project-docs` prompt section seat: loads pi's project context files
 * (AGENTS.md / CLAUDE.md) and renders their pointer lines through the
 * project-docs renderer on demand.
 */

import { getAgentDir, loadProjectContextFiles } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PromptSection } from "./section.js";
import { reconstructProjectDocsSection } from "./project-docs-section.js";

export async function projectContextSection(
  cwd: string,
  ctx: ExtensionContext,
): Promise<PromptSection> {
  // Uses pi-core's exported `loadProjectContextFiles` — the canonical
  // resolution order: agent-dir global context, then cwd-ancestors
  // (most-root last), deduped by path.
  //
  // Pointer-only model: we DO NOT inject AGENTS.md / CLAUDE.md content
  // into the system prompt. Instead we render plain-text pointer lines
  // (`- <basename> at <path>`) listing the files, and let the agent `read`
  // the full content on demand. This mirrors the skills model and prevents
  // the agent from pattern-matching against stale doc references when
  // parsing ambiguous external output.

  // loadProjectContextFiles is sync, so wrap the call in a microtask
  // so the function remains `async` (matches PromptSection contract).
  const contextFiles = await Promise.resolve().then(() =>
    loadProjectContextFiles({ cwd, agentDir: getAgentDir() }),
  );

  return {
    name: "project-docs",
    render: async () => reconstructProjectDocsSection(contextFiles, ctx),
  };
}
