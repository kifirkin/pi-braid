// Records task outcome, triggers R5 memory cascade, and signals loop termination.
// Auto-proceed chains to next pending task from scratchpad.
// Records calibration when confidence is provided.
// R5: On task completion, cascade episodic -> semantic memory.
// Pre-flight: checks if recent verify() passed, blocks finalization if unresolved issues remain.

import { Type } from "typebox";
import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../../lib/core/logger.js";
import { getLastVerification } from "./verify.js";
import { getSessionManager } from "../../../../lib/state/session-manager.js";
import { getUnresolvedConflicts } from "../../../../lib/store/evidence-pool.js";
import { recordToMemory } from "./finalize-memory.js";
import {
  archiveScratchpadDone,
  autoPersistLearnings,
  findNextWork,
  findUnpersistedLearnings,
} from "./finalize-scratchpad.js";
import { recordDeliverables } from "./finalize-deliverables.js";

export { recordDeliverables };

const log = createLogger("finalize");

const finalizeSchema = Type.Object({
  completed: Type.Boolean({ description: "Whether the task was successfully completed" }),
  summary: Type.String({ description: "Brief summary of what was accomplished" }),
  tasksRemaining: Type.Optional(Type.Array(Type.String(), { description: "Follow-up tasks" })),
  autoProceed: Type.Optional(
    Type.Boolean({
      description: "Auto-propose next pending work on finalize; true when tasks remain.",
    }),
  ),
});

/**
 * Auto-tag current session position after successful finalize.
 * Creates a named checkpoint so the agent can navigate back to this point.
 * Tag name derived from summary prefix (first 40 chars, sanitized).
 * Fire-and-forget: failures are logged but not surfaced.
 */
async function autoTagPosition(
  ctx: ExtensionContext,
  summary: string,
  setLabel: (entryId: string, label: string) => void,
): Promise<void> {
  try {
    const tagName =
      "after-" +
      summary
        .slice(0, 40)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48);
    const sm = getSessionManager(ctx);
    const leafId = sm.getLeafId();
    setLabel(leafId, tagName);
    log.info(`Auto-tagged position as "${tagName}" on finalize`);
  } catch (e) {
    log.debug(`auto-tag skipped: ${(e as Error).message}`);
  }
}

export interface FinalizeCallbacks {
  onFinalize?: (summary: string, completed: boolean) => void;
  recordCalibration?: (
    ctx: ExtensionContext,
    confidence: number,
    outcome: "success" | "failure",
  ) => void;
  /** Write a label through the extension API (`pi.setLabel`). */
  setLabel?: (entryId: string, label: string) => void;
}

export function createFinalizeTool(
  callbacks: FinalizeCallbacks = {},
): ToolDefinition<any, any, any> {
  const { onFinalize, recordCalibration, setLabel } = callbacks;

  return {
    name: "finalize" as const,
    label: "Finalize",
    promptSnippet: "Mark the current task as complete and trigger review",
    description: `Mark the current task complete and record it to session memory; blocks on unresolved verify() results (then text only); archives, tags position, auto-proceeds.`,
    parameters: finalizeSchema,
    execute: async (
      _toolCallId: string,
      params: any,
      _signal: unknown,
      _onUpdate: unknown,
      _ctx: ExtensionContext | undefined,
    ) => {
      if (!params || params.summary === undefined || params.completed === undefined) {
        return {
          content: [
            {
              type: "text" as const,
              text: `**FINALIZE REQUIRES PARAMETERS**

Missing required fields. Please provide:
- completed: boolean (true if task succeeded, false if not)
- summary: string (what was accomplished)
- tasksRemaining?: string[] (optional follow-up tasks)

Example:
finalize(completed=true, summary="Fixed the bug", tasksRemaining=["write tests"])`,
            },
          ],
          details: { finalized: false, blocked: true, error: "missing_params" },
        };
      }

      // A blank summary names nothing. The `=== undefined` check above lets it
      // through, and the summary lands in the memory episode, the session label
      // and the deliverables manifest -- an unfindable task recorded as done.
      if (typeof params.summary !== "string" || params.summary.trim().length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: `**FINALIZE REQUIRES A SUMMARY**

finalize was called with summary ${JSON.stringify(params.summary ?? null)}, which names nothing to record.
Provide the summary text: what was accomplished, or what is still open with completed: false.

Example:
finalize(completed=true, summary="Fixed the parser offset clamp", tasksRemaining=["add fixture"])`,
            },
          ],
          details: { finalized: false, blocked: true, error: "missing_summary" },
        };
      }

      // Pre-flight check: verify must have passed
      if (_ctx && !params.completed) {
        const lastVerification = getLastVerification(_ctx);
        if (lastVerification && !lastVerification.passed) {
          const elapsedMs = Date.now() - lastVerification.createdAt;
          // Only block if verify result is recent (within last 5min)
          if (elapsedMs < 300_000) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `**[warn] FINALIZE BLOCKED - verify() found unresolved issues**

Last verification (${Math.round(elapsedMs / 1000)}s ago):
- Target: ${lastVerification.target}
- Issues: ${lastVerification.issueCount}
- Confidence: ${(lastVerification.confidence * 100).toFixed(0)}%

Run \`verify()\` again after fixing the issues, or set \`completed: true\` to finalize as-is.`,
                },
              ],
              details: {
                finalized: false,
                blocked: true,
                reason: "verify_failed",
                lastVerification: {
                  target: lastVerification.target,
                  issues: lastVerification.issueCount,
                  confidence: lastVerification.confidence,
                },
              },
            };
          }
        }
      }

      onFinalize?.(params.summary, params.completed);
      if (recordCalibration && _ctx) {
        recordCalibration(_ctx, 0.7, params.completed ? "success" : "failure");
      }

      // Fire-and-forget: record to memory asynchronously (don't block tool result on I/O).
      // Helpers log their own failures internally; these catches only prevent
      // unhandled rejections from tearing down the finalize result.
      recordToMemory(_ctx, params.summary, params.completed).catch(() => {});

      if (_ctx && params.completed) {
        archiveScratchpadDone(_ctx).catch(() => {});
        if (setLabel) autoTagPosition(_ctx, params.summary, setLabel).catch(() => {});
      }
      if (_ctx) {
        recordDeliverables(_ctx, params.summary, params.completed).catch(() => {});
      }

      // Auto-persist unpersisted learnings atomically — resolves the contradiction
      // between "store learnings" and "don't call any tools" in the output.
      const persistedCount = _ctx ? await autoPersistLearnings(_ctx) : 0;

      const status = params.completed ? "Task completed" : "Task incomplete";
      const messages: string[] = [status, `Summary: ${params.summary}`];

      if (params.tasksRemaining?.length) {
        messages.push(`\nFollow-up needed: ${params.tasksRemaining.join(", ")}`);
      }

      const nextWork = findNextWork(_ctx);
      const unpersistedLearnings = findUnpersistedLearnings(_ctx);

      // Pre-flight: check for unresolved conflicts
      if (_ctx) {
        const unresolved = getUnresolvedConflicts(_ctx);
        if (unresolved.length > 0) {
          messages.push(
            `\n⚠️ **${unresolved.length} unresolved source conflict(s).** ` +
              `Resolve with \`conflict_qa(action="resolve", ...)\` before they ` +
              `accumulate across sessions.`,
          );
        }
      }

      if (persistedCount > 0) {
        messages.push(
          `\n📚 **${persistedCount} durable learning(s) auto-persisted to long-term memory.**`,
        );
      }
      if (unpersistedLearnings) {
        messages.push(
          `\n📝 **${unpersistedLearnings} learning(s) kept in scratchpad (session-local).** ` +
            `Only learnings tagged durable, cross-session, or standing auto-persist; ` +
            `use memory_store for reusable cross-session knowledge.`,
        );
      }

      if (nextWork) {
        messages.push(`\n📋 **Next pending task:** ${nextWork.description}`);
        messages.push(`\n[ok] Auto-proceed to next task.`);
      } else {
        messages.push(`\n[ok] No pending tasks remaining.`);
      }

      messages.push("");
      messages.push("**IMPORTANT: DO NOT call any tools after this message.**");
      messages.push(
        "The agent loop terminates cleanly when you respond with text only - no tool calls.",
      );
      messages.push(
        "Summarize what shipped, any advisories received this session, and what's next.",
      );

      return {
        content: [{ type: "text" as const, text: messages.join("\n") }],
        details: {
          finalized: true,
          completed: params.completed,
          summary: params.summary,
          nextWork: nextWork?.id ?? null,
        },
      };
    },
  };
}
