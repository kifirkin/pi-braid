// Context-Manager Rotation Utilities
// Continuation summary and emergency rotation trigger, kept free of cyclic
// handler imports.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getRotationState } from "../../../../lib/state/global-state.js";
import { sendTrackedMessage } from "../../../../lib/utils/injection-tracker.js";
import { log } from "./shared-state.js";

// Rotation utilities (the cyclic-import-free home for the rotation summary).

/**
 * Build a summary of the current session for continuity across rotations.
 */
export function buildContinuationSummary(ctx: ExtensionContext): string {
  try {
    const sm = ctx.sessionManager as {
      getBranch?(): Array<{
        id: string;
        type?: string;
        message?: { role?: string; content?: string | Array<{ text?: string }> };
      }>;
      getLabel?(id: string): string | undefined;
    };
    const branch = sm.getBranch?.() ?? [];
    const tags: string[] = [];

    for (const entry of branch) {
      const label = sm.getLabel?.(entry.id);
      if (label) tags.push(label);
    }

    const lines: string[] = [
      "## Session Continuation",
      "",
      "This session continues from a previous session that was rotated.",
      "",
      `Previous session: ${branch.length} entries, ${tags.length} tags`,
    ];

    if (tags.length > 0) {
      lines.push(`Tags preserved: ${tags.join(", ")}`);
    }

    const recentUserMessages: string[] = [];
    for (let i = branch.length - 1; i >= Math.max(0, branch.length - 5); i--) {
      const entry = branch[i];
      if (entry.type === "message" && entry.message?.role === "user") {
        const text =
          typeof entry.message.content === "string"
            ? entry.message.content
            : (entry.message.content?.[0]?.text ?? "");
        if (text) recentUserMessages.unshift(text.slice(0, 200));
      }
    }

    if (recentUserMessages.length > 0) {
      lines.push("", "Recent context:");
      for (const msg of recentUserMessages.slice(-3)) {
        lines.push(`- ${msg}`);
      }
    }

    lines.push("", "Use the `memory` tool to retrieve cross-session knowledge.");

    return lines.join("\n");
  } catch {
    return "Session continuation from rotated session. Use the `memory` tool for context.";
  }
}

/**
 * Emergency rotation trigger - called when context overflow is imminent.
 */
export function triggerEmergencyRotation(pi: ExtensionAPI, ctx: ExtensionContext): void {
  try {
    const state = getRotationState();
    if (state.pendingRotation) {
      log.info("[Emergency] Rotation already pending, skipping duplicate trigger");
      return;
    }

    state.pendingRotation = true;
    state.emergencyRotation = true;
    state.continuationSummary = buildContinuationSummary(ctx);

    sendTrackedMessage(
      pi,
      {
        customType: "context",
        content: [
          {
            type: "text" as const,
            text: [
              "## Session Rotation Required",
              "",
              "Context overflow detected. Automatic rotation triggered to prevent data loss.",
              "",
              "Please call `finalize()` to complete this task and start fresh.",
              "",
              "Rotation will happen automatically on next `finalize()`.",
            ].join("\n"),
          },
        ],
        display: true,
      },
      { deliverAs: "steer", triggerTurn: true },
      { type: "context", source: "context-manager/rotation" },
    );

    log.info("[Emergency] Rotation triggered due to context overflow risk");
  } catch (err) {
    log.error("[Emergency] Rotation trigger failed:", err);
  }
}
