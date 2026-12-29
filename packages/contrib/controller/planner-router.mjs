// JEV-primary planner router with VLM assist on failure and structural blindness.
//
// Owner policy: prefer JEV everywhere; let a sighted generative VLM assist when
// JEV fails or cannot ground on the surface (thin-AX canvas), never on rich-AX
// screens where JEV works, and never bypass confirmations or hard refusals.

export const CHROME_AX_ROLES = Object.freeze([
  "window",
  "group",
  "splitgroup",
  "menubar",
  "toolbar",
]);

// Matches controller.mjs sparseAxElements threshold (count <= 3 means count < 4).
export const DEFAULT_ASSIST_MIN_NONCHROME = 4;

const IMMEDIATE_ASSIST_REASONS = new Set([
  "no_resolvable_target",
  "text_missing",
  "command_missing",
  "point_missing",
  "key_missing",
  "window_missing",
  "open_app_name_missing",
  "low_action_confidence",
  "re_perceive_limit",
  "transport_error",
  "transport_empty_result",
  "missing_answers",
  "missing_action",
  "unknown_action_choice",
]);

const NEVER_ASSIST_REASONS = new Set([
  "goal_reached",
  "model_ask",
  "stale_frame",
  "stale_state",
  "safety_floor_dangerous_target",
  "safety_floor_forbidden_label",
  "safety_floor_forbidden_text",
  "safety_signal_missing",
  "safety_uncertain_confirm",
  "unsafe_requires_confirmation",
  "action_disagreement",
]);

const FAILURE_STATUSES = new Set(["refused", "failed", "error"]);

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readElements(state) {
  const screen = isObject(state?.screen_state) ? state.screen_state : state;
  if (Array.isArray(screen?.elements)) return screen.elements;
  if (Array.isArray(state?.elements)) return state.elements;
  return [];
}

export function countNonChromeElements(state) {
  let count = 0;
  for (const el of readElements(state)) {
    if (!isObject(el)) continue;
    const role = String(el.role ?? "")
      .trim()
      .toLowerCase();
    if (CHROME_AX_ROLES.includes(role)) continue;
    count += 1;
  }
  return count;
}

export function isThinAxState(
  state,
  minNonChromeElements = DEFAULT_ASSIST_MIN_NONCHROME,
) {
  return countNonChromeElements(state) < minNonChromeElements;
}

export function computeFailureStreakFromRecentActions(recentActions) {
  if (!Array.isArray(recentActions) || recentActions.length === 0) return 0;
  let streak = 0;
  for (let i = recentActions.length - 1; i >= 0; i -= 1) {
    const item = recentActions[i];
    if (!isObject(item)) break;
    const status = String(item.status ?? "").toLowerCase();
    // verified === false is an explicit mismatch; verified === null is
    // OCR-inconclusive and stays neutral even when it carries a reason code.
    const isFailure =
      item.verified === false ||
      (item.verified !== null &&
        (FAILURE_STATUSES.has(status) ||
          (status !== "done" &&
            typeof item.reason === "string" &&
            item.reason.length > 0)));
    if (!isFailure) break;
    streak += 1;
  }
  return streak;
}

function shouldAssistAfterJev(decision, recentActions, options) {
  if (!isObject(decision)) {
    return { useAssist: true, reason: "jev_missing_decision" };
  }
  const outcome = String(decision.outcome ?? "");
  const reason = decision.reason != null ? String(decision.reason) : "";
  const action = String(decision.action ?? "");

  // Safety confirmations and hard safety floors are never rerouted around.
  if (outcome === "confirm" || NEVER_ASSIST_REASONS.has(reason)) {
    return { useAssist: false, reason: null };
  }
  if (action === "ask" && !IMMEDIATE_ASSIST_REASONS.has(reason)) {
    // Only failure-reason asks (e.g. low_action_confidence, missing text) get
    // assist; deliberate clarification and limit-confirm asks go to owner.
    return { useAssist: false, reason: null };
  }
  if (decision.fallbackFrom === "click_element") {
    // JEV substituted a coarse 16x10 grid click for an unresolved element.
    return { useAssist: true, reason: "jev_grid_point_fallback" };
  }
  if (IMMEDIATE_ASSIST_REASONS.has(reason)) {
    return { useAssist: true, reason: `jev_reason_${reason}` };
  }
  if (
    outcome === "re-perceive" &&
    reason !== "stale_frame" &&
    reason !== "stale_state"
  ) {
    return {
      useAssist: true,
      reason: `jev_re_perceive_${reason || "unknown"}`,
    };
  }
  const recentStreak = computeFailureStreakFromRecentActions(recentActions);
  const trackedStreak = options.executionFailureStreak;
  const streak = Math.max(recentStreak, trackedStreak);
  if (streak >= options.maxFailuresBeforeAssist) {
    return { useAssist: true, reason: "jev_execution_failures_streak" };
  }
  return { useAssist: false, reason: null };
}

/**
 * Create per-session planner assist router. Pass one instance per live session
 * (never share mutable state across concurrent sessions).
 *
 * Integrator usage per step:
 *   1. const pre = router.beforeJev({ goal, state });
 *      if (pre.mode === "generative") run VLM planner and call router.noteDecisionSource("generative").
 *      else run JEV controller, then call router.afterJev({ goal, state, jevDecision, recentActions }).
 *   2. if afterJev returns mode "generative", run VLM planner on same frame/state and call
 *      router.noteDecisionSource("generative"); otherwise use JEV decision and call
 *      router.noteDecisionSource("jev").
 *   3. after loop executes the step, optionally call router.noteExecution({ ok, verified, reason })
 *      so executor refusals / typed_text_mismatch feed the assist streak on the next step.
 */
export function createPlannerAssistRouter({
  mode = "adaptive",
  minNonChromeElements = DEFAULT_ASSIST_MIN_NONCHROME,
  maxFailuresBeforeAssist = 2,
  maxAssistStreakOnRichAx = 6,
} = {}) {
  if (!["adaptive", "jev", "generative"].includes(mode)) {
    throw new Error(
      `planner assist router: invalid mode ${JSON.stringify(mode)}`,
    );
  }
  let currentGoal = null;
  let assistSourceActive = false;
  let consecutiveAssistDecisions = 0;
  let executionFailureStreak = 0;

  function resetState() {
    assistSourceActive = false;
    consecutiveAssistDecisions = 0;
    executionFailureStreak = 0;
  }

  function ensureGoal(goal) {
    const g = goal == null ? null : String(goal);
    if (g !== currentGoal) {
      currentGoal = g;
      resetState();
    }
  }

  return {
    beforeJev({ goal = null, state = null } = {}) {
      ensureGoal(goal);
      if (mode === "jev") return { mode: "jev", reason: null };
      if (mode === "generative") {
        assistSourceActive = true;
        return { mode: "generative", reason: "mode_generative" };
      }
      const thinAx = isThinAxState(state, minNonChromeElements);
      if (thinAx) {
        // Canvas / game framebuffer: JEV has no element targets and only a
        // coarse 16x10 point grid. Go straight to sighted VLM without burning
        // a JEV call or risking a blind grid click.
        assistSourceActive = true;
        return { mode: "generative", reason: "thin_ax_no_jev_targets" };
      }
      if (assistSourceActive) {
        // Screen now has rich AX: hand control back to JEV immediately unless
        // previous assist just started mid-burst? Owner prefers JEV everywhere,
        // so rich AX always returns to JEV on the very next step.
        assistSourceActive = false;
        return { mode: "jev", reason: "rich_ax_return_to_jev" };
      }
      return { mode: "jev", reason: null };
    },

    afterJev({
      goal = null,
      state = null,
      jevDecision = null,
      recentActions = [],
    } = {}) {
      ensureGoal(goal);
      if (mode !== "adaptive") {
        return {
          mode: mode === "generative" ? "generative" : "jev",
          reason: mode,
        };
      }
      const thinAx = isThinAxState(state, minNonChromeElements);
      if (assistSourceActive && thinAx) {
        return { mode: "generative", reason: "assist_active_thin_ax" };
      }
      const verdict = shouldAssistAfterJev(jevDecision, recentActions, {
        maxFailuresBeforeAssist,
        executionFailureStreak,
      });
      if (verdict.useAssist) {
        // Rich-AX streak budget curbs VLM loops on screens where JEV works.
        // Immediate failure reasons (transport_error, missing params, grid
        // fallback) mean JEV did not produce a usable step, so never hand a
        // known-broken call back to JEV just because the streak budget hit.
        const forceFailureAssist =
          verdict.reason === "jev_reason_transport_error" ||
          verdict.reason === "jev_reason_transport_empty_result";
        if (
          !thinAx &&
          consecutiveAssistDecisions >= maxAssistStreakOnRichAx &&
          !forceFailureAssist
        ) {
          return { mode: "jev", reason: "assist_streak_budget_reached" };
        }
        assistSourceActive = true;
        return { mode: "generative", reason: verdict.reason };
      }
      assistSourceActive = false;
      return { mode: "jev", reason: null };
    },

    noteDecisionSource(source) {
      if (source === "generative") {
        consecutiveAssistDecisions += 1;
      } else {
        consecutiveAssistDecisions = 0;
        assistSourceActive = false;
      }
    },

    noteExecution({ ok = true, verified, reason = null } = {}) {
      // verified === false (explicit mismatch/refusal) is a failure signal;
      // verified === null is OCR-inconclusive and must NOT count as failure.
      const failed =
        ok === false ||
        verified === false ||
        (typeof reason === "string" && reason === "typed_text_mismatch");
      if (failed) executionFailureStreak += 1;
      else if (ok === true && verified !== false) executionFailureStreak = 0;
    },

    getState() {
      return {
        mode,
        currentGoal,
        assistSourceActive,
        consecutiveAssistDecisions,
        executionFailureStreak,
      };
    },

    reset() {
      resetState();
      currentGoal = null;
    },
  };
}
