/**
 * Default Policies for heartbeat scheduler.
 *
 * Policies are evaluated on each tick and can trigger whispers or signals.
 * Includes: verification hint, reflection reminder, web verification hint,
 * and proactive context monitoring with auto-finalize at 90%.
 */

import type { Policy, PolicyContext, BeliefStore } from "../../../lib/store/belief-store.js";
import type { ToolTracking } from "./types.js";
import { createLogger } from "../../../lib/core/logger.js";
import {
  USAGE_WHISPER_CRITICAL,
  USAGE_FIRED_RESET_BELOW,
} from "../../../lib/detection/context-thresholds.js";
import {
  CONTEXT_USAGE_TIERS,
  contextUsageTierMessage,
  getContextUsage,
  type ContextUsageTier,
  type ContextUsageTierInfo,
} from "../../../lib/detection/context-tiers.js";
import type { WhisperFamily } from "./whisper-batcher.js";

const log = createLogger("heartbeat:policies");

/**
 * Persist fired threshold set across invocations so the context-monitor
 * policy doesn't re-fire the same threshold every tick.
 * Cleared when usage drops below USAGE_FIRED_RESET_BELOW.
 */
const _firedThresholds: Set<number> = new Set();

export {
  VERIFICATION_TOOLS,
  WEB_TOOLS,
  CODE_TOOLS,
  bashCommandIsVerification,
  isVerificationToolCall,
} from "./policies-verification.js";

export function createDefaultPolicies(
  getToolTracking: () => ToolTracking,
  onSignal: (type: string, data: Record<string, unknown>) => void,
  sendWhisper: (msg: string, family?: WhisperFamily) => void,
  sendSteerMessage: (msg: string) => void,
): Policy[] {
  return [
    {
      id: "verify-hint",
      name: "Verification Hint",
      description: "Whisper if no verification activity in 10+ turns",
      priority: 50,
      cooldownMs: 30_000,
      enabled: true,
      lastActivated: 0,
      trigger: async (_store: BeliefStore, ctx: PolicyContext) => {
        const t = getToolTracking();
        const turnsSince = ctx.turnNumber - t.lastVerificationTurn;
        return turnsSince >= 10 && t.totalToolsUsed > 3;
      },
      action: async (ctx: PolicyContext) => {
        // One instruction, not a menu. The agent does not need to be asked
        // whether it is sure; it needs the step that would settle it.
        sendWhisper(
          "No verification (grep/read/search) in 10+ turns. " +
            "Verify with grep or read before continuing.",
        );
        onSignal("verification_reminder", {
          turn: ctx.turnNumber,
          turnsSinceVerification: ctx.turnNumber - getToolTracking().lastVerificationTurn,
        });
      },
    },

    {
      id: "reflection-reminder",
      name: "Reflection Reminder",
      description: "Suggest thinking if no progress for 8+ turns",
      priority: 40,
      cooldownMs: 45_000,
      enabled: true,
      lastActivated: 0,
      trigger: async (_store: BeliefStore, ctx: PolicyContext) => {
        const t = getToolTracking();
        const turnsSinceLastTool = ctx.turnNumber - t.lastToolCallTurn;
        return turnsSinceLastTool >= 8 && t.totalToolsUsed > 2;
      },
      action: async () => {
        sendWhisper(
          "8+ turns with no tool calls. Consider using /think to reflect " +
            "on progress or /finalize if the task is complete.",
        );
        onSignal("reflection_reminder", { turn: 0 });
      },
    },

    {
      id: "web-verification-hint",
      name: "Web Verification Hint",
      description: "Suggest web verification if using web beliefs without fetches",
      priority: 35,
      cooldownMs: 90_000,
      enabled: true,
      lastActivated: 0,
      trigger: async (store: BeliefStore, ctx: PolicyContext) => {
        const t = getToolTracking();
        const webBeliefs = store.query({ source: "web", maxAge: 3_600_000 });
        const turnsSinceWeb = ctx.turnNumber - t.lastWebFetchTurn;
        return webBeliefs.length > 2 && turnsSinceWeb >= 15;
      },
      action: async () => {
        sendWhisper(
          "You have recent web-based beliefs but haven't fetched " +
            "documentation in 15+ turns. Consider verifying claims " +
            "with fetch_content or browser_navigate.",
        );
        onSignal("web_verification_reminder", { turn: 0 });
      },
    },

    {
      id: "context-monitor",
      name: "Context Monitor",
      description: "Monitor token usage and warn before overflow",
      priority: 80,
      cooldownMs: 30_000,
      enabled: true,
      lastActivated: 0,
      trigger: async () => true,
      action: async (policyCtx: PolicyContext) => {
        const usage = getContextUsage(policyCtx);
        if (!usage || usage.percent === null) return;
        // PolicyContext's ContextUsage contract has percent/tokens/contextWindow
        // required; the shared accessor types them optional (other sites read a
        // subset). Values are always present per the wiring (heartbeat-scheduler
        // index.ts), so these defaults never fire — preserved from the original
        // required-typed destructure.
        const { percent = 0 } = usage;

        if (percent < USAGE_FIRED_RESET_BELOW && _firedThresholds.size > 0) {
          _firedThresholds.clear();
        }

        // Threshold ladder: soft -> advisory -> warning -> critical, each
        // firing ONCE until usage resets below USAGE_FIRED_RESET_BELOW.
        //
        // A rung decides WHETHER a whisper fires; it is never what the
        // whisper prints. A threshold is a configuration value, and a delivery
        // that prints it puts a number where a reader expects a reading. The
        // wording lives with the meter in lib/detection/context-tiers.ts (one
        // owner for both the enforcement ladder and this one), and the number
        // the reader acts on is the measurement sampled at delivery, carrying
        // its own provenance word.
        const thresholds = CONTEXT_USAGE_TIERS.filter(
          (t): t is ContextUsageTierInfo & { tier: Exclude<ContextUsageTier, "compact"> } =>
            t.tier !== "compact",
        )
          .slice()
          .reverse();

        for (const { tier, threshold } of thresholds) {
          if (percent >= threshold && !_firedThresholds.has(threshold)) {
            _firedThresholds.add(threshold);
            // The family marker lets the batcher re-render this instruction
            // from the measurement taken at delivery, so the arm named here and
            // the percent printed beside it are one snapshot.
            sendWhisper(contextUsageTierMessage(tier), "context-tier");
            if (threshold === USAGE_WHISPER_CRITICAL) {
              sendSteerMessage(contextUsageTierMessage("critical"));
              log.warn(`Auto-finalize triggered at ${USAGE_WHISPER_CRITICAL}%`);
            }
            break;
          }
        }
      },
    },
  ];
}
