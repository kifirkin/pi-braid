/**
 * Proposal admission for context-lifecycle: the real-need gate, same-suggestion
 * dedupe, rate caps, and the phase-boundary auto-tag / enforcement whisper.
 * queueProposal is the single admission chokepoint before the tick emits once.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../../lib/core/logger.js";
import { sendTrackedMessage } from "../../../lib/utils/injection-tracker.js";
import { getSessionManager } from "../../../lib/state/session-manager.js";
import { loadScratchpadFromDisk, projectSlugFromCwd } from "../../memory/scratchpad/persistence.js";
import { handleUpdateSession } from "../../memory/scratchpad/handlers.js";
import type { SessionPhase as ScratchpadPhase } from "../../memory/scratchpad/types.js";
// Token constants for the ADVISORY path:
// single owner is lib/detection/context-thresholds.ts — import, never restate.
import {
  USAGE_TOKENS_CRITICAL,
  HYGIENE_AUTO_COMPACT_HARD_BACKSTOP,
  CONTEXT_LIFECYCLE_ADVISORY_REPEAT_TURNS,
} from "../../../lib/detection/context-thresholds.js";
import { state } from "./state.js";
import { createProposal, type ContextProposal } from "./types.js";
import {
  getAllEntries,
  getContextTokens,
  getContextUsage,
  interpolateMessage,
  proposalKeyFor,
  readProposalsFromSession,
} from "./helpers.js";
import { mergedSiblingsOf, type AdmittedProposal } from "./tick-merge.js";
import type { EvaluatedAction } from "./policy-engine.js";

const log = createLogger("context-lifecycle");

// Proposal rate limiting
const MAX_PROPOSALS_PER_TURN = 2;
const MAX_PROPOSALS_SESSION = 10;

// proposal real-need GATE + same-suggestion DEDUPE
// The benchmark measured context-lifecycle:proposal as the #1
// de-bloat target: 2,546 deliveries / 69,558 tokens at 4% acted-on, with
// 33% of deliveries being exact-repeat same-session bodies re-injected turn
// after turn. Two independent levers suppress that class at the single
// proposal-admission chokepoint (queueProposal), before the tick emits once:
//
//   GATE (fire only on real need): proposals triggered by PERSISTENT
//     conditions (usage %, token counts, density) only fire when context
//     state actually warrants them - usage above an actionable floor or a
//     concrete compression signal present, the agent has NOT just acted on
//     context, and the same suggestion class was not just declined.
//   DEDUPE (never re-send a still-actionable suggestion): the same body ->
//     same suggested tool is not re-sent within a session while the previous
//     one is still actionable (pending, or delivered and not yet acted on).
//
// Each knob is a named constant so volume reduction and usefulness are
// independently adjustable, and urgency is preserved: a proposal whose usage
// crosses PROPOSAL_URGENT_USAGE (or is high-priority) bypasses both levers.
const PROPOSAL_ACTIONABLE_USAGE = 55; // [gate] below this %, advisory proposals = no real need (unless a density signal backs them)
// Token arm: the % floor is unreachable at
// a 1M window (20% ≈ 200k tokens) and a measured session fired ZERO
// high-context advisories across 154 turns at 150-238k tokens — persistent
// policies triggered on tokens but this gate suppressed them all. The gate
// now opens on EITHER arm: usage >= PROPOSAL_ACTIONABLE_USAGE OR tokens >=
// PROPOSAL_ACTIONABLE_TOKENS (min(percent, token) semantics).
const PROPOSAL_ACTIONABLE_TOKENS = USAGE_TOKENS_CRITICAL(); // [gate, tokens] either arm opens the gate (act arm, min(0.60W, 130k))
const PROPOSAL_ACTED_SUPPRESS_TURNS = 3; // [gate] quiet window after the agent acts on context (opportunity already taken)
const PROPOSAL_URGENT_USAGE = 75; // [gate] = USAGE_WHISPER_CRITICAL - genuinely urgent nudge bypasses gate + dedupe (keep urgency)
const PROPOSAL_URGENT_TOKENS = HYGIENE_AUTO_COMPACT_HARD_BACKSTOP(); // [gate, tokens] hard-backstop band is urgent at any window
const PROPOSAL_DEDUPE_COOLDOWN_MS = 20 * 60 * 1000; // [dedupe] a delivered suggestion stays "in effect" this long (mirrors reprime)
const PROPOSAL_NO_ACTION_BACKOFF_TURNS = 8; // [dedupe, independent] after a same-class proposal's window closed with no action on it, back off N turns

// proposal gate + dedupe helpers

/**
 * True when an evaluated propose-action carries a concrete compression
 * signal (density low / high / duplicates / redundancy). Presence of such a
 * signal means there IS a real need even when usage % looks low.
 */
function hasConcreteCompressionSignal(evaluated: EvaluatedAction): boolean {
  const t = evaluated.signal?.type;
  return (
    t === "context_density_low" ||
    t === "context_density_high" ||
    t === "context_duplicates" ||
    t === "redundancy_detected"
  );
}

/**
 * Proposals triggered by PERSISTENT conditions - usage %, token counts,
 * density - stay true across turns, so the policy re-fires every cooldown
 * with a fresh copy of the SAME advice ("an armed compaction fires when the
 * run settles").
 * This is the measured 33% exact-repeat class. Event-triggered proposals
 * (topic_shift, task_boundary, task_complexity, decision_density,
 * task_completion_candidate) fire on discrete moments and are NOT this class
 * - they skip the real-need gate but still pass through the dedupe.
 */
function isPersistentConditionProposal(evaluated: EvaluatedAction): boolean {
  const trigger = evaluated.policy.trigger;
  if (trigger.type === "context_usage" || trigger.type === "context_usage_tokens") return true;
  if (trigger.type === "signal") {
    switch (trigger.signal) {
      case "context_pressure":
      case "context_density_low":
      case "context_density_high":
      case "context_duplicates":
      case "redundancy_detected":
      case "compaction_opportunity":
      case "checkpoint_opportunity":
        return true;
      default:
        return false;
    }
  }
  return false;
}

/**
 * Genuinely urgent nudge - bypasses the gate + dedupe so a critical
 * compact/archive suggestion still lands with its current delivery behavior.
 */
function isUrgentProposal(evaluated: EvaluatedAction, usage: number, tokens: number): boolean {
  if (evaluated.action.type === "propose" && evaluated.action.priority === "high") return true;
  // Urgent on EITHER arm — percent band (sub-1M windows) or the
  // hard-backstop token band (any window).
  if (usage >= PROPOSAL_URGENT_USAGE) return true;
  if (tokens >= PROPOSAL_URGENT_TOKENS) return true;
  const percent = (evaluated.signal?.data?.percent as number) ?? 0;
  return evaluated.signal?.type === "context_pressure" && percent >= PROPOSAL_URGENT_USAGE;
}

/**
 * Seed the per-session dedupe map from persisted proposals so a resumed /
 * compacted session does not re-inject a suggestion that was already delivered
 * (persisted custom_message entries are replayed into context). Runs once per
 * session (lazy) - state is fresh on session_start.
 */
function ensureProposalKeysSeeded(
  ctx: ExtensionContext,
  existingProposals: ContextProposal[],
): void {
  const s = state(ctx);
  if (s.proposalKeysSeeded) return;
  s.proposalKeysSeeded = true;
  for (const p of existingProposals) {
    // A merged entry replayed from disk carries its siblings in the record, so
    // the classes that rode in its body seed the map too.
    for (const one of [p, ...mergedSiblingsOf(p)]) {
      const key = proposalKeyFor(one.message, one.suggested_action);
      if (!s.proposalKeys.has(key)) {
        s.proposalKeys.set(key, one.created_at);
      }
    }
  }
}

/**
 * Decide whether a candidate propose-action should be suppressed before it
 * reaches the agent. Returns a human-readable reason string, or null to allow
 * delivery. This is the SINGLE decision point for the proposal-noise class -
 * both the real-need gate and the same-suggestion dedupe live here.
 */
function proposeSuppressionCause(
  ctx: ExtensionContext,
  evaluated: EvaluatedAction,
  existingProposals: ContextProposal[],
  usage: number,
  tokens: number,
): string | null {
  if (evaluated.action.type !== "propose") return null;
  const s = state(ctx);
  const now = Date.now();
  const isUrgent = isUrgentProposal(evaluated, usage, tokens);
  const key = proposalKeyFor(
    interpolateMessage(evaluated.action.message, ctx, evaluated.signal?.data),
    evaluated.policy.suggested_action,
  );

  // GATE: persistent-condition proposals need a real need
  if (isPersistentConditionProposal(evaluated) && !isUrgent) {
    // (a) No actionable need: usage below the floor AND no concrete
    // compression signal backs this advisory re-fire.
    // Token arm: either arm satisfies the floor (min(percent, token)).
    if (
      usage < PROPOSAL_ACTIONABLE_USAGE &&
      tokens < PROPOSAL_ACTIONABLE_TOKENS &&
      !hasConcreteCompressionSignal(evaluated)
    ) {
      return "no-actionable-need";
    }
    // (b) Agent just acted on context - the opportunity was taken / is being
    // handled; a fresh advisory would fight the action it just took.
    if (
      s.lastContextActionTurn > 0 &&
      s.turnCount - s.lastContextActionTurn <= PROPOSAL_ACTED_SUPPRESS_TURNS
    ) {
      return "agent-just-acted";
    }
    // (c) Compliance feedback: the agent declined this exact suggestion class
    // via context_proposals reject - back off re-proposing it.
    if (s.declinedKeys.has(key)) {
      return "declined-same-class";
    }
  }

  // DEDUPE: same suggestion must not re-send while still actionable
  if (!isUrgent) {
    // Persisted pending proposal of the same class = already delivered and
    // unresolved (still actionable), and persisted entries are replayed into
    // context on resume - re-sending would double-inject.
    if (
      existingProposals.some(
        (p) => !p.resolution && proposalKeyFor(p.message, p.suggested_action) === key,
      )
    ) {
      return "proposal-pending";
    }
    // Session-hot: we delivered this class and the agent has not acted since
    // (proposalKeys is cleared on action) - keep it suppressed for the window.
    const lastSentAt = s.proposalKeys.get(key);
    if (lastSentAt !== undefined && now - lastSentAt < PROPOSAL_DEDUPE_COOLDOWN_MS) {
      return "repeat-session";
    }
    // Backoff: a same-class suggestion's window closed with no action taken on
    // it (implicitly approved) - back off for an independent, session-scoped
    // window so usefulness and volume are separately tunable.
    const noActionTurn = s.proposalTurnsWithoutAction.get(key);
    if (
      noActionTurn !== undefined &&
      s.turnCount - noActionTurn <= PROPOSAL_NO_ACTION_BACKOFF_TURNS
    ) {
      return "no-action-after-proposal";
    }
  }

  return null;
}

/**
 * Decide whether one evaluated propose-action may reach the agent, and queue it
 * for the tick's single delivery (emitTickProposals). Admission - the gate, the
 * dedupe, the caps - is decided per proposal; only the delivery is merged.
 */
export async function queueProposal(
  evaluated: EvaluatedAction,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  branchLength: number,
  admitted: AdmittedProposal[],
): Promise<void> {
  if (evaluated.action.type !== "propose") return;

  const action = evaluated.action;
  const existingEntries = getAllEntries(ctx);
  const existingProposals = readProposalsFromSession(existingEntries);
  const usage = getContextUsage(ctx);
  const tokens = getContextTokens(ctx);

  // real-need GATE + same-suggestion DEDUPE
  // Seed the per-session dedupe map from persisted proposals (resume /
  // compaction replay must not re-inject), then decide in ONE place whether
  // this candidate may reach the agent. Possible reasons:
  //   no-actionable-need / agent-just-acted / declined-same-class /
  //   proposal-pending / repeat-session / no-action-after-proposal
  ensureProposalKeysSeeded(ctx, existingProposals);
  const suppressReason = proposeSuppressionCause(ctx, evaluated, existingProposals, usage, tokens);

  if (!suppressReason) {
    // Rate limiting: only delivered proposals consume the caps
    state(ctx).proposalsThisTurn++;
    state(ctx).proposalsTotal++;
    if (state(ctx).proposalsThisTurn > MAX_PROPOSALS_PER_TURN) {
      log.debug(
        `Rate limited: ${state(ctx).proposalsThisTurn} proposals this turn (max ${MAX_PROPOSALS_PER_TURN})`,
      );
    } else if (state(ctx).proposalsTotal > MAX_PROPOSALS_SESSION) {
      log.debug(
        `Session limit reached: ${state(ctx).proposalsTotal} proposals (max ${MAX_PROPOSALS_SESSION})`,
      );
    } else {
      admitted.push({
        proposal: createProposal(
          "compact",
          interpolateMessage(action.message, ctx, evaluated.signal?.data),
          evaluated.policy.id,
          branchLength,
          action.priority,
          0.7,
          evaluated.policy.suggested_action,
        ),
        policyPriority: evaluated.policy.priority,
      });
    }
  } else {
    log.info(
      `Proposal suppressed (${suppressReason}) policy=${evaluated.policy.id} "${action.message.slice(0, 48)}"`,
    );
  }

  // Phase boundary enforcement: upgrade topic_shift and task_boundary
  // proposals to enforcement whispers with auto-tagging. This ensures the
  // agent preserves context before switching between investigation,
  // implementation, and verification phases.
  if (evaluated.signal?.type === "topic_shift" || evaluated.signal?.type === "task_boundary") {
    const signalType = evaluated.signal.type;
    const signalData = evaluated.signal.data || {};

    // Auto-tag current position
    let tagName: string;
    if (signalType === "topic_shift") {
      const to = (signalData.to as string) || "next-phase";
      tagName = `before-${to}`;
    } else {
      tagName = `before-task-boundary`;
    }

    try {
      const sessionManager = getSessionManager(ctx);
      const leafId = sessionManager.getLeafId();
      pi.setLabel(leafId, tagName);
      log.info(`Auto-tagged position as "${tagName}" on ${signalType} signal`);
    } catch (err) {
      log.debug(`Auto-tag failed (non-fatal): ${err}`);
    }

    // Auto-set SessionPhase in scratchpad when topic_shift is detected
    if (signalType === "topic_shift") {
      const to = (signalData.to as string) || "";
      const phaseMap: Record<string, ScratchpadPhase> = {
        exploration: "exploring",
        implementation: "implementing",
        verification: "verifying",
        debugging: "debugging",
        documentation: "documenting",
        planning: "planning",
        testing: "verifying",
        refactoring: "implementing",
      };
      const newPhase = phaseMap[to];
      if (newPhase) {
        try {
          const cwd = (ctx as { cwd?: string }).cwd ?? "";
          const slug = projectSlugFromCwd(cwd);
          const pad = await loadScratchpadFromDisk(slug);
          if (pad) {
            await handleUpdateSession(pad, { phase: newPhase, turn: state(ctx).turnCount });
            log.info(`Auto-set scratchpad phase to "${newPhase}"`);
          }
        } catch (err) {
          log.debug(`Auto-set SessionPhase failed (non-fatal): ${err}`);
        }
      }
    }

    // Send enforcement whisper with triggerTurn to wake the agent
    const msg =
      signalType === "topic_shift"
        ? `**Phase transition detected:** from "${(signalData.from as string) || "previous"}" to "${(signalData.to as string) || "next"}".\n\n` +
          `Auto-tagged position as \`${tagName}\`. Use \`context_navigate(action="checkout", target="${tagName}")\` to return to this point.\n\n` +
          `Update your scratchpad phase: \`scratchpad(action="update_session", phase="${(signalData.to as string) || "implementing"}")\`.\n\n` +
          `Consider archiving the previous phase with \`context_compress(action="archive", topic="${(signalData.from as string) || "previous"}")\` to free context.`
        : `**Task boundary detected** (explore → implement → verify pattern).\n\n` +
          `Auto-tagged position as \`${tagName}\`. Consider archiving the current phase with \`context_compress(action="archive")\` before proceeding.`;

    // One repeat per CONTEXT_LIFECYCLE_ADVISORY_REPEAT_TURNS, below the act
    // arm only: a phase-boundary signal is a guess about the work, so the
    // whisper is paced where context hygiene is optional. At or above the arm
    // the escalation path carries the channel and pacing is off. The auto-tag
    // above runs either way - it is cheap and it is a recovery point, which is
    // the part worth keeping on a silent repeat.
    const aboveActArm = tokens >= USAGE_TOKENS_CRITICAL();
    const sinceLastWhisper = state(ctx).turnCount - state(ctx).lastNavigationWhisperTurn;
    const paced =
      !aboveActArm &&
      state(ctx).lastNavigationWhisperTurn > 0 &&
      sinceLastWhisper < CONTEXT_LIFECYCLE_ADVISORY_REPEAT_TURNS;

    if (paced) {
      log.debug(
        `Phase-boundary whisper paced: ${sinceLastWhisper}/${CONTEXT_LIFECYCLE_ADVISORY_REPEAT_TURNS} turns since the last one`,
      );
    } else {
      sendTrackedMessage(
        pi,
        {
          customType: "context-lifecycle",
          content: [{ type: "text" as const, text: msg }],
          display: true,
        },
        { deliverAs: "nextTurn" },
        { type: "context", source: "context-lifecycle/phase-boundary-enforcement" },
      );

      // Anchor for the escalation counter: the turn this advisory was sent.
      state(ctx).lastNavigationWhisperTurn = state(ctx).turnCount;
    }
  }
}
