/**
 * Subagent extension - registers the born-visible `subagent` tool for one-call
 * isolated task execution and wires session_shutdown cleanup for live children.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../lib/core/logger.js";
import { SESSION_SHUTDOWN } from "../../../lib/core/event-names.js";
import { sendTrackedMessage } from "../../../lib/utils/injection-tracker.js";
import { BRAID_INJECTED, BRAID_SOURCE } from "../../../lib/constants/injection-details.js";
import { createSubagentManager, parseMaxConcurrency } from "./manager.js";
import { createSubagentTool } from "./tool.js";

const log = createLogger("subagent");

export default function subagentExtension(pi: ExtensionAPI): void {
  const manager = createSubagentManager({
    maxConcurrent: parseMaxConcurrency(process.env.BRAID_SUBAGENT_MAX_CONCURRENCY),
    notifier: (wakeText, result) => {
      try {
        sendTrackedMessage(
          pi,
          {
            customType: "subagent-done",
            content: [{ type: "text" as const, text: wakeText }],
            display: true,
            details: {
              [BRAID_INJECTED]: true,
              [BRAID_SOURCE]: "subagent/done",
              taskId: result.taskId,
              status: result.status,
              model: result.model,
              durationMs: result.durationMs,
            },
          },
          { triggerTurn: true },
          { type: "heartbeat", source: "subagent/done" },
          { bypassFloodCap: true },
        );
      } catch (err) {
        log.warn(`[subagent] completion wake delivery failed: ${String(err)}`);
      }
    },
  });

  pi.registerTool(createSubagentTool({ manager }));
  log.info("[subagent] registered subagent tool");

  pi.on(SESSION_SHUTDOWN, () => {
    manager.shutdown();
  });
}

export { createSubagentManager, parseMaxConcurrency } from "./manager.js";
export { createSubagentTool, subagentParameters } from "./tool.js";
export { buildPiArgs, resolveProvidersExtension, resolvePiExecutable } from "./runner.js";
