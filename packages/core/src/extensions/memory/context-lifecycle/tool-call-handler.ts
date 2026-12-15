/**
 * tool_call handler for context-lifecycle: task-boundary signals, context-tool
 * escalation resets, and the finalize checkpoint navigate-back suggestion.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { createLogger } from "../../../lib/core/logger.js";
import { sendTrackedMessage } from "../../../lib/utils/injection-tracker.js";
import { braidDir, tagsSlugFromCwd } from "../../../lib/config/braid-paths.js";
import { getSessionManager } from "../../../lib/state/session-manager.js";
import { TOOL_CALL } from "../../../lib/core/event-names.js";
import { state } from "./state.js";
import { queueSignal } from "./signal-detector.js";

const log = createLogger("context-lifecycle");

// Context management tools that count as "agent acted on compaction nudge"
const CONTEXT_MGMT_TOOLS = new Set([
  "context_compress",
  "context_inspect",
  "context_navigate",
  "context_proposals",
]);

export function registerToolCallHandler(pi: ExtensionAPI): void {
  // tool_call: Capture agent signals + compaction escalation reset
  pi.on(TOOL_CALL, async (event: ToolCallEvent, ctx: ExtensionContext) => {
    const toolName = event.toolName as string;

    // Task boundary signals
    const detectorState = state(ctx).detector;
    if (toolName === "context_navigate") {
      const action = (event as { input?: { action?: string } }).input?.action;
      if (action === "tag") {
        queueSignal(detectorState, "task_boundary", { action: "tag", target: toolName });
      } else if (action === "checkout") {
        queueSignal(detectorState, "task_boundary", { action: "checkout" });
      }
    } else if (toolName === "context_compress") {
      const action = (event as { input?: { action?: string } }).input?.action;
      if (action === "archive" || action === "compact") {
        queueSignal(detectorState, "task_boundary", { action: "compress" });
      }
    }

    // Compaction escalation reset
    // If the agent calls any context management tool, the compact nudge is
    // considered acted upon and the escalation steps reset.
    if (CONTEXT_MGMT_TOOLS.has(toolName)) {
      state(ctx).agentActedOnContext = true;
      state(ctx).compactNudgeEscalationSteps = 0;
      state(ctx).compactNudgeActive = false;
      state(ctx).navigationTurnsWithoutContextTool = 0;
      // The agent acted on a context suggestion — re-arm
      // the proposal dedupe (the actionable suggestions are no longer
      // pending) and remember the turn so recently-acting suppresses fresh
      // advisory proposals instead of fighting the action just taken.
      state(ctx).proposalKeys.clear();
      state(ctx).lastContextActionTurn = state(ctx).turnCount;
      log.debug(
        `Context management tool "${toolName}" called - reset compaction and navigation escalation`,
      );
    }

    // Auto-navigate back to investigation checkpoint
    // When the agent finalizes a task, check if there are tagged checkpoints
    // from the investigation phase and suggest navigating back.
    if (toolName === "finalize") {
      try {
        const sm = getSessionManager(ctx);
        const branch = sm.getBranch();
        const tags: string[] = [];
        for (const entry of branch) {
          try {
            const label = sm.getLabel(entry.id);
            if (label && label.startsWith("before-")) {
              tags.push(label);
            }
          } catch {
            // entry may not have a label
          }
        }

        const cwd = (ctx as { cwd?: string }).cwd ?? "";
        const slug = tagsSlugFromCwd(cwd);
        const tagsFile = path.join(braidDir(), "tags", `${slug}.json`);
        let fileTags: string[] = [];
        try {
          if (existsSync(tagsFile)) {
            const content = readFileSync(tagsFile, "utf-8");
            fileTags = Object.keys(JSON.parse(content)).filter((t) => t.startsWith("before-"));
          }
        } catch {
          // Corrupt/absent tags file — proposal merge proceeds with session
          // tags only; nothing durable is at risk.
        }

        const allTags = [...new Set([...tags, ...fileTags])];
        if (allTags.length > 0) {
          const tagList = allTags
            .slice(0, 3)
            .map((t) => `\`${t}\``)
            .join(", ");
          sendTrackedMessage(
            pi,
            {
              customType: "context-lifecycle",
              content: [
                {
                  type: "text" as const,
                  text:
                    `Task finalized. Previous investigation checkpoints found: ${tagList}.\n\n` +
                    `Navigate back to review: \`context_navigate(action="checkout", target="${allTags[0]}")\`\n` +
                    `Use \`context_compress(action="archive")\` to free context before starting the next phase.`,
                },
              ],
              display: true,
            },
            { delivery: "park", deliverAs: "steer" },
            { type: "context", source: "context-lifecycle/navigate-back-suggestion" },
          );
          log.info(`Suggested navigating back to checkpoint: ${allTags[0]}`);
        }
      } catch {
        // Suggestion path is advisory steering; a missing checkpoint target
        // must not fail the escalation flow that produced it.
      }
    }
  });
}
