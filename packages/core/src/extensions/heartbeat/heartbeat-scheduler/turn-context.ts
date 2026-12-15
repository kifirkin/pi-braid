/**
 * Heartbeat Scheduler - turn prompt and user-text capture helpers.
 *
 * Owns the per-session prompt slot captured at before_agent_start and the
 * helpers that read the newest user text from the message stream or the live
 * session branch.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getExtensionState } from "../../../lib/state/extension-state.js";
import { deriveProjectIdFromCwd } from "../../../lib/memory/past-insights.js";

/** Derive a short project id from the current working directory. */
export function deriveProject(ctx: ExtensionContext): string {
  return typeof ctx.cwd === "string" ? deriveProjectIdFromCwd(ctx.cwd) : "unknown";
}

/** Per-session slot holding the prompt captured before the run's first turn. */
export interface TurnStartPromptState {
  prompt: string;
}

export function getTurnStartPrompt(ctx: ExtensionContext): TurnStartPromptState {
  return getExtensionState(ctx, "turn-start-prompt", () => ({ prompt: "" }));
}

/** The text of a message's content, ignoring non-text parts. */
export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .filter((text) => text.length > 0)
    .join("\n");
}

/**
 * Newest user-role text in the live branch, for runs whose prompt this process
 * never saw: a resumed session's first turn has no before_agent_start capture,
 * and pi appends the user message in its message_end handler, after
 * turn_start(0). Branch entries wrap the message - a user turn is
 * entry.type === "message" with entry.message.role === "user".
 */
export function newestUserText(ctx: ExtensionContext): string {
  try {
    const sm = (ctx as { sessionManager?: { getBranch?: () => unknown[] } }).sessionManager;
    const branch = sm?.getBranch?.() ?? [];
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i] as {
        type?: string;
        message?: { role?: string; content?: unknown };
      };
      if (entry?.type !== "message" || entry.message?.role !== "user") continue;
      return messageText(entry.message.content);
    }
  } catch {
    // Best-effort: a stale ctx or an absent tree yields no text.
  }
  return "";
}
