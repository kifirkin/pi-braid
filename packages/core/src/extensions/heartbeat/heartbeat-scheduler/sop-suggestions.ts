/**
 * Heartbeat Scheduler - turn_start SOP suggestion injection.
 *
 * Reads the turn's user text from the captured prompt or the live branch and
 * injects matching past-episode SOPs via the shared suggestion helper.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../lib/core/logger.js";
import { getExtensionState } from "../../../lib/state/extension-state.js";
import { injectSopSuggestions } from "../../../lib/utils/sop-suggestion.js";
import { getMemoryState } from "./state.js";
import { getTurnStartPrompt, newestUserText } from "./turn-context.js";

const log = createLogger("heartbeat");

export async function injectRelevantSopSuggestions(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): Promise<void> {
  try {
    const memState = getMemoryState(ctx);
    if (memState && memState.episodes) {
      // The turn's user text is not on the event; consult the prompt
      // captured at before_agent_start, falling back to the live branch.
      const userText = getTurnStartPrompt(ctx).prompt || newestUserText(ctx);
      if (userText.length > 5) {
        try {
          const sopState = getExtensionState(ctx, "sop-suggestion", () => ({
            suggestedEpisodeIds: new Set<string>(),
          }));
          // Derive project ID from cwd (last 2 path components)
          const cwdParts = (ctx.cwd ?? "").replace(/\\/g, "/").split("/").filter(Boolean);
          const currentProject =
            cwdParts.length >= 2 ? cwdParts.slice(-2).join("/") : (ctx.cwd ?? "unknown");

          injectSopSuggestions(
            pi,
            ctx,
            userText,
            memState.episodes,
            sopState.suggestedEpisodeIds,
            currentProject,
          );
        } catch {
          // Non-fatal: basic suggestion without dedup
          const cwdParts = (ctx.cwd ?? "").replace(/\\/g, "/").split("/").filter(Boolean);
          const currentProject =
            cwdParts.length >= 2 ? cwdParts.slice(-2).join("/") : (ctx.cwd ?? "unknown");
          injectSopSuggestions(pi, ctx, userText, memState.episodes, undefined, currentProject);
        }
      }
    }
  } catch (err) {
    log.debug(`SOP suggestion skipped: ${(err as Error).message}`);
  }
}
