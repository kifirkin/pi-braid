/**
 * Mid-Task Auto Recall: on the first turn_end of a session, point at a past
 * session whose matches suggest relevant prior work.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { basename } from "node:path";
import { asyncExists } from "../../../lib/utils/async-fs.js";
import { onEvent } from "../../../lib/events/event-types.js";
import { safeSessionManagerTyped } from "../../../lib/state/extension-state.js";
import { sendTrackedMessage } from "../../../lib/utils/injection-tracker.js";
import { fenceMemoryContext } from "../../../lib/utils/memory-fence.js";
import { TURN_END } from "../../../lib/core/event-names.js";
import { getSessionsDir, searchFiles } from "./search.js";

export function registerMidTaskRecall(pi: ExtensionAPI): void {
  // Mid-Task Auto Recall
  let midTaskRecallDone = false;

  onEvent(pi, TURN_END, async (_event: unknown, ctx: any) => {
    if (midTaskRecallDone) return;
    midTaskRecallDone = true;

    const manager = safeSessionManagerTyped(ctx);
    const entries = manager?.getBranch?.();
    if (!entries || entries.length === 0) return;
    const firstUserMsg = entries.find(
      (e: any) => e.type === "message" && e.message?.role === "user",
    );
    if (!firstUserMsg) return;
    const content = firstUserMsg.message?.content;
    const taskText =
      typeof content === "string"
        ? content.slice(0, 300)
        : Array.isArray(content)
          ? content
              .filter((c: any) => c.type === "text")
              .map((c: any) => c.text)
              .join(" ")
              .slice(0, 300)
          : "";
    if (!taskText || taskText.length < 20) return;

    const sessionsDir = getSessionsDir(ctx);
    if (!(await asyncExists(sessionsDir))) return;

    try {
      const results = await searchFiles(taskText, sessionsDir);
      const projectId = ctx?.cwd ? basename(ctx.cwd) : "";
      const strongMatches = results.filter(
        (r) => r.count >= 5 && (!projectId || r.path.includes(projectId)),
      );
      if (strongMatches.length > 0) {
        sendTrackedMessage(
          pi,
          {
            customType: "memory",
            display: true,
            content: [
              {
                type: "text" as const,
                // Cross-session recall pointers are fenced non-user context.
                text: fenceMemoryContext(
                  `Past session found: "${basename(strongMatches[0].path)}" (${strongMatches[0].count} matches)`,
                ),
              },
            ],
          },
          { delivery: "park", deliverAs: "steer" },
          { type: "memory", source: "session-recall" },
        );
      }
    } catch {
      // Non-fatal: recall failed, continue without
    }
  });
}
