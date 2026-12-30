/**
 * The before_agent_start tick for context-lifecycle: re-entrancy guard,
 * escalation accounting, signal detection, policy evaluation, action selection,
 * and implicit-approval tracking.
 */

import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { SettingsManager, getAgentDir } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../lib/core/logger.js";
import { sendTrackedMessage } from "../../../lib/utils/injection-tracker.js";
import { getExtensionState } from "../../../lib/state/extension-state.js";
import { getSessionManager } from "../../../lib/state/session-manager.js";
import { USAGE_TOKENS_CRITICAL } from "../../../lib/detection/context-thresholds.js";
import { state, type ContextLifecycleState } from "./state.js";
import { isProposalEntry, type ContextProposal } from "./types.js";
import {
  getBranchEntries,
  getAllEntries,
  getContextTokens,
  getContextUsage,
  proposalKeyFor,
} from "./helpers.js";
import { detectCompletionPattern, detectSignals, queueSignal } from "./signal-detector.js";
import { evaluatePolicies, generateDensitySignals } from "./policy-engine.js";
import {
  COMPACT_ESCALATION_THRESHOLD,
  COMPACT_ESCALATION_USAGE,
  executeAction,
  executeAutoCompact,
  sendCompactNudge,
} from "./actions.js";
import { queueProposal } from "./proposal-gate.js";
import { emitTickProposals, mergedSiblingsOf, type AdmittedProposal } from "./tick-merge.js";

const log = createLogger("context-lifecycle");

/**
 * Whether pi-core native compaction owns automatic compaction. Defaults to
 * true on a read failure, mirroring pi's own default: when the mode is
 * unknown, native compaction owns the loop.
 */
export function nativeCompactionEnabled(ctx: ExtensionContext): boolean {
  try {
    const cwd = (ctx as { cwd?: string }).cwd || process.cwd();
    return SettingsManager.create(cwd, getAgentDir()).getCompactionEnabled();
  } catch {
    return true;
  }
}

// Re-entrancy guard for before_agent_start. Per-session so a stale
// 'true' from a crashed previous turn can't poison the next session.
// Prevents "Maximum call stack size exceeded" when pi.sendMessage(steer)
// triggers a synchronous before_agent_start that calls sendTrackedMessage again.
interface ReentrancyState {
  inBeforeAgentStart: boolean;
}

// Outcome tracking (closed-loop feedback) with TTL eviction, session-scoped
const MAX_OUTCOMES = 100;
const OUTCOME_TTL_MS = 30 * 60 * 1000;

// Outcome interface now lives in ./state.ts (extracted to break the state<->helpers cycle)

function evictOldOutcomes(s: ContextLifecycleState): void {
  const now = Date.now();
  const before = s.outcomes.length;
  while (s.outcomes.length > 0 && now - s.outcomes[0].timestamp > OUTCOME_TTL_MS) {
    s.outcomes.shift();
  }
  while (s.outcomes.length > MAX_OUTCOMES) {
    s.outcomes.shift();
  }
  if (s.outcomes.length < before) {
    log.info(`Evicted ${before - s.outcomes.length} old outcomes`);
  }
}

export function registerBeforeAgentStart(pi: ExtensionAPI): void {
  // before_agent_start
  // R-CCAM loop: Retrieval -> Cognition -> Control -> Action
  pi.on("before_agent_start", async (_event: unknown, ctx: ExtensionContext) => {
    // RE-ENTRANCY GUARD
    // If sendTrackedMessage -> pi.sendMessage(steer) fires before_agent_start
    // synchronously, prevent unbounded recursion. Without this guard, a
    // nudge that triggers a steer can create a loop:
    //   before_agent_start -> sendCompactNudge -> sendTrackedMessage ->
    //   pi.sendMessage(steer) -> before_agent_start -> ... (stack overflow)
    const reentrancy = getExtensionState<ReentrancyState>(
      ctx,
      "context-lifecycle/reentrancy",
      () => ({
        inBeforeAgentStart: false,
      }),
    );
    if (reentrancy.inBeforeAgentStart) {
      log.warn("Re-entrant before_agent_start detected - skipping to prevent stack overflow");
      return;
    }
    reentrancy.inBeforeAgentStart = true;
    try {
      state(ctx).turnCount++;
      state(ctx).proposalsThisTurn = 0; // Reset per-turn counter

      // Evict old outcomes on each turn (sliding window TTL)
      evictOldOutcomes(state(ctx));

      const usage = getContextUsage(ctx);
      const contextTokens = getContextTokens(ctx);
      const entries = getAllEntries(ctx) as SessionEntry[];
      const branch = getBranchEntries(ctx) as SessionEntry[];

      // COMPACTION ESCALATION CHECK
      // While a compact nudge is outstanding, a turn that passes with no
      // context management tool call is one escalation step; a tool call ends
      // the count. The steps feed the usage-gated auto-compact below, so turns
      // alone never trigger it.
      if (state(ctx).compactNudgeActive) {
        if (state(ctx).agentActedOnContext) {
          state(ctx).compactNudgeEscalationSteps = 0;
          state(ctx).compactNudgeActive = false;
          log.debug("Compact nudge answered - agent used a context management tool");
        } else if (state(ctx).turnCount - state(ctx).lastCompactNudgeTurn > 0) {
          state(ctx).compactNudgeEscalationSteps++;
          log.info(
            `No context tool since the compact nudge ` +
              `(${state(ctx).compactNudgeEscalationSteps}/${COMPACT_ESCALATION_THRESHOLD} steps) ` +
              `usage=${usage.toFixed(0)}%`,
          );
        }
      }
      // NAVIGATION ESCALATION
      // The counter counts turns since a navigation advisory that passed with
      // no context-management tool call. It is tallied only at or above the act
      // arm: below the arm the advisory is a paced reminder (see queueProposal),
      // and three turns of reading, testing or writing code are work, not a
      // refusal. At the arm, three such turns auto-tag and name the two tools
      // that reset the count.
      const atActArm = contextTokens >= USAGE_TOKENS_CRITICAL();
      if (state(ctx).lastNavigationWhisperTurn > 0) {
        if (state(ctx).agentActedOnContext) {
          state(ctx).navigationTurnsWithoutContextTool = 0;
          log.debug("Navigation advisory answered - agent used a context management tool");
        } else if (!atActArm) {
          // Below the act arm the paced light advisory owns the channel.
          state(ctx).navigationTurnsWithoutContextTool = 0;
        } else if (state(ctx).turnCount - state(ctx).lastNavigationWhisperTurn > 0) {
          state(ctx).navigationTurnsWithoutContextTool++;
          log.info(
            `No context tool in the last ${state(ctx).navigationTurnsWithoutContextTool} turn(s) ` +
              `since the navigation advisory (act arm, ${Math.round(contextTokens / 1000)}K tokens)`,
          );

          if (state(ctx).navigationTurnsWithoutContextTool >= COMPACT_ESCALATION_THRESHOLD) {
            const turns = state(ctx).navigationTurnsWithoutContextTool;
            state(ctx).navigationTurnsWithoutContextTool = 0;
            state(ctx).lastNavigationWhisperTurn = 0;
            const tagName = `auto-tag-${state(ctx).turnCount}`;

            // Auto-tag position
            try {
              const sm = getSessionManager(ctx);
              const leafId = sm.getLeafId();
              pi.setLabel(leafId, tagName);
              log.info(`Auto-tagged position on escalation (turn ${state(ctx).turnCount})`);
            } catch {
              // Session manager may be detached mid-escalation; the tag is
              // cosmetic - navigation still works untagged.
            }

            sendTrackedMessage(
              pi,
              {
                customType: "context-lifecycle",
                content: [
                  {
                    type: "text" as const,
                    text:
                      `## Context advisories: no context tool in the last ${turns} turns\n\n` +
                      `Context is above the act arm, where the advisory stops being optional. Auto-tagged the current position as \`${tagName}\`.\n\n` +
                      `Archive a finished phase: \`context_compress(action="archive")\`\n` +
                      `Return to the tag: \`context_navigate(action="checkout", target="${tagName}")\`\n\n` +
                      `Either one counts as acting on context and resets this count.`,
                  },
                ],
                display: true,
              },
              { deliverAs: "steer", triggerTurn: true },
              { type: "context", source: "context-lifecycle/navigation-escalation" },
            );
          }
        }
      }

      state(ctx).agentActedOnContext = false;

      // RETRIEVAL: Detect signals from session content
      const s = state(ctx);
      const signals = await detectSignals(s.detector, entries, ctx, usage);

      // DENSITY: Generate context density signals (SimpleMem 2601.02553)
      // These feed into density-aware policies (prune, compress, dedup)
      const densitySignals = generateDensitySignals(ctx);
      if (densitySignals.length > 0) {
        signals.push(...densitySignals);
      }

      // COGNITION: Evaluate policies against signals
      const redundancyCount = signals.filter((s) => s.type === "redundancy_detected").length;

      // TASK COMPLETION DETECTION
      if (detectCompletionPattern(s.detector)) {
        queueSignal(s.detector, "task_completion_candidate", {
          topicHistory: s.detector.topicHistory.slice(-3),
          uniqueTools: new Set(s.detector.toolSequence.slice(-10)).size,
        });
      }
      const completionSignals = [...s.detector.pendingSignals];
      s.detector.pendingSignals = [];
      if (completionSignals.length > 0) {
        signals.push(...completionSignals);
      }

      const evaluated = evaluatePolicies(s.policyEngine, {
        signals,
        contextUsage: usage,
        contextTokens,
        turnCount: branch.length,
        redundancyCount,
      });

      // CONTROL: Validate and select actions
      // Proposals are collected here and leave as one envelope after the loop:
      // a tick is one observation, however many policies it triggered.
      const admitted: AdmittedProposal[] = [];
      for (const ev of evaluated) {
        if (!ev.validation.valid) {
          log.warn(`Governance blocked: ${ev.validation.messages.join(", ")}`);
        } else if (ev.validation.severity === "warn") {
          log.warn(`Governance warning: ${ev.validation.messages.join(", ")}`);
        }

        // ACTION: Execute or queue
        if (ev.action.type === "propose") {
          await queueProposal(ev, pi, ctx, branch.length, admitted);
        } else if (ev.action.type === "compact" && ev.canExecute) {
          // ESCALATION GATE
          // After COMPACT_ESCALATION_THRESHOLD escalation steps and while usage
          // is still above the escalation band, auto-compact with a
          // pre-scheduled resume timer. The usage arm is what makes this a
          // decision; the steps alone never trigger it. This avoids the
          // mid-task overflow death spiral (scenario 2.2).
          if (
            state(ctx).compactNudgeEscalationSteps >= COMPACT_ESCALATION_THRESHOLD &&
            usage >= COMPACT_ESCALATION_USAGE
          ) {
            if (nativeCompactionEnabled(ctx)) {
              log.debug("Escalation skipped: pi compaction.enabled=true owns automatic compaction");
              state(ctx).compactNudgeEscalationSteps = 0;
              state(ctx).compactNudgeActive = false;
            } else {
              log.warn(
                `Escalating: auto-compacting (${state(ctx).compactNudgeEscalationSteps} steps with no context tool, ` +
                  `usage=${usage.toFixed(0)}%)`,
              );
              await executeAutoCompact(pi, ctx);
              state(ctx).compactNudgeEscalationSteps = 0;
              state(ctx).compactNudgeActive = false;
            }
          } else {
            // Normal: send compact nudge
            sendCompactNudge(pi, ev, usage, contextTokens);
            state(ctx).compactNudgeActive = true;
            state(ctx).lastCompactNudgeTurn = state(ctx).turnCount;
            state(ctx).lastCompactNudgeUsage = usage;
          }
        } else {
          executeAction(ev, pi, ctx, usage, branch.length);
        }
      }

      // One whisper envelope for everything this tick raised.
      emitTickProposals(ctx, admitted);

      // MEMORY: Track implicit approvals
      const proposalEntries = entries.filter(isProposalEntry);
      for (const entry of proposalEntries) {
        const lead = entry.details as ContextProposal;
        if (!lead) continue;

        // A merged entry carries its other proposals, and each one is closed
        // with the lead: a class delivered inside a merged body must reach the
        // no-action backoff, or it re-proposes on its next cooldown.
        for (const proposal of [lead, ...mergedSiblingsOf(lead)]) {
          if (proposal.resolution) continue;
          if (Date.now() - proposal.created_at <= 120_000) continue;

          proposal.resolution = "implicit_approved";
          proposal.resolved_at = Date.now();
          if (proposal === lead) state(ctx).proposalsByEntryId.set(entry.id, proposal);

          // Track outcome for closed-loop feedback
          state(ctx).outcomes.push({
            proposalId: proposal.id,
            resolution: "implicit_approved",
            turnsToResolve: state(ctx).turnCount - proposal.turn,
            timestamp: Date.now(),
          });

          // A same-class suggestion nobody acted on inside the window was
          // implicitly approved. Record the class so the backoff suppresses
          // re-proposing it for PROPOSAL_NO_ACTION_BACKOFF_TURNS.
          state(ctx).proposalTurnsWithoutAction.set(
            proposalKeyFor(proposal.message, proposal.suggested_action),
            state(ctx).turnCount,
          );
        }
      }
    } finally {
      reentrancy.inBeforeAgentStart = false;
    }
  });
}
