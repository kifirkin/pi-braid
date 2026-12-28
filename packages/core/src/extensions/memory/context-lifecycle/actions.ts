/**
 * Action execution for context-lifecycle: the compact-nudge wording ladder, the
 * escalation auto-compaction path, and the direct snapshot/nudge actions.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../lib/core/logger.js";
import { sendTrackedMessage } from "../../../lib/utils/injection-tracker.js";
import { BRAID_INJECTED, BRAID_SOURCE } from "../../../lib/constants/injection-details.js";
import * as timerMod from "../../scheduling/timer/index.js";
import {
  USAGE_TOKENS_ESCALATE,
  HYGIENE_AUTO_COMPACT_HARD_BACKSTOP,
} from "../../../lib/detection/context-thresholds.js";
import { getContextTokens, interpolateMessage } from "./helpers.js";
import { createSnapshot, SNAPSHOT_CUSTOM_TYPE } from "./types.js";
import type { EvaluatedAction } from "./policy-engine.js";

const log = createLogger("context-lifecycle");

// Compaction Escalation Thresholds
// After this many escalation steps at >=85% usage, auto-compact with timer.
export const COMPACT_ESCALATION_THRESHOLD = 3;
export const COMPACT_ESCALATION_USAGE = 85;

// Action Execution

/**
 * Send a compact nudge to the agent via tracked message. Shared by
 * executeAction and the before_agent_start handler.
 */
export function sendCompactNudge(
  pi: ExtensionAPI,
  evaluated: EvaluatedAction,
  usage: number,
  tokens: number,
): void {
  // Tag/branch is preferred over compaction - preserves session history
  // while freeing working context.
  // Advisory ladder (token arms; single owner context-thresholds.ts):
  //   >= USAGE_TOKENS_ESCALATE (0.85W)          escalated wording (archive-or-handoff)
  //   >= HARD_BACKSTOP (0.90W) or usage >= 80   full pipeline message
  //   else                                     light tag/checkout message
  // Percent stays as the secondary trigger (sub-1M windows). The text names
  // the deadline and the action, never the number: the bars own the number,
  // and a percentage copied into prose drifts from the meter.
  const pipelineMsg =
    tokens >= USAGE_TOKENS_ESCALATE()
      ? `Escalated: an armed compaction fires when the run settles. Archive the current phase with context_compress(action="archive"), or hand off to a fresh session (write a handoff note first).`
      : usage >= 80 || tokens >= HYGIENE_AUTO_COMPACT_HARD_BACKSTOP()
        ? `An armed compaction fires when the run settles. Pipeline: context_navigate(action="tag") -> context_navigate(action="checkout") -> context_compress(action="archive") -> context_compress(action="slide").`
        : `An armed compaction fires when the run settles. Tag with context_navigate(action="tag"), then context_navigate(action="checkout") to branch with a summary before the next task.`;

  sendTrackedMessage(
    pi,
    {
      customType: "context-lifecycle",
      content: [
        {
          type: "text" as const,
          text: `${evaluated.policy.name} - ${pipelineMsg}`,
        },
      ],
      display: true,
      details: { [BRAID_INJECTED]: true, [BRAID_SOURCE]: "context-lifecycle/compact-suggestion" },
    },
    { deliverAs: "nextTurn" },
    { type: "context" as const, source: "context-lifecycle/compact-suggestion" },
  );
  log.info(
    `Suggested compact: ${evaluated.policy.name} (context ${Math.round(usage)}%, ` +
      `priority ${evaluated.policy.priority})`,
  );
}

/**
 * Execute auto-compaction (escalation path).
 * Queues a summarizing compaction on the shared batch-settle queue. It runs
 * only at `agent_settled` while idle, and the enforcement `session_compact`
 * whisper resumes the agent afterwards (autoResumeAfterCompaction).
 */
export async function executeAutoCompact(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  try {
    // 1. Cancel stale resume timers from previous compaction cycles
    try {
      // Cancel any stale resume timer from a previous compaction cycle
      // (manual or auto). Without this, an old timer can fire later during
      // an unrelated TURN_END and produce a stray [timer] whisper.
      //
      // CRITICAL: scope to current session - see the timer module for why:
      // an unscoped timer map leaks across pi sessions.
      const sessionId =
        (
          ctx as { sessionManager?: { getSessionId?: () => string } }
        )?.sessionManager?.getSessionId?.() ?? "anonymous";
      timerMod.cancelTimersByTag(sessionId, "compaction-resume");
      timerMod.cancelTimersByTag(sessionId, "auto-compaction-resume");
      // NOTE: no scheduleTimer() here — pi-core's agent loop automatically
      // continues after compaction (_runAutoCompaction() returns `true` →
      // agent.continue()); a fallback resume timer fires as spurious noise
      // the agent ignores.
    } catch {
      log.warn("Timer unavailable for auto-compaction - agent must type to resume");
    }

    // 2. Send visible notification
    sendTrackedMessage(
      pi,
      {
        customType: "context-lifecycle",
        content: [
          {
            type: "text" as const,
            text: [
              "## ⚡ Auto-compacting context",
              `No context tool in the last ${COMPACT_ESCALATION_THRESHOLD} turns, and context is above the escalation band. Auto-tagging then compacting to prevent overflow.`,
              'Use context_navigate(action="tag") before a phase boundary next time to keep the completion summary.',
            ].join("\n"),
          },
        ],
        display: true,
        details: { [BRAID_INJECTED]: true, [BRAID_SOURCE]: "context-lifecycle/auto-compact" },
      },
      { delivery: "park", deliverAs: "steer" },
      { type: "context" as const, source: "context-lifecycle/auto-compact" },
    );

    // 3. Queue compaction through the shared safe settle scheduler: it fires
    // only at agent_settled while ctx.isIdle(), never aborting this turn, and
    // auto-resume is driven by the enforcement session_compact whisper.
    const { scheduleCompactionAtBatchSettle } = await import(
      "../context-manager/handlers/tools/context-compress/batch-settle.js"
    );
    scheduleCompactionAtBatchSettle(pi, ctx, {}, { kind: "compact" });
    log.warn("Auto-compaction queued for idle settle (escalation path)");
  } catch (err) {
    log.error("Auto-compaction failed:", err);
  }
}

export function executeAction(
  evaluated: EvaluatedAction,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  usage: number,
  branchLength: number,
): void {
  const action = evaluated.action;

  switch (action.type) {
    case "compact":
      if (evaluated.canExecute) {
        // Advisory wording ladder also token-gated (see sendCompactNudge).
        sendCompactNudge(pi, evaluated, usage, getContextTokens(ctx));
      }
      break;

    case "snapshot":
      if (evaluated.canExecute) {
        const snapshot = createSnapshot(action.reason, branchLength, Math.round(usage * 2));
        pi.appendEntry(SNAPSHOT_CUSTOM_TYPE, snapshot);
        log.debug(`Created snapshot: ${snapshot.id}`);
      }
      break;

    case "nudge":
      if (evaluated.canExecute) {
        const msg = interpolateMessage(action.message, ctx, evaluated.signal?.data);
        // Non-critical context awareness - use hint, visible in TUI but no hidden turn
        sendTrackedMessage(
          pi,
          {
            customType: "context-lifecycle",
            content: [{ type: "text" as const, text: msg }],
            display: true,
          },
          { deliverAs: "nextTurn" },
          { type: "context", source: "context-lifecycle/nudge" },
        );
      }
      break;
  }
}
